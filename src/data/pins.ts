import type { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { loggerFor } from '../logging/logger.js';
import { bucketForMessageId } from './messages.js';

const logger = loggerFor('pins');
const KEYSPACE = config.cassandra.keyspace;

/** Tope de mensajes fijados por canal (el de Discord). */
export const MAX_PINS_PER_CHANNEL = 50;

/** El mensaje no existe en ese canal o está borrado. */
export class PinTargetNotFoundError extends Error {
  constructor() {
    super('message not found or deleted');
    this.name = 'PinTargetNotFoundError';
  }
}

/** Los avisos del sistema no se fijan. */
export class PinSystemMessageError extends Error {
  constructor() {
    super('system messages cannot be pinned');
    this.name = 'PinSystemMessageError';
  }
}

/** El canal ya tiene MAX_PINS_PER_CHANNEL mensajes fijados. */
export class PinLimitError extends Error {
  constructor() {
    super(`a channel can have at most ${MAX_PINS_PER_CHANNEL} pinned messages`);
    this.name = 'PinLimitError';
  }
}

export interface PinRow {
  messageId: string;
  /** Quién lo fijó. */
  pinnedBy: string;
  /** Cuándo (ISO 8601). */
  pinnedAt: string;
}

const SELECT_PINS_CQL = `
  SELECT message_id, pinned_by, pinned_at
  FROM ${KEYSPACE}.pins_by_channel
  WHERE channel_id = ?
`;

const SELECT_PIN_CQL = `${SELECT_PINS_CQL} AND message_id = ?`;

const INSERT_PIN_CQL = `
  INSERT INTO ${KEYSPACE}.pins_by_channel (channel_id, message_id, pinned_by, pinned_at)
  VALUES (?, ?, ?, ?)
`;

const DELETE_PIN_CQL = `
  DELETE FROM ${KEYSPACE}.pins_by_channel WHERE channel_id = ? AND message_id = ?
`;

const DELETE_CHANNEL_PINS_CQL = `
  DELETE FROM ${KEYSPACE}.pins_by_channel WHERE channel_id = ?
`;

const SELECT_TARGET_CQL = `
  SELECT deleted, system_type FROM ${KEYSPACE}.messages_by_channel
  WHERE channel_id = ? AND bucket = ? AND message_id = ?
`;

const pinFromRow = (row: types.Row): PinRow => ({
  messageId: String(row.get('message_id')),
  pinnedBy: String(row.get('pinned_by')),
  pinnedAt: (row.get('pinned_at') as Date).toISOString(),
});

/**
 * Fijados del canal, del más reciente al más viejo (como los muestra Discord).
 * La partición tiene a lo sumo MAX_PINS_PER_CHANNEL filas: se ordena en memoria.
 */
export const listPins = async (channelId: string): Promise<PinRow[]> => {
  const result = await getCassandraClient().execute(SELECT_PINS_CQL, [channelId], {
    prepare: true,
  });
  return result.rows
    .map(pinFromRow)
    .sort((a, b) => b.pinnedAt.localeCompare(a.pinnedAt) || b.messageId.localeCompare(a.messageId));
};

/** Ids (en minúsculas) de los mensajes fijados del canal, para marcar el historial. */
export const getPinnedMessageIds = async (channelId: string): Promise<Set<string>> => {
  const result = await getCassandraClient().execute(SELECT_PINS_CQL, [channelId], {
    prepare: true,
  });
  return new Set(result.rows.map((row) => String(row.get('message_id')).toLowerCase()));
};

export interface PinMessageInput {
  channelId: string;
  messageId: string;
  userId: string;
}

export interface PinMessageResult {
  pin: PinRow;
  /** false si ya estaba fijado: se devuelve el pin original, sin cambios. */
  created: boolean;
}

/**
 * Fija un mensaje del canal. Idempotente: si ya estaba fijado conserva quién y
 * cuándo lo fijó. El mensaje tiene que existir en ese canal y no estar borrado.
 */
export const pinMessage = async ({
  channelId,
  messageId,
  userId,
}: PinMessageInput): Promise<PinMessageResult> => {
  const client = getCassandraClient();
  const target = (
    await client.execute(SELECT_TARGET_CQL, [channelId, bucketForMessageId(messageId), messageId], {
      prepare: true,
    })
  ).first();
  if (!target || target.get('deleted') === true) throw new PinTargetNotFoundError();
  if (target.get('system_type')) throw new PinSystemMessageError();

  const existing = await listPins(channelId);
  const current = existing.find((pin) => pin.messageId.toLowerCase() === messageId);
  if (current) return { pin: current, created: false };
  if (existing.length >= MAX_PINS_PER_CHANNEL) throw new PinLimitError();

  const pinnedAt = new Date();
  await client.execute(INSERT_PIN_CQL, [channelId, messageId, userId, pinnedAt], { prepare: true });
  logger.info({ channelId, messageId }, 'message pinned');
  return { pin: { messageId, pinnedBy: userId, pinnedAt: pinnedAt.toISOString() }, created: true };
};

/** Desfija un mensaje. true si estaba fijado. */
export const unpinMessage = async (channelId: string, messageId: string): Promise<boolean> => {
  const client = getCassandraClient();
  const current = (
    await client.execute(SELECT_PIN_CQL, [channelId, messageId], { prepare: true })
  ).first();
  if (!current) return false;
  await client.execute(DELETE_PIN_CQL, [channelId, messageId], { prepare: true });
  logger.info({ channelId, messageId }, 'message unpinned');
  return true;
};

/** Borra todos los fijados de un canal (purga de channel.deleted). */
export const purgeChannelPins = async (channelId: string): Promise<void> => {
  await getCassandraClient().execute(DELETE_CHANNEL_PINS_CQL, [channelId], { prepare: true });
};

/** Borra el fijado de un mensaje purgado, si lo tenía. */
export const purgeMessagePin = async (channelId: string, messageId: string): Promise<void> => {
  await getCassandraClient().execute(DELETE_PIN_CQL, [channelId, messageId], { prepare: true });
};
