import { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { attachmentsFromColumn, type MessageAttachment } from './attachments.js';
import { bucketFor } from './bucket.js';

const keyspace = config.cassandra.keyspace;

/** Pestañas de la galería (docs/contracts/media-gallery.contract.md). */
export const MEDIA_KINDS = ['image', 'video', 'file'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const isMediaKind = (value: unknown): value is MediaKind =>
  typeof value === 'string' && (MEDIA_KINDS as readonly string[]).includes(value);

/**
 * Pestaña de un adjunto según su tipo real. Los GIFs de GIPHY no van a la galería
 * (no son archivos del servidor y la llenarían de ruido): null.
 */
export const mediaKindFor = (attachment: MessageAttachment): MediaKind | null => {
  if (attachment.kind === 'gif') return null;
  if (attachment.contentType.startsWith('image/')) return 'image';
  if (attachment.contentType.startsWith('video/')) return 'video';
  return 'file';
};

/** Pestañas en las que aparece un mensaje, sin repetir. */
export const mediaKindsOf = (attachments: readonly MessageAttachment[]): MediaKind[] => [
  ...new Set(attachments.map(mediaKindFor).filter((kind): kind is MediaKind => kind !== null)),
];

const bucketOfMessage = (messageId: string): number =>
  bucketFor(types.TimeUuid.fromString(messageId).getDate());

export interface MediaDocument {
  channelId: string;
  messageId: string;
  attachments: readonly MessageAttachment[];
  deleted?: boolean;
}

/**
 * Indexa un mensaje en la galería: una fila por pestaña en la que aparece. Solo
 * ubica el mensaje; los adjuntos se leen siempre de messages_by_channel. Son
 * upserts: el reintento de un envío y el backfill pueden repetirlo sin problema.
 */
export async function indexMessageMedia(document: MediaDocument): Promise<void> {
  if (document.deleted) return;
  const kinds = mediaKindsOf(document.attachments);
  if (kinds.length === 0) return;
  const client = getCassandraClient();
  const bucket = bucketOfMessage(document.messageId);
  for (const kind of kinds) {
    await client.execute(
      `INSERT INTO ${keyspace}.media_by_channel (channel_id, kind, bucket, message_id) VALUES (?, ?, ?, ?)`,
      [document.channelId, kind, bucket, document.messageId],
      { prepare: true },
    );
    await client.execute(
      `INSERT INTO ${keyspace}.media_buckets_by_channel (channel_id, kind, bucket) VALUES (?, ?, ?)`,
      [document.channelId, kind, bucket],
      { prepare: true },
    );
  }
}

/**
 * Saca un mensaje eliminado de la galería. La lectura ya descarta los eliminados;
 * esto evita que se acumulen filas que hay que leer y descartar. El bucket queda
 * (a lo sumo es una partición vacía).
 */
export async function unindexMessageMedia(document: Omit<MediaDocument, 'deleted'>): Promise<void> {
  const kinds = mediaKindsOf(document.attachments);
  if (kinds.length === 0) return;
  const client = getCassandraClient();
  const bucket = bucketOfMessage(document.messageId);
  for (const kind of kinds) {
    await client.execute(
      `DELETE FROM ${keyspace}.media_by_channel WHERE channel_id = ? AND kind = ? AND bucket = ? AND message_id = ?`,
      [document.channelId, kind, bucket, document.messageId],
      { prepare: true },
    );
  }
}

/** Borra la galería de un canal eliminado (channel.deleted, ver purge.ts). */
export async function purgeChannelMedia(channelId: string): Promise<void> {
  const client = getCassandraClient();
  for (const kind of MEDIA_KINDS) {
    for (const bucket of await mediaBuckets(channelId, kind)) {
      await client.execute(
        `DELETE FROM ${keyspace}.media_by_channel WHERE channel_id = ? AND kind = ? AND bucket = ?`,
        [channelId, kind, bucket],
        { prepare: true },
      );
    }
    await client.execute(
      `DELETE FROM ${keyspace}.media_buckets_by_channel WHERE channel_id = ? AND kind = ?`,
      [channelId, kind],
      { prepare: true },
    );
  }
}

/** Meses (año*100+mes) en los que el canal tiene algo de esa pestaña, del más nuevo al más viejo. */
export async function mediaBuckets(channelId: string, kind: MediaKind): Promise<number[]> {
  const result = await getCassandraClient().execute(
    `SELECT bucket FROM ${keyspace}.media_buckets_by_channel WHERE channel_id = ? AND kind = ?`,
    [channelId, kind],
    { prepare: true },
  );
  return result.rows.map((row) => row.get('bucket') as number);
}

export interface MediaCandidate {
  channelId: string;
  bucket: number;
  messageId: string;
  /** Fecha del timeuuid (ISO): ordena entre canales. */
  createdAt: string;
}

/** Mensajes con algo de esa pestaña en un canal y mes, del más nuevo al más viejo. */
export async function mediaCandidates(
  channelId: string,
  kind: MediaKind,
  bucket: number,
  limit: number,
  beforeMessageId?: string,
): Promise<MediaCandidate[]> {
  const result = await getCassandraClient().execute(
    `SELECT message_id FROM ${keyspace}.media_by_channel
      WHERE channel_id = ? AND kind = ? AND bucket = ?
      ${beforeMessageId ? 'AND message_id < ?' : ''} LIMIT ?`,
    [channelId, kind, bucket, ...(beforeMessageId ? [beforeMessageId] : []), limit],
    { prepare: true },
  );
  return result.rows.map((row) => {
    const messageId = String(row.get('message_id'));
    return {
      channelId,
      bucket,
      messageId,
      createdAt: types.TimeUuid.fromString(messageId).getDate().toISOString(),
    };
  });
}

export interface MediaMessage {
  authorId: string;
  attachments: MessageAttachment[];
}

/** El mensaje vivo de un candidato: null si ya no existe o está eliminado. */
export async function readMediaMessage(candidate: MediaCandidate): Promise<MediaMessage | null> {
  const row = (
    await getCassandraClient().execute(
      `SELECT author_id, attachments, deleted FROM ${keyspace}.messages_by_channel
        WHERE channel_id = ? AND bucket = ? AND message_id = ?`,
      [candidate.channelId, candidate.bucket, candidate.messageId],
      { prepare: true },
    )
  ).first();
  if (!row || row.get('deleted')) return null;
  return {
    authorId: String(row.get('author_id')),
    attachments: attachmentsFromColumn(row.get('attachments')),
  };
}
