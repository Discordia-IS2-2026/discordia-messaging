import { config } from "../config/index.js";
import { getCassandraClient } from "../infra/cassandra.js";
import { loggerFor } from "../logging/logger.js";

const logger = loggerFor("channels");
const KEYSPACE = config.cassandra.keyspace;

const INSERT_DELETED_CHANNEL_CQL = `
  INSERT INTO ${KEYSPACE}.deleted_channels (channel_id, deleted_at) VALUES (?, ?)
`;

const SELECT_DELETED_CHANNEL_CQL = `
  SELECT channel_id FROM ${KEYSPACE}.deleted_channels WHERE channel_id = ?
`;

/**
 * Marca un canal como borrado. INSERT simple (upsert), sin LWT: a diferencia
 * de idempotency_store, acá no importa si ya existía la fila — channel.deleted
 * es idempotente por naturaleza (marcarlo dos veces no cambia el resultado).
 */
export const markChannelDeleted = async (channelId: string): Promise<void> => {
  const client = getCassandraClient();
  await client.execute(INSERT_DELETED_CHANNEL_CQL, [channelId, new Date()], {
    prepare: true,
  });
  logger.info({ channelId }, "channel marked as deleted");
};

export const isChannelDeleted = async (channelId: string): Promise<boolean> => {
  const client = getCassandraClient();
  const result = await client.execute(SELECT_DELETED_CHANNEL_CQL, [channelId], {
    prepare: true,
  });
  return Boolean(result.first());
};
