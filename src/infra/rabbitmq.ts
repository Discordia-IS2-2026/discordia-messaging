import { randomUUID } from 'node:crypto';

import { connect } from 'amqplib';
import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib';
import { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { loggerFor } from '../logging/logger.js';
import { getCassandraClient } from './cassandra.js';

const logger = loggerFor('rabbitmq');

export const MESSAGING_EXCHANGE = 'discordia.messaging';

let channelModel: ChannelModel | undefined;
let channel: Channel | undefined;

const INSERT_IDEMPOTENCY_CQL = `
  INSERT INTO ${config.cassandra.keyspace}.idempotency_store (operation_key, context, created_at)
  VALUES (?, ?, ?)
  IF NOT EXISTS
`;

const SELECT_IDEMPOTENCY_CQL = `
  SELECT operation_key FROM ${config.cassandra.keyspace}.idempotency_store WHERE operation_key = ?
`;

/**
 * Solo lectura: true si el eventId ya se procesó. Para consumidores cuyo efecto
 * es idempotente y que registran el eventId DESPUÉS de aplicarlo (con
 * tryClaimEventId): si el efecto falla, el eventId no queda marcado y el
 * reintento vuelve a correr en lugar de descartarse como duplicado.
 */
export const isEventProcessed = async (eventId: string): Promise<boolean> => {
  const client = getCassandraClient();
  const result = await client.execute(SELECT_IDEMPOTENCY_CQL, [eventId], {
    prepare: true,
    consistency: types.consistencies.localQuorum,
  });
  return Boolean(result.first());
};

/**
 * Reclama un eventId en idempotency_store (mismo patrón LWT que
 * src/data/messages.ts). true si es la primera vez que se ve este eventId.
 */
export const tryClaimEventId = async (eventId: string): Promise<boolean> => {
  const client = getCassandraClient();
  const context = JSON.stringify({
    type: 'rabbitmq.consumer',
    status: 'processed',
  });
  const result = await client.execute(INSERT_IDEMPOTENCY_CQL, [eventId, context, new Date()], {
    prepare: true,
    consistency: types.consistencies.localQuorum,
    serialConsistency: types.consistencies.localSerial,
  });
  return result.wasApplied();
};

export interface ParsedEvent {
  eventId: string;
  event: Record<string, unknown>;
}

/** Parsea el body de un mensaje AMQP y valida que tenga eventId (string). */
export const parseEventMessage = (msg: ConsumeMessage): ParsedEvent | undefined => {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const eventId = typeof event.eventId === 'string' ? event.eventId : undefined;
  if (!eventId) {
    return undefined;
  }
  return { eventId, event };
};

export const initRabbitMQ = async (): Promise<void> => {
  if (channel) {
    return;
  }

  let model: ChannelModel;
  try {
    model = await connect(config.rabbitmq.url);
  } catch (error) {
    logger.error({ err: error }, 'failed to connect to RabbitMQ');
    throw error;
  }

  model.on('error', (err) => logger.error({ err }, 'RabbitMQ connection error'));
  model.on('close', () => logger.warn('RabbitMQ connection closed'));

  const ch = await model.createChannel();
  ch.on('error', (err) => logger.error({ err }, 'RabbitMQ channel error'));

  await ch.assertExchange(MESSAGING_EXCHANGE, 'topic', { durable: true });

  // TODO: confirmar el nombre real del exchange de discordia-servers (no está
  // documentado todavía) y actualizar RABBITMQ_SERVERS_EXCHANGE si difiere.
  // assertExchange es idempotente: si discordia-servers todavía no lo declaró,
  // lo crea acá sin romper; si ya existe con el mismo tipo/durability, no-op.
  await ch.assertExchange(config.rabbitmq.serversExchange, 'topic', {
    durable: true,
  });

  await ch.prefetch(10);

  channelModel = model;
  channel = ch;

  logger.info(
    {
      exchange: MESSAGING_EXCHANGE,
      serversExchange: config.rabbitmq.serversExchange,
    },
    'connected to RabbitMQ',
  );
};

export const getRabbitMQChannel = (): Channel => {
  if (!channel) {
    throw new Error('RabbitMQ channel is not initialized. Call initRabbitMQ() first.');
  }
  return channel;
};

/**
 * Round trip real contra el broker (abre y cierra un channel). Lo usa /readyz:
 * falla si initRabbitMQ() no corrió o si la conexión se cerró después.
 */
export const pingRabbitMQ = async (): Promise<void> => {
  if (!channelModel || !channel) {
    throw new Error('RabbitMQ is not connected');
  }
  const probe = await channelModel.createChannel();
  await probe.close();
};

export const closeRabbitMQ = async (): Promise<void> => {
  try {
    await channel?.close();
    await channelModel?.close();
  } catch (error) {
    logger.error({ err: error }, 'error closing RabbitMQ connection');
  } finally {
    channel = undefined;
    channelModel = undefined;
  }
};

/** Shape exacto del contrato (docs/contracts/mensajeria.contract.md, "Eventos de RabbitMQ"). */
export interface MessageCreatedEventPayload {
  channelId: string;
  bucket: number;
  messageId: string;
  authorId: string;
  content: string;
  /** Ids de usuarios mencionados, validados server-side (src/infra/mentions.ts). */
  mentions: string[];
  /** Ids de roles mencionados (`<@&roleId>`), validados server-side (CA2). */
  mentionedRoles: string[];
  /** `true` si `@everyone` fue aceptado server-side (CA3). */
  mentionsEveryone: boolean;
  edited: boolean;
  deleted: boolean;
  createdAt: string;
  clientMsgId: string;
  /** Servidor del canal, si check-membership lo devolvió; si no, el campo no va. */
  serverId?: string;
}

export interface MessageUpdatedEventPayload {
  channelId: string;
  bucket: number;
  messageId: string;
  authorId: string;
  content: string;
  edited: boolean;
  deleted: boolean;
  createdAt: string;
  /** Servidor del canal, si check-membership lo devolvió; si no, el campo no va. */
  serverId?: string;
}

export interface MessageDeletedEventPayload {
  channelId: string;
  bucket: number;
  messageId: string;
  authorId: string;
  content: string;
  edited: boolean;
  deleted: boolean;
  createdAt: string;
  /** Servidor del canal, si check-membership lo devolvió; si no, el campo no va. */
  serverId?: string;
}

export interface ReactionEventPayload {
  channelId: string;
  messageId: string;
  userId: string;
  emoji: string;
}

/** Publica al exchange discordia.messaging; agrega eventId. routingKey = type. */
export const publishEvent = async <T extends object>(type: string, payload: T): Promise<void> => {
  const ch = getRabbitMQChannel();
  const event = { eventId: randomUUID(), type, ...payload };

  const ok = ch.publish(MESSAGING_EXCHANGE, type, Buffer.from(JSON.stringify(event)), {
    contentType: 'application/json',
    persistent: true,
  });
  if (!ok) {
    logger.warn(
      { type, eventId: event.eventId },
      'publishEvent: internal buffer full (backpressure)',
    );
  }

  logger.info({ type, eventId: event.eventId }, 'event published');
};
