import type { Channel, ConsumeMessage } from 'amqplib';
import type { Server as SocketIOServer } from 'socket.io';

import {
  addRabbitMQSetup,
  logConsumerFailure,
  MESSAGING_EXCHANGE,
  parseEventMessage,
  tryClaimEventId,
} from '../infra/rabbitmq.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';
import { DirectError, getDirectConversation, getDirectMessage } from '../data/direct.js';
import { userRoom } from './rooms.js';

const logger = loggerFor('ws-fanout');

const QUEUE = 'discordia-messaging.ws-fanout';
const LEGACY_DIRECT_TYPES: Record<string, string> = {
  'direct.message.created': 'dm.created',
  'direct.message.updated': 'dm.updated',
  'direct.message.deleted': 'dm.deleted',
  'direct.reaction.added': 'dm.reaction.added',
  'direct.reaction.removed': 'dm.reaction.removed',
};
const TIMEUUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROUTING_KEYS = [
  'message.created',
  'message.updated',
  'message.deleted',
  'reaction.added',
  'reaction.removed',
  'poll.updated',
  'message.pinned',
  'message.unpinned',
  'dm.created',
  'dm.updated',
  'dm.deleted',
  'dm.reaction.added',
  'dm.reaction.removed',
  'dm.pinned',
  'dm.unpinned',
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

  const routingKey = msg.fields.routingKey;
  const type = Object.hasOwn(LEGACY_DIRECT_TYPES, routingKey) ? LEGACY_DIRECT_TYPES[routingKey]! : routingKey;
  // Accept already-queued events from the previous deployment, but don't bind
  // or publish their old routing key anymore.
  if (!ROUTING_KEYS.includes(type)) {
    ch.nack(msg, false, false);
    return;
  }
  const dmCreated = routingKey === 'dm.created';
  const direct = type.startsWith('dm.');
  let participants: string[] | undefined;
  if (dmCreated) {
    if (![event.conversationId, event.senderId, event.recipientId].every(
      (id) => typeof id === 'string' && UUID_RE.test(id),
    ) || typeof event.messageId !== 'string' || !TIMEUUID_RE.test(event.messageId) ||
        String(event.senderId).toLowerCase() === String(event.recipientId).toLowerCase() ||
        typeof event.createdAt !== 'string' || !Number.isFinite(Date.parse(event.createdAt))) {
      logger.error({ eventId, type }, 'ws-fanout: invalid dm.created identifiers, discarding');
      ch.nack(msg, false, false);
      return;
    }
  } else if (direct) {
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
    let socketEvent: Record<string, unknown> = { ...event, type };
    if (dmCreated) {
      // The one Rabbit event contains no text. Read the authoritative snapshot
      // before claiming its ID, so a transient database failure can be retried.
      const senderId = String(event.senderId).toLowerCase();
      const recipientId = String(event.recipientId).toLowerCase();
      const conversationId = String(event.conversationId).toLowerCase();
      const conversation = await getDirectConversation(conversationId, senderId);
      if (!conversation.participantIds.includes(recipientId)) {
        throw new DirectError(403, 'invalid_dm_event', 'recipient is not a conversation participant');
      }
      const message = await getDirectMessage(conversationId, String(event.messageId).toLowerCase());
      if (message.authorId !== senderId ||
          message.createdAt !== new Date(String(event.createdAt)).toISOString()) {
        throw new DirectError(403, 'invalid_dm_event', 'message does not match dm.created');
      }
      participants = conversation.participantIds;
      // Same event name over Socket.IO, enriched only for the private chat.
      // This does not publish another Rabbit event.
      socketEvent = { eventId, type, conversation, message };
    }
    const isNew = await tryClaimEventId(eventId);
    if (!isNew) {
      logger.info({ eventId, type }, 'ws-fanout: duplicate eventId, ack without reprocessing');
      ch.ack(msg);
      return;
    }

    if (participants) {
      io.of('/direct').to(participants.map(userRoom)).emit(type, socketEvent);
    } else {
      io.to(channelId!).emit(type, event);
    }
    logger.info({ eventId, type, channelId }, 'ws-fanout: event emitted to room');

    ch.ack(msg);
  } catch (error) {
    if (dmCreated && error instanceof DirectError && [400, 403, 404].includes(error.status)) {
      logger.error({ err: error, eventId, type }, 'ws-fanout: invalid dm.created reference, discarding');
      ch.nack(msg, false, false);
      return;
    }
    logger.error(
      { err: error, eventId, type, channelId },
      'ws-fanout: processing failed, requeueing',
    );
    ch.nack(msg, false, true);
  }
};

const onHandlerFailure = logConsumerFailure(QUEUE);

let started = false;

/**
 * Binds channel events and private events, including the same dm.created
 * consumed by Notifications. Private snapshots go to the two user rooms.
 * Se registra como setup de la conexión (initRabbitMQ() la arranca): cola,
 * bindings y consumer se recrean después de cada reconexión. Requiere que
 * exista el Server de socket.io (createSocketServer()).
 */
export const initWsFanoutConsumer = async (io: SocketIOServer): Promise<void> => {
  if (started) {
    return;
  }
  started = true;

  // Se reaplica con un channel nuevo después de cada reconexión a RabbitMQ.
  await addRabbitMQSetup(async (ch) => {
    await ch.assertQueue(QUEUE, { durable: true });
    await Promise.all(Object.keys(LEGACY_DIRECT_TYPES).map((key) => ch.unbindQueue(QUEUE, MESSAGING_EXCHANGE, key)));
    await Promise.all(ROUTING_KEYS.map((key) => ch.bindQueue(QUEUE, MESSAGING_EXCHANGE, key)));

    await ch.consume(
      QUEUE,
      (msg) => {
        if (!msg) {
          return;
        }
        void handleFanoutMessage(io, ch, msg).catch(onHandlerFailure);
      },
      { noAck: false },
    );

    logger.info({ queue: QUEUE, routingKeys: ROUTING_KEYS }, 'ws fanout consumer ready');
  });
};
