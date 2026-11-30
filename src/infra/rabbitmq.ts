import { randomUUID } from 'node:crypto';

import type { ConsumeMessage } from 'amqplib';
import { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import type { Poll } from '../data/polls.js';
import type { ForwardedInfo } from '../data/forward.js';
import type { MessageAttachment } from '../data/attachments.js';
import type { MessageComponent } from '../data/components.js';
import type { MessageEmbed } from '../data/embeds.js';
import type { Message } from '../data/messages.js';
import type { ReplyReference } from '../data/replies.js';
import { loggerFor } from '../logging/logger.js';
import { getCassandraClient } from './cassandra.js';
import { RabbitMQConnection } from './rabbitmq-connection.js';
import type { ChannelSetup } from './rabbitmq-connection.js';

const logger = loggerFor('rabbitmq');

export const MESSAGING_EXCHANGE = 'discordia.messaging';

/**
 * Conexión única del proceso, con reconexión automática. La topología propia
 * (los exchanges) es el primer setup; cada consumer registra el suyo con
 * addRabbitMQSetup. Todos se reaplican después de cada reconexión.
 */
const connection = new RabbitMQConnection(config.rabbitmq.url, logger);

let topologyRegistered = false;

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

/** Exchanges propios y de discordia-servers: antes que los setups de los consumers. */
const declareExchanges: ChannelSetup = async (ch) => {
  await ch.assertExchange(MESSAGING_EXCHANGE, 'topic', { durable: true });

  // TODO: confirmar el nombre real del exchange de discordia-servers (no está
  // documentado todavía) y actualizar RABBITMQ_SERVERS_EXCHANGE si difiere.
  // assertExchange es idempotente: si discordia-servers todavía no lo declaró,
  // lo crea acá sin romper; si ya existe con el mismo tipo/durability, no-op.
  await ch.assertExchange(config.rabbitmq.serversExchange, 'topic', {
    durable: true,
  });
};

/**
 * Arranca la conexión. Nunca tira: si el broker todavía no está (orden de
 * arranque), el servicio arranca igual, /readyz da 503 y se reintenta en
 * segundo plano hasta conectar.
 */
export const initRabbitMQ = async (): Promise<void> => {
  if (!topologyRegistered) {
    topologyRegistered = true;
    await connection.addSetup(declareExchanges);
  }
  await connection.start();
  if (!connection.isConnected()) {
    logger.warn('RabbitMQ not available at startup; retrying in the background');
  }
};

/**
 * Registra la topología y el consumer de un módulo: se aplica ya si hay
 * conexión y de nuevo, con un channel nuevo, después de cada reconexión. El
 * consumer tiene que usar el channel que recibe (no guardarse uno). No tira.
 */
export const addRabbitMQSetup = (setup: ChannelSetup): Promise<void> => connection.addSetup(setup);

/** Round trip real contra el broker. Lo usa /readyz: falla mientras no hay conexión. */
export const pingRabbitMQ = (): Promise<void> => connection.ping();

/** Cierra la conexión y corta los reintentos (apagado). */
export const closeRabbitMQ = (): Promise<void> => connection.close();

/** Log de un handler de consumer que falló sin manejar (ej. ack sobre un channel ya cerrado). */
export const logConsumerFailure =
  (queue: string) =>
  (error: unknown): void => {
    logger.warn(
      { err: error, queue },
      'consumer handler failed (channel closed?); the broker will redeliver',
    );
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
  /** Cita del mensaje al que responde, o null (src/data/replies.ts). */
  replyTo: ReplyReference | null;
  /** Encuesta del mensaje, o null (src/data/polls.ts). */
  poll: Poll | null;
  /** Archivos adjuntos ([] si no tiene), validados contra discordia-media. */
  attachments: MessageAttachment[];
  /** Solo si es un reenvío (src/data/forward.ts). */
  forwarded?: ForwardedInfo;
  /** Botones del mensaje (solo si los puso un bot). */
  components?: MessageComponent[];
  edited: boolean;
  deleted: boolean;
  createdAt: string;
  clientMsgId: string;
  /** Servidor del canal, si check-membership lo devolvió; si no, el campo no va. */
  serverId?: string;
  /** Solo en hilos: el canal del que salió, si check-membership lo devolvió. */
  parentChannelId?: string;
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
  /**
   * Vistas previas de los links, solo si cambiaron (las publica
   * src/jobs/link-embeds.ts). Ausente: el cliente conserva las que tenía.
   */
  embeds?: MessageEmbed[];
  /**
   * Botones del mensaje, solo si cambiaron (PUT .../components; [] = se sacaron).
   * Ausente: el cliente conserva los que tenía.
   */
  components?: MessageComponent[];
  /** Servidor del canal, si check-membership lo devolvió; si no, el campo no va. */
  serverId?: string;
}

/**
 * Alguien tocó un botón de un mensaje (`message.interaction`). No va a los
 * clientes: lo consume el bot autor del mensaje (p. ej. discordia-music).
 */
export interface MessageInteractionEventPayload {
  channelId: string;
  messageId: string;
  /** Autor del mensaje: el bot que tiene que responder. */
  messageAuthorId: string;
  componentId: string;
  /** Quien tocó el botón. */
  userId: string;
  createdAt: string;
  serverId?: string;
}

export interface MessageDeletedEventPayload {
  channelId: string;
  bucket: number;
  messageId: string;
  authorId: string;
  /** Quien lo eliminó: el autor o alguien con MANAGE_MESSAGES/ADMINISTRATOR. */
  deletedBy: string;
  /** true si quien lo eliminó no es el autor (`authorId`). */
  byModerator: boolean;
  /** Siempre vacío: el texto de un mensaje borrado no se publica. */
  content: '';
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

/** Votos o fin de una encuesta: lleva la encuesta completa, ya actualizada. */
export interface PollUpdatedEventPayload {
  channelId: string;
  messageId: string;
  /** Quién votó, quitó su voto o la terminó. */
  userId: string;
  poll: Poll;
  serverId?: string;
}

/** Un mensaje del canal quedó fijado: lleva el mensaje para sumarlo a la lista sin recargarla. */
export interface MessagePinnedEventPayload {
  channelId: string;
  messageId: string;
  /** Quién lo fijó. */
  userId: string;
  pinnedAt: string;
  message: Message;
  /** Aviso "X fijó un mensaje" que quedó en el canal (null si no se pudo crear). */
  systemMessage: Message | null;
  serverId?: string;
}

/** Se desfijó un mensaje (a mano o porque se borró). */
export interface MessageUnpinnedEventPayload {
  channelId: string;
  messageId: string;
  /** Quién lo desfijó (o borró el mensaje). */
  userId: string;
  serverId?: string;
}

/** Ids del payload que se pueden loguear (nunca content). */
const LOGGABLE_IDS = ['channelId', 'conversationId', 'messageId'] as const;

const loggableIds = (payload: object): Record<string, unknown> => {
  const record = payload as Record<string, unknown>;
  return Object.fromEntries(
    LOGGABLE_IDS.filter((key) => typeof record[key] === 'string').map((key) => [key, record[key]]),
  );
};

/**
 * Publica al exchange discordia.messaging; agrega eventId. routingKey = type.
 *
 * Best effort, sin outbox (docs/contracts/mensajeria.contract.md): sin conexión
 * (broker caído o reconectando) el evento se descarta con un warn con sus ids,
 * nunca con el contenido. Nunca tira ni queda colgada: el mensaje ya está
 * persistido en Cassandra y la respuesta HTTP no depende de esto.
 */
export const publishEvent = async <T extends object>(type: string, payload: T): Promise<void> => {
  const event = { eventId: randomUUID(), type, ...payload };
  const ch = connection.getChannel();
  if (!ch) {
    logger.warn(
      { type, eventId: event.eventId, ...loggableIds(payload) },
      'RabbitMQ is not connected; event not published',
    );
    return;
  }

  let ok: boolean;
  try {
    ok = ch.publish(MESSAGING_EXCHANGE, type, Buffer.from(JSON.stringify(event)), {
      contentType: 'application/json',
      persistent: true,
    });
  } catch (error) {
    // El channel se cerró entre getChannel() y publish (IllegalOperationError).
    logger.warn(
      { err: error, type, eventId: event.eventId, ...loggableIds(payload) },
      'RabbitMQ publish failed; event not published',
    );
    return;
  }
  if (!ok) {
    logger.warn(
      { type, eventId: event.eventId },
      'publishEvent: internal buffer full (backpressure)',
    );
  }

  logger.info({ type, eventId: event.eventId }, 'event published');
};
