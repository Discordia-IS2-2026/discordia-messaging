import type { Channel, ConsumeMessage } from 'amqplib';
import type { Server as SocketIOServer } from 'socket.io';

import { config } from '../config/index.js';
import { addRabbitMQSetup, logConsumerFailure, parseEventMessage, tryClaimEventId } from '../infra/rabbitmq.js';
import { loggerFor } from '../logging/logger.js';
import { userRoom } from './rooms.js';

const logger = loggerFor('ws-membership');

const QUEUE = 'discordia-messaging.membership-revoked';
const ROUTING_KEY = 'membership.revoked';

const handleMembershipRevoked = async (
  io: SocketIOServer,
  ch: Channel,
  msg: ConsumeMessage,
): Promise<void> => {
  const parsed = parseEventMessage(msg);
  if (!parsed) {
    logger.error('membership.revoked: malformed message or missing eventId, discarding');
    ch.nack(msg, false, false);
    return;
  }
  const { eventId, event } = parsed;

  const userId = typeof event.userId === 'string' ? event.userId : undefined;
  if (!userId) {
    logger.error({ eventId, event }, 'membership.revoked: missing userId in payload, discarding');
    ch.nack(msg, false, false);
    return;
  }

  try {
    const isNew = await tryClaimEventId(eventId);
    if (!isNew) {
      logger.info(
        { eventId, userId },
        'membership.revoked: duplicate eventId, ack without reprocessing',
      );
      ch.ack(msg);
      return;
    }

    // close=true: corta también el transporte subyacente, no solo la sesión
    // de socket.io. El cliente NO reintenta solo: un disconnect iniciado por
    // el server llega como razón "io server disconnect", que el socket.io-
    // client no reconecta automáticamente.
    io.in(userRoom(userId)).disconnectSockets(true);
    logger.info({ eventId, userId }, 'membership.revoked: disconnected sockets for user');

    ch.ack(msg);
  } catch (error) {
    logger.error(
      { err: error, eventId, userId },
      'membership.revoked: processing failed, requeueing',
    );
    ch.nack(msg, false, true);
  }
};

const onHandlerFailure = logConsumerFailure(QUEUE);

let started = false;

/**
 * Cola propia bindeada a membership.revoked en el exchange de discordia-servers.
 * Se registra como setup de la conexión, después del que declara ese exchange
 * (initRabbitMQ()), y se recrea en cada reconexión. Requiere que exista el
 * Server de socket.io.
 */
export const initMembershipRevokedConsumer = async (io: SocketIOServer): Promise<void> => {
  if (started) {
    return;
  }
  started = true;

  // Se reaplica con un channel nuevo después de cada reconexión a RabbitMQ.
  await addRabbitMQSetup(async (ch) => {
    await ch.assertQueue(QUEUE, { durable: true });
    await ch.bindQueue(QUEUE, config.rabbitmq.serversExchange, ROUTING_KEY);

    await ch.consume(
      QUEUE,
      (msg) => {
        if (!msg) {
          return;
        }
        void handleMembershipRevoked(io, ch, msg).catch(onHandlerFailure);
      },
      { noAck: false },
    );

    logger.info({ queue: QUEUE, routingKey: ROUTING_KEY }, 'membership.revoked consumer ready');
  });
};
