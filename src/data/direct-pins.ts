import type { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { MAX_PINS_PER_CHANNEL, type PinRow } from './pins.js';

const keyspace = config.cassandra.keyspace;
const options = { prepare: true };

/** Tope de fijados por chat privado: el mismo que en los canales. */
export const MAX_PINS_PER_CONVERSATION = MAX_PINS_PER_CHANNEL;

const SELECT_PINS_CQL = `
  SELECT message_id, pinned_by, pinned_at
  FROM ${keyspace}.direct_pins_by_conversation
  WHERE conversation_id = ?
`;

const pinFromRow = (row: types.Row): PinRow => ({
  messageId: String(row.get('message_id')),
  pinnedBy: String(row.get('pinned_by')),
  pinnedAt: (row.get('pinned_at') as Date).toISOString(),
});

/** Fijados del chat, del más reciente al más viejo (a lo sumo 50: se ordena en memoria). */
export const listDirectPins = async (conversationId: string): Promise<PinRow[]> => {
  const result = await getCassandraClient().execute(SELECT_PINS_CQL, [conversationId], options);
  return result.rows
    .map(pinFromRow)
    .sort((a, b) => b.pinnedAt.localeCompare(a.pinnedAt) || b.messageId.localeCompare(a.messageId));
};

/** Ids (en minúsculas) de los mensajes fijados del chat, para marcar el historial. */
export const getDirectPinnedIds = async (conversationId: string): Promise<Set<string>> => {
  const result = await getCassandraClient().execute(SELECT_PINS_CQL, [conversationId], options);
  return new Set(result.rows.map((row) => String(row.get('message_id')).toLowerCase()));
};

export const insertDirectPin = async (
  conversationId: string, messageId: string, userId: string, pinnedAt: Date,
): Promise<void> => {
  await getCassandraClient().execute(
    `INSERT INTO ${keyspace}.direct_pins_by_conversation (conversation_id, message_id, pinned_by, pinned_at)
      VALUES (?, ?, ?, ?)`,
    [conversationId, messageId, userId, pinnedAt], options,
  );
};

/** Desfija un mensaje del chat. true si estaba fijado. */
export const deleteDirectPin = async (conversationId: string, messageId: string): Promise<boolean> => {
  const client = getCassandraClient();
  const current = (await client.execute(
    `${SELECT_PINS_CQL} AND message_id = ?`, [conversationId, messageId], options,
  )).first();
  if (!current) return false;
  await client.execute(
    `DELETE FROM ${keyspace}.direct_pins_by_conversation WHERE conversation_id = ? AND message_id = ?`,
    [conversationId, messageId], options,
  );
  return true;
};
