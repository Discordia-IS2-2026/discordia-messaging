import { config } from './config/index.js';
import { createHealthServer } from './http/health.js';
import { createApp } from './http/server.js';
import { initCassandraClient } from './infra/cassandra.js';
import { closeRabbitMQ, initRabbitMQ } from './infra/rabbitmq.js';
import { closeRedisClients, initRedisClients } from './infra/redis.js';
import { loggerFor } from './logging/logger.js';
import { migrateCassandra } from './migrations/index.js';
import { initChannelDeletedConsumer } from './ws/channel-deleted-consumer.js';
import { initMembershipRevokedConsumer } from './ws/membership-consumer.js';
import { initWsFanoutConsumer } from './ws/rabbitmq-consumer.js';
import { initServerSuspendedConsumer } from './ws/server-suspended-consumer.js';
import { createSocketServer } from './ws/server.js';
import { startDirectEventRelay, stopDirectEventRelay } from './jobs/direct-event-relay.js';

const logger = loggerFor('bootstrap');

const main = async (): Promise<void> => {
  await initCassandraClient();
  // Schema al día antes de aceptar tráfico o consumir eventos (db/README.md).
  await migrateCassandra();
  // No tira: si RabbitMQ todavía no está (o se reinicia más tarde), reintenta en
  // segundo plano y /readyz da 503 hasta que la topología y los consumers
  // registrados abajo estén aplicados.
  await initRabbitMQ();
  await initRedisClients();

  const app = createApp();
  const server = app.listen(config.port, () => {
    logger.info({ nodeEnv: config.nodeEnv, port: config.port }, 'HTTP API listening');
  });

  const io = createSocketServer(server);
  await initWsFanoutConsumer(io);
  await initChannelDeletedConsumer(io);
  await initMembershipRevokedConsumer(io);
  await initServerSuspendedConsumer(io);
  await startDirectEventRelay();

  const healthServer = createHealthServer();
  healthServer.listen(config.healthPort, () => {
    logger.info({ healthPort: config.healthPort }, 'health server listening');
  });

  const shutdown = (signal: NodeJS.Signals): void => {
    logger.info({ signal }, 'shutting down');
    // io.close() también cierra el http.Server subyacente (el mismo que
    // devolvió app.listen()): no llamamos server.close() aparte, cerraría
    // el mismo server dos veces.
    void io.close(() => {
      healthServer.close(() => {
        // Redis se cierra después de io.close(): el adapter de socket.io
        // todavía usa los clientes pub/sub mientras desconecta los sockets
        // activos, así que cerrarlos antes rompería ese apagado.
        stopDirectEventRelay().then(() => Promise.all([closeRabbitMQ(), closeRedisClients()]))
          .catch((error: unknown) => {
            logger.error({ err: error }, 'error closing RabbitMQ/Redis during shutdown');
          })
          .finally(() => process.exit(0));
      });
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
};

main().catch((error: unknown) => {
  logger.error({ err: error }, 'fatal error during bootstrap');
  process.exit(1);
});
