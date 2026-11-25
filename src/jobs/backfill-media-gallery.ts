import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from 'cassandra-driver';

import { config } from '../config/index.js';
import { attachmentsFromColumn } from '../data/attachments.js';
import { indexMessageMedia, mediaKindsOf } from '../data/media-gallery-index.js';
import { initCassandraClient } from '../infra/cassandra.js';

/**
 * Indexa en la galería los mensajes con adjuntos que ya existían. Recorre
 * messages_by_channel en páginas chicas (es administrativo: la galería nunca
 * recorre el historial). Se puede repetir con mensajes nuevos llegando: son upserts.
 */
export async function backfillMediaGallery(client: Client): Promise<number> {
  let count = 0;
  let pageState: string | undefined;
  do {
    const page = await client.execute(
      `SELECT channel_id, message_id, attachments, deleted
      FROM ${config.cassandra.keyspace}.messages_by_channel`,
      [],
      { fetchSize: 100, pageState },
    );
    for (const row of page.rows) {
      if (row.get('deleted')) continue;
      const attachments = attachmentsFromColumn(row.get('attachments'));
      if (mediaKindsOf(attachments).length === 0) continue;
      await indexMessageMedia({
        channelId: String(row.get('channel_id')),
        messageId: String(row.get('message_id')),
        attachments,
      });
      count += 1;
    }
    pageState = page.pageState;
  } while (pageState);
  return count;
}

// La marca queda en la base: recrear el contenedor no vuelve a recorrer el
// historial. Una corrida que falla no deja marca y se puede reintentar.
export async function backfillMediaGalleryOnce(client: Client): Promise<number | null> {
  const job = 'media-gallery-v1';
  const completed = await client.execute(
    `SELECT completed_at FROM ${config.cassandra.keyspace}.message_search_jobs WHERE job = ?`,
    [job],
    { prepare: true },
  );
  if (completed.rows.length > 0) return null;
  const count = await backfillMediaGallery(client);
  await client.execute(
    `INSERT INTO ${config.cassandra.keyspace}.message_search_jobs (job, completed_at) VALUES (?, ?)`,
    [job, new Date()],
    { prepare: true },
  );
  return count;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const client = await initCassandraClient();
  try {
    const count = process.argv.includes('--once')
      ? await backfillMediaGalleryOnce(client)
      : await backfillMediaGallery(client);
    console.info(
      count === null
        ? 'Media gallery backfill already completed; skipping.'
        : `Indexed ${count} existing messages with attachments.`,
    );
  } finally {
    await client.shutdown();
  }
}
