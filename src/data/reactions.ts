import { types } from "cassandra-driver";

import { config } from "../config/index.js";
import { getCassandraClient } from "../infra/cassandra.js";
import { loggerFor } from "../logging/logger.js";

const logger = loggerFor("reactions");
const KEYSPACE = config.cassandra.keyspace;

export interface AddReactionInput {
  channelId: string;
  messageId: string;
  userId: string;
  emoji: string;
}

export interface AddReactionResult {
  channelId: string;
  messageId: string;
  emoji: string;
  userId: string;
  /** false si la reacción ya existía (no-op idempotente). */
  added: boolean;
}

export interface RemoveReactionInput {
  channelId: string;
  messageId: string;
  userId: string;
  emoji: string;
}

export interface RemoveReactionResult {
  channelId: string;
  /** false si la reacción no existía (no-op idempotente). */
  removed: boolean;
}

export interface ReactionsSummary {
  channelId: string;
  reactions: ReactionGroup[];
}

export interface ReactionGroup {
  emoji: string;
  count: number;
  userIds: string[];
}

const SELECT_MESSAGE_INDEX_CQL = `
  SELECT channel_id FROM ${KEYSPACE}.messages_by_id WHERE message_id = ?
`;

const INSERT_REACTION_CQL = `
  INSERT INTO ${KEYSPACE}.reactions_by_message (message_id, emoji, user_id, added_at)
  VALUES (?, ?, ?, ?) IF NOT EXISTS
`;

const DELETE_REACTION_CQL = `
  DELETE FROM ${KEYSPACE}.reactions_by_message
  WHERE message_id = ? AND emoji = ? AND user_id = ? IF EXISTS
`;

const SELECT_REACTIONS_CQL = `
  SELECT emoji, user_id FROM ${KEYSPACE}.reactions_by_message WHERE message_id = ?
`;

/** Resuelve el canal del mensaje vía messages_by_id. null si el mensaje no existe. */
const resolveMessageChannel = async (
  messageId: string,
): Promise<string | null> => {
  const client = getCassandraClient();
  const row = (
    await client.execute(SELECT_MESSAGE_INDEX_CQL, [messageId], {
      prepare: true,
    })
  ).first();
  if (!row) {
    return null;
  }
  return (row.get("channel_id") as types.Uuid).toString();
};

export const addReaction = async ({
  channelId,
  messageId,
  userId,
  emoji,
}: AddReactionInput): Promise<AddReactionResult | null> => {
  const resolvedChannel = await resolveMessageChannel(messageId);
  if (resolvedChannel === null || resolvedChannel !== channelId) {
    return null;
  }

  const client = getCassandraClient();
  const result = await client.execute(
    INSERT_REACTION_CQL,
    [messageId, emoji, userId, types.TimeUuid.now()],
    {
      prepare: true,
      // Mismo patrón LWT que idempotency_store: IF NOT EXISTS hace que el
      // toggle sea idempotente bajo reintento y deja saber si hubo cambio.
      consistency: types.consistencies.localQuorum,
      serialConsistency: types.consistencies.localSerial,
    },
  );
  const added = result.wasApplied();

  logger.info({ messageId, emoji, userId, channelId, added }, "reaction added");

  return { channelId, messageId, emoji, userId, added };
};

export const removeReaction = async ({
  channelId,
  messageId,
  userId,
  emoji,
}: RemoveReactionInput): Promise<RemoveReactionResult | null> => {
  const resolvedChannel = await resolveMessageChannel(messageId);
  if (resolvedChannel === null || resolvedChannel !== channelId) {
    return null;
  }

  const client = getCassandraClient();
  const result = await client.execute(
    DELETE_REACTION_CQL,
    [messageId, emoji, userId],
    {
      prepare: true,
      consistency: types.consistencies.localQuorum,
      serialConsistency: types.consistencies.localSerial,
    },
  );
  const removed = result.wasApplied();

  logger.info(
    { messageId, emoji, userId, channelId, removed },
    "reaction removed",
  );

  return { channelId, removed };
};

/** "Quién reaccionó": agrupado por emoji, con los userIds. null si el mensaje no existe. */
export const getReactions = async (
  messageId: string,
): Promise<ReactionsSummary | null> => {
  const channelId = await resolveMessageChannel(messageId);
  if (channelId === null) {
    return null;
  }

  const client = getCassandraClient();
  const result = await client.execute(SELECT_REACTIONS_CQL, [messageId], {
    prepare: true,
  });
  const byEmoji = new Map<string, string[]>();
  for (const row of result.rows) {
    const emoji = row.get("emoji") as string;
    const userId = (row.get("user_id") as types.Uuid).toString();
    const userIds = byEmoji.get(emoji) ?? [];
    userIds.push(userId);
    byEmoji.set(emoji, userIds);
  }

  const reactions: ReactionGroup[] = [...byEmoji.entries()].map(
    ([emoji, userIds]) => ({
      emoji,
      count: userIds.length,
      userIds,
    }),
  );

  return { channelId, reactions };
};
