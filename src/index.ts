import { config } from './config/index.js';
import { createHealthServer } from './http/health.js';
import { createApp } from './http/server.js';
import { initCassandraClient } from './infra/cassandra.js';
import { closeRabbitMQ, initRabbitMQ } from './infra/rabbitmq.js';
import { loggerFor } from './logging/logger.js';

const logger = loggerFor('bootstrap');

const main = async (): Promise<void> => {
  await initCassandraClient();
  await initRabbitMQ();

  const app = createApp();
  const server = app.listen(config.port, () => {
    logger.info({ nodeEnv: config.nodeEnv, port: config.port }, 'HTTP API listening');
  });

  const healthServer = createHealthServer();
  healthServer.listen(config.healthPort, () => {
    logger.info({ healthPort: config.healthPort }, 'health server listening');
  });

  const shutdown = (signal: NodeJS.Signals): void => {
    logger.info({ signal }, 'shutting down');
    server.close(() => {
      healthServer.close(() => {
        closeRabbitMQ()
          .catch((error: unknown) => {
            logger.error({ err: error }, 'error closing RabbitMQ during shutdown');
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
