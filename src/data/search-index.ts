import { types } from "cassandra-driver";

import { config } from "../config/index.js";
import { getCassandraClient } from "../infra/cassandra.js";
import { bucketFor } from "./bucket.js";

const keyspace = config.cassandra.keyspace;

export interface SearchDocument {
  channelId: string;
  messageId: string;
  authorId: string;
  content: string;
  deleted?: boolean;
}

// Index literal substrings, including searches of one or two Unicode characters.
// The index only locates candidates; messages_by_channel always supplies the result.
export function searchKeys(content: string, authorId: string): string[] {
  const characters = Array.from(content.toLowerCase());
  const keys = new Set<string>([`author:${authorId.toLowerCase()}`]);
  for (let size = 1; size <= 3; size += 1) {
    for (let offset = 0; offset + size <= characters.length; offset += 1) {
      keys.add(`text:${characters.slice(offset, offset + size).join("")}`);
    }
  }
  return [...keys];
}

export function searchKey(
  q: string | undefined,
  authorId: string | undefined,
): string {
  return q
    ? `text:${Array.from(q.toLowerCase()).slice(0, 3).join("")}`
    : `author:${authorId!}`;
}

export async function indexSearchDocument(
  document: SearchDocument,
): Promise<void> {
  if (document.deleted) return;
  const client = getCassandraClient();
  const createdAt = types.TimeUuid.fromString(document.messageId).getDate();
  const bucket = bucketFor(createdAt);
  const keys = searchKeys(document.content, document.authorId);
  // Small, unlogged batches bound request size. Upserts make retries/backfills safe.
  for (let offset = 0; offset < keys.length; offset += 32) {
    await client.batch(
      keys.slice(offset, offset + 32).map((key) => ({
        query: `INSERT INTO ${keyspace}.message_search_postings
        (channel_id, bucket, search_key, created_at, message_id) VALUES (?, ?, ?, ?, ?)`,
        params: [
          document.channelId,
          bucket,
          key,
          createdAt,
          document.messageId,
        ],
      })),
      { prepare: true, logged: false },
    );
  }
  await client.execute(
    `INSERT INTO ${keyspace}.message_search_buckets
    (channel_id, bucket) VALUES (?, ?)`,
    [document.channelId, bucket],
    { prepare: true },
  );
}

export async function searchBuckets(channelId: string): Promise<number[]> {
  const result = await getCassandraClient().execute(
    `SELECT bucket FROM ${keyspace}.message_search_buckets WHERE channel_id = ?`,
    [channelId],
    { prepare: true },
  );
  return result.rows.map((row) => row.get("bucket") as number);
}

export interface SearchCandidate {
  channelId: string;
  bucket: number;
  createdAt: string;
  messageId: string;
}

export async function searchCandidates(
  channelId: string,
  bucket: number,
  key: string,
  limit: number,
  before?: Pick<SearchCandidate, "createdAt" | "messageId">,
): Promise<SearchCandidate[]> {
  const result = await getCassandraClient().execute(
    `SELECT created_at, message_id FROM ${keyspace}.message_search_postings
      WHERE channel_id = ? AND bucket = ? AND search_key = ?
      ${before ? "AND (created_at, message_id) < (?, ?)" : ""} LIMIT ?`,
    [
      channelId,
      bucket,
      key,
      ...(before ? [new Date(before.createdAt), before.messageId] : []),
      limit,
    ],
    { prepare: true },
  );
  return result.rows.map((row) => ({
    channelId,
    bucket,
    createdAt: (row.get("created_at") as Date).toISOString(),
    messageId: row.get("message_id") as string,
  }));
}

export interface SearchMessage {
  messageId: string;
  channelId: string;
  authorId: string;
  content: string;
  edited: boolean;
  createdAt: string;
}

export async function readSearchMessage(
  candidate: SearchCandidate,
): Promise<SearchMessage | null> {
  const row = (
    await getCassandraClient().execute(
      `SELECT author_id, content, edited, deleted FROM ${keyspace}.messages_by_channel
      WHERE channel_id = ? AND bucket = ? AND message_id = ?`,
      [candidate.channelId, candidate.bucket, candidate.messageId],
      { prepare: true },
    )
  ).first();
  if (!row || row.get("deleted")) return null;
  return {
    messageId: candidate.messageId,
    channelId: candidate.channelId,
    authorId: String(row.get("author_id")),
    content: row.get("content") as string,
    edited: row.get("edited") as boolean,
    createdAt: candidate.createdAt,
  };
}
