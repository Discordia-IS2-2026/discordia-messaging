import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "cassandra-driver";

import { config } from "../config/index.js";
import { indexSearchDocument } from "../data/search-index.js";
import { initCassandraClient } from "../infra/cassandra.js";

export async function backfillSearch(client: Client): Promise<number> {
  let count = 0;
  // This administrative scan streams existing data in small pages. User searches
  // never scan the history. It is safe to rerun while new messages/edits arrive.
  let pageState: string | undefined;
  do {
    const page = await client.execute(
      `SELECT channel_id, message_id, author_id, content, deleted, system_type
      FROM ${config.cassandra.keyspace}.messages_by_channel`,
      [],
      { fetchSize: 100, pageState },
    );
    for (const row of page.rows) {
      // Los avisos del sistema no tienen texto ni se buscan por autor.
      if (row.get("deleted") || row.get("system_type")) continue;
      await indexSearchDocument({
        channelId: String(row.get("channel_id")),
        messageId: String(row.get("message_id")),
        authorId: String(row.get("author_id")),
        content: row.get("content") as string,
      });
      count += 1;
    }
    pageState = page.pageState;
  } while (pageState);
  return count;
}

// Keep completion in the database so recreating the container does not rescan
// the history. A failed/partial run leaves no marker and can safely be retried.
export async function backfillSearchOnce(client: Client): Promise<number | null> {
  const job = "message-search-v1";
  const completed = await client.execute(
    `SELECT completed_at FROM ${config.cassandra.keyspace}.message_search_jobs WHERE job = ?`,
    [job],
    { prepare: true },
  );
  if (completed.rows.length > 0) return null;
  const count = await backfillSearch(client);
  await client.execute(
    `INSERT INTO ${config.cassandra.keyspace}.message_search_jobs (job, completed_at) VALUES (?, ?)`,
    [job, new Date()],
    { prepare: true },
  );
  return count;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const client = await initCassandraClient();
  try {
    const count = process.argv.includes("--once")
      ? await backfillSearchOnce(client)
      : await backfillSearch(client);
    console.info(
      count === null
        ? "Search backfill already completed; skipping."
        : `Indexed ${count} existing messages.`,
    );
  } finally {
    await client.shutdown();
  }
}
