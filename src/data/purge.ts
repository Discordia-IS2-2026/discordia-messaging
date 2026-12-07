import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { loggerFor } from '../logging/logger.js';
import { deleteMediaObjects } from '../infra/media.js';
import { attachmentsFromColumn, objectKeyForAttachment } from './attachments.js';
import { bucketFor, currentBucket } from './bucket.js';
import { purgeChannelMedia } from './media-gallery-index.js';
import { purgeChannelPins, purgeMessagePin } from './pins.js';
import { purgePoll } from './polls.js';

const logger = loggerFor('purge');
const KEYSPACE = config.cassandra.keyspace;
const PAGE_SIZE = 500;
// Margen por si el reloj de servers (createdAt del canal) y el de messaging
// (timeuuid del mensaje) no coinciden justo en un cambio de mes.
const CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

const SELECT_PARTITION_IDS_CQL = `
  SELECT message_id, attachments FROM ${KEYSPACE}.messages_by_channel WHERE channel_id = ? AND bucket = ?
`;
const DELETE_REACTIONS_CQL = `
  DELETE FROM ${KEYSPACE}.reactions_by_message WHERE message_id = ?
`;
const DELETE_MESSAGE_INDEX_CQL = `
  DELETE FROM ${KEYSPACE}.messages_by_id WHERE message_id = ?
`;
const DELETE_MESSAGE_CQL = `
  DELETE FROM ${KEYSPACE}.messages_by_channel WHERE channel_id = ? AND bucket = ? AND message_id = ?
`;
const DELETE_PARTITION_CQL = `
  DELETE FROM ${KEYSPACE}.messages_by_channel WHERE channel_id = ? AND bucket = ?
`;

/** Buckets mensuales (año*100+mes) de from a to, ambos incluidos. */
export const bucketsBetween = (from: number, to: number): number[] => {
  const buckets: number[] = [];
  for (let bucket = from; bucket <= to; ) {
    buckets.push(bucket);
    bucket = bucket % 100 === 12 ? (Math.floor(bucket / 100) + 1) * 100 + 1 : bucket + 1;
  }
  return buckets;
};

/** Primer bucket a purgar: el mes de creación del canal (con margen) o el piso configurado. */
export const firstBucketToPurge = (channelCreatedAt: Date | undefined): number =>
  channelCreatedAt
    ? bucketFor(new Date(channelCreatedAt.getTime() - CLOCK_SKEW_MS))
    : config.purgeFloorBucket;

/** Borra un mensaje y todo lo que cuelga de él: reacciones, encuesta, fijado, índice por id y la fila. */
export const purgeMessage = async (
  channelId: string,
  bucket: number,
  messageId: string,
): Promise<void> => {
  const client = getCassandraClient();
  await client.execute(DELETE_REACTIONS_CQL, [messageId], { prepare: true });
  await purgePoll(messageId);
  await purgeMessagePin(channelId, messageId);
  await client.execute(DELETE_MESSAGE_INDEX_CQL, [messageId], { prepare: true });
  await client.execute(DELETE_MESSAGE_CQL, [channelId, bucket, messageId], { prepare: true });
};

export interface PurgeChannelResult {
  buckets: number;
  messages: number;
}

/**
 * Borrado físico de todos los mensajes de un canal (channel.deleted).
 *
 * messages_by_channel está particionada por (channel_id, bucket) y Cassandra no
 * tiene "DELETE ... WHERE channel_id = ?" sin el bucket, así que se recorren los
 * buckets mensuales. Por cada partición: primero las reacciones y el índice de
 * cada mensaje (están en otras tablas, por message_id), los archivos de sus
 * adjuntos en discordia-media, y al final la partición
 * entera. En ese orden es idempotente y reanudable: si se corta a la mitad, el
 * reintento vuelve a leer la partición, que sigue ahí, y termina el trabajo.
 *
 * Quien llama tiene que haber marcado antes el canal en deleted_channels: así
 * ningún request nuevo escribe mientras se purga (ver discardIfChannelDeleted).
 */
export const purgeChannel = async (
  channelId: string,
  channelCreatedAt?: Date,
): Promise<PurgeChannelResult> => {
  const client = getCassandraClient();
  const buckets = bucketsBetween(firstBucketToPurge(channelCreatedAt), currentBucket());
  let messages = 0;

  for (const bucket of buckets) {
    let pageState: string | undefined;
    do {
      const page = await client.execute(SELECT_PARTITION_IDS_CQL, [channelId, bucket], {
        prepare: true,
        fetchSize: PAGE_SIZE,
        pageState,
      });
      const objectKeys: string[] = [];
      for (const row of page.rows) {
        const messageId = String(row.get('message_id'));
        for (const attachment of attachmentsFromColumn(row.get('attachments'))) {
          const key = objectKeyForAttachment(attachment);
          if (key) objectKeys.push(key);
        }
        await client.execute(DELETE_REACTIONS_CQL, [messageId], { prepare: true });
        await purgePoll(messageId);
        await client.execute(DELETE_MESSAGE_INDEX_CQL, [messageId], { prepare: true });
        messages++;
      }
      // Los archivos de los adjuntos, antes de perder la fila (best effort).
      await deleteMediaObjects(objectKeys);
      pageState = page.pageState ?? undefined;
    } while (pageState);
    await client.execute(DELETE_PARTITION_CQL, [channelId, bucket], { prepare: true });
  }
  // Los fijados son una sola partición por canal: se borran al final, con los mensajes ya purgados.
  await purgeChannelPins(channelId);
  // La galería del canal (las filas solo apuntan a mensajes que ya no existen).
  await purgeChannelMedia(channelId);

  logger.info({ channelId, buckets: buckets.length, messages }, 'channel messages purged');
  return { buckets: buckets.length, messages };
};
