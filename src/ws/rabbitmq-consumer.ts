import type { Channel, ConsumeMessage } from 'amqplib';
import type { Server as SocketIOServer } from 'socket.io';

import {
  getRabbitMQChannel,
  MESSAGING_EXCHANGE,
  parseEventMessage,
  tryClaimEventId,
} from '../infra/rabbitmq.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';
import { userRoom } from './rooms.js';

const logger = loggerFor('ws-fanout');

const QUEUE = 'discordia-messaging.ws-fanout';
const ROUTING_KEYS = [
  'message.created',
  'message.updated',
  'message.deleted',
  'reaction.added',
  'reaction.removed',
  'direct.message.created',
  'direct.message.updated',
  'direct.message.deleted',
  'direct.reaction.added',
  'direct.reaction.removed',
];

const handleFanoutMessage = async (
  io: SocketIOServer,
  ch: Channel,
  msg: ConsumeMessage,
): Promise<void> => {
  const parsed = parseEventMessage(msg);
  if (!parsed) {
    logger.error('ws-fanout: malformed message or missing eventId, discarding');
    ch.nack(msg, false, false);
    return;
  }
  const { eventId, event } = parsed;

  const type = msg.fields.routingKey;
  if (!ROUTING_KEYS.includes(type)) {
    ch.nack(msg, false, false);
    return;
  }
  const direct = type.startsWith('direct.');
  let participants: string[] | undefined;
  if (direct) {
    const conversation = event.conversation as { conversationId?: unknown; participantIds?: unknown } | undefined;
    if (conversation && typeof conversation.conversationId === 'string' && UUID_RE.test(conversation.conversationId) &&
        Array.isArray(conversation.participantIds) && conversation.participantIds.length === 2 &&
        conversation.participantIds.every((id: unknown) => typeof id === 'string' && UUID_RE.test(id))) {
      participants = (conversation.participantIds as string[]).map((id) => id.toLowerCase());
    }
    if (!participants || participants[0] === participants[1]) {
      logger.error({ eventId, type }, 'ws-fanout: invalid direct participants, discarding');
      ch.nack(msg, false, false);
      return;
    }
  }

  const channelId = typeof event.channelId === 'string' ? event.channelId : undefined;
  if (!direct && !channelId) {
    logger.error({ eventId, event }, 'ws-fanout: missing channelId in payload, discarding');
    ch.nack(msg, false, false);
    return;
  }

  // El routing key de la entrega AMQP es la fuente de verdad del tipo de
  // evento (no el campo "type" del body) — es lo que efectivamente enrutó
  // el mensaje a esta cola.

  try {
    const isNew = await tryClaimEventId(eventId);
    if (!isNew) {
      logger.info({ eventId, type }, 'ws-fanout: duplicate eventId, ack without reprocessing');
      ch.ack(msg);
      return;
    }

    if (participants) {
      io.of('/direct').to(participants.map(userRoom)).emit(type, { ...event, type });
    } else {
      io.to(channelId!).emit(type, event);
    }
    logger.info({ eventId, type, channelId }, 'ws-fanout: event emitted to room');

    ch.ack(msg);
  } catch (error) {
    logger.error(
      { err: error, eventId, type, channelId },
      'ws-fanout: processing failed, requeueing',
    );
    ch.nack(msg, false, true);
  }
};

let started = false;

/**
 * Declara la cola propia de fanout a WS, bindeada a message.created/updated/
 * deleted en discordia.messaging, y reenvía cada evento a io.to(channelId).
 * Requiere que initRabbitMQ() ya haya corrido (usa el channel compartido) y
 * que exista el Server de socket.io (createSocketServer()).
 */
export const initWsFanoutConsumer = async (io: SocketIOServer): Promise<void> => {
  if (started) {
    return;
  }
  started = true;

  const ch = getRabbitMQChannel();

  await ch.assertQueue(QUEUE, { durable: true });
  await Promise.all(ROUTING_KEYS.map((key) => ch.bindQueue(QUEUE, MESSAGING_EXCHANGE, key)));

  await ch.consume(
    QUEUE,
    (msg) => {
      if (!msg) {
        return;
      }
      void handleFanoutMessage(io, ch, msg);
    },
    { noAck: false },
  );

  logger.info({ queue: QUEUE, routingKeys: ROUTING_KEYS }, 'ws fanout consumer ready');
};
