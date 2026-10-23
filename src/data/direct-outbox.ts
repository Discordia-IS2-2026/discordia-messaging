import { types } from "cassandra-driver";

import { config } from "../config/index.js";
import { getCassandraClient } from "../infra/cassandra.js";

const table = `${config.cassandra.keyspace}.direct_event_outbox`;
const options = { prepare: true, consistency: types.consistencies.localQuorum };
export const DIRECT_OUTBOX_SHARDS = 16;

export interface PendingDirectEvent {
  messageId: string;
  conversationId: string;
  authorId: string;
  recipientId: string;
  clientMsgId: string;
}

const shardFor = (messageId: string) =>
  parseInt(messageId.slice(-2), 16) % DIRECT_OUTBOX_SHARDS;

/** Write-ahead intent: must succeed BEFORE any message or inbox write. No TTL. */
export async function enqueueDirectEvent(
  event: PendingDirectEvent,
): Promise<void> {
  await getCassandraClient().execute(
    `INSERT INTO ${table} (shard, message_id, conversation_id, author_id, recipient_id, client_msg_id)
     VALUES (?, ?, ?, ?, ?, ?) IF NOT EXISTS`,
    [
      shardFor(event.messageId),
      event.messageId,
      event.conversationId,
      event.authorId,
      event.recipientId,
      event.clientMsgId,
    ],
    { ...options, serialConsistency: types.consistencies.localSerial },
  );
}

/** Bounded keyset pages. Failed rows do not hide later work in the partition. */
export async function pendingDirectEvents(
  shard: number,
  after?: string,
): Promise<PendingDirectEvent[]> {
  const result = await getCassandraClient().execute(
    `SELECT * FROM ${table} WHERE shard = ?${after ? " AND message_id > ?" : ""} LIMIT 50`,
    after ? [shard, after] : [shard],
    options,
  );
  return result.rows.map((row) => ({
    messageId: String(row.get("message_id")),
    conversationId: String(row.get("conversation_id")),
    authorId: String(row.get("author_id")),
    recipientId: String(row.get("recipient_id")),
    clientMsgId: row.get("client_msg_id") as string,
  }));
}

export async function removeDirectEvent(
  event: PendingDirectEvent,
): Promise<void> {
  await getCassandraClient().execute(
    `DELETE FROM ${table} WHERE shard = ? AND message_id = ?`,
    [shardFor(event.messageId), event.messageId],
    options,
  );
}
