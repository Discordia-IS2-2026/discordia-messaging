import { types } from 'cassandra-driver';
import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { bucketFor } from './bucket.js';

export interface ActivityMessagesInput {
  serverId: string;
  includeArchive: boolean;
  channelIds: string[];
  from: Date;
  to: Date;
}

export interface ActivityMessagesResult {
  messagesSent: number;
  messageIds: string[];
  activeUserIds: string[];
  messageDates: Record<string, string>;
  activeUserIdsByDate: Record<string, string[]>;
}

/** Idempotent write; intentionally independent of channel/message purges. */
export async function recordActivityMessage(serverId: string, messageId: string, authorId: string): Promise<void> {
  const id = types.TimeUuid.fromString(messageId);
  await getCassandraClient().execute(
    `INSERT INTO ${config.cassandra.keyspace}.activity_messages_by_server
      (server_id, bucket, message_id, author_id) VALUES (?, ?, ?, ?)`,
    [serverId, bucketFor(id.getDate()), id, authorId],
    { prepare: true },
  );
}

/** Scan only the channel/month partitions that overlap [from, to). */
export async function getActivityMessages({
  serverId,
  includeArchive,
  channelIds,
  from,
  to,
}: ActivityMessagesInput): Promise<ActivityMessagesResult> {
  const client = getCassandraClient();
  const activeUsers = new Set<string>();
  const seenMessageIds = new Set<string>();
  const messageDates: Record<string, string> = {};
  const dailyActiveUsers = new Map<string, Set<string>>();
  const cql = `SELECT message_id, author_id FROM ${config.cassandra.keyspace}.messages_by_channel
    WHERE channel_id = ? AND bucket = ? AND message_id >= ? AND message_id < ?`;

  const collect = (rows: { get: (name: string) => unknown }[]) => {
    for (const row of rows) {
      const id = row.get('message_id') as types.TimeUuid;
      const authorId = row.get('author_id') as types.Uuid | null;
      if (!id || !authorId || seenMessageIds.has(id.toString())) continue;
      seenMessageIds.add(id.toString());
      messageDates[id.toString()] = id.getDate().toISOString().slice(0, 10);
      const date = messageDates[id.toString()]!;
      if (!dailyActiveUsers.has(date)) dailyActiveUsers.set(date, new Set());
      dailyActiveUsers.get(date)!.add(authorId.toString());
      activeUsers.add(authorId.toString());
    }
  };

  // Archive covers messages in channels deleted after this feature was deployed.
  let month = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  while (includeArchive && month < to) {
    const nextMonth = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
    const lower = from > month ? from : month;
    const upper = to < nextMonth ? to : nextMonth;
    if (lower < upper) {
      let pageState: string | undefined;
      do {
        const result = await client.execute(
          `SELECT message_id, author_id FROM ${config.cassandra.keyspace}.activity_messages_by_server
            WHERE server_id = ? AND bucket = ? AND message_id >= ? AND message_id < ?`,
          [serverId, bucketFor(month), types.TimeUuid.min(lower, 0), types.TimeUuid.min(upper, 0)],
          { prepare: true, fetchSize: 500, pageState, autoPage: false },
        );
        collect(result.rows);
        pageState = result.pageState ?? undefined;
      } while (pageState);
    }
    month = nextMonth;
  }

  for (const channelId of new Set(channelIds)) {
    let month = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
    while (month < to) {
      const nextMonth = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
      const lower = from > month ? from : month;
      const upper = to < nextMonth ? to : nextMonth;
      if (lower < upper) {
        let pageState: string | undefined;
        do {
          const result = await client.execute(
            cql,
            [channelId, bucketFor(month), types.TimeUuid.min(lower, 0), types.TimeUuid.min(upper, 0)],
            { prepare: true, fetchSize: 500, pageState, autoPage: false },
          );
          collect(result.rows);
          pageState = result.pageState ?? undefined;
        } while (pageState);
      }
      month = nextMonth;
    }
  }

  return {
    messagesSent: seenMessageIds.size,
    messageIds: [...seenMessageIds],
    activeUserIds: [...activeUsers].sort(),
    messageDates,
    activeUserIdsByDate: Object.fromEntries([...dailyActiveUsers].map(([date, users]) => [date, [...users].sort()])),
  };
}
