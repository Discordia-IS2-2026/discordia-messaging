import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { config } from '../config/index.js';
import type { MessageAttachment } from './attachments.js';
import {
  mediaBuckets,
  mediaCandidates,
  mediaKindFor,
  readMediaMessage,
  type MediaCandidate,
  type MediaKind,
} from './media-gallery-index.js';
import { accessibleSearchChannels, SearchError } from './search.js';

/** Error de la galería: la capa HTTP lo responde con su status y código. */
export class MediaGalleryError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface MediaGalleryInput {
  serverId: string;
  kind: MediaKind;
  /** Máximo de adjuntos por página (10–100): un mensaje (hasta 10) nunca se corta. */
  limit: number;
  cursor?: string;
}

export interface MediaGalleryItem {
  messageId: string;
  channelId: string;
  authorId: string;
  createdAt: string;
  attachment: MessageAttachment;
}

export interface MediaGalleryPage {
  items: MediaGalleryItem[];
  nextCursor: string | null;
}

/** Candidatos que se piden por partición y vuelta. */
const PAGE = 50;
/** Tope de mensajes leídos por request, aunque haya muchos eliminados. */
const MAX_SCANNED = 500;

interface Cursor {
  filter: string;
  bucket: number;
  messageId: string;
}

const signature = (value: string) => createHmac('sha256', config.jwtSecret).update(value).digest();

const encodeCursor = (cursor: Cursor): string => {
  const value = Buffer.from(JSON.stringify(cursor)).toString('base64url');
  return `${value}.${signature(value).toString('base64url')}`;
};

const decodeCursor = (value: string, filter: string): Cursor => {
  try {
    const [body, mac, extra] = value.split('.');
    if (!body || !mac || extra || value.length > 1024) throw new Error();
    const expected = signature(body);
    const actual = Buffer.from(mac, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
    const cursor = JSON.parse(Buffer.from(body, 'base64url').toString()) as Cursor;
    if (
      cursor.filter !== filter ||
      !Number.isInteger(cursor.bucket) ||
      typeof cursor.messageId !== 'string'
    )
      throw new Error();
    return cursor;
  } catch {
    throw new MediaGalleryError(400, 'invalid_cursor', 'cursor is invalid for this gallery');
  }
};

/** Más nuevo primero; entre canales, el timeuuid desempata por id. */
const newestFirst = (left: MediaCandidate, right: MediaCandidate): number =>
  right.createdAt > left.createdAt
    ? 1
    : right.createdAt < left.createdAt
      ? -1
      : right.messageId > left.messageId
        ? 1
        : right.messageId < left.messageId
          ? -1
          : 0;

/** Canales del servidor que el usuario puede ver, con los errores de la galería. */
const accessibleChannels = async (serverId: string, userId: string): Promise<string[]> => {
  try {
    return await accessibleSearchChannels(serverId, userId);
  } catch (error) {
    if (error instanceof SearchError && error.status !== 503) {
      throw new MediaGalleryError(error.status, error.code, error.message);
    }
    throw new MediaGalleryError(
      503,
      'media_gallery_unavailable',
      'cannot verify channel access right now',
    );
  }
};

/**
 * Adjuntos de una pestaña en los canales del servidor que el usuario puede ver,
 * del más nuevo al más viejo. El índice (media_by_channel) solo ubica mensajes:
 * los adjuntos salen de la fila viva, así un eliminado no aparece.
 */
export async function listServerMedia(
  input: MediaGalleryInput,
  userId: string,
): Promise<MediaGalleryPage> {
  const filter = createHash('sha256')
    .update(JSON.stringify([userId, input.serverId, input.kind]))
    .digest('hex');
  const cursor = input.cursor ? decodeCursor(input.cursor, filter) : undefined;
  const channels = await accessibleChannels(input.serverId, userId);
  const perChannelBuckets = await Promise.all(
    channels.map((channelId) => mediaBuckets(channelId, input.kind)),
  );
  const buckets = [...new Set(perChannelBuckets.flat())]
    .filter((bucket) => !cursor || bucket <= cursor.bucket)
    .sort((a, b) => b - a);

  const items: MediaGalleryItem[] = [];
  let scanned = 0;
  /** Último mensaje consumido: la próxima página arranca después de él. */
  let last: MediaCandidate | undefined;
  let hasMore = false;

  gallery: for (const bucket of buckets) {
    const partitions = channels.filter((_, index) => perChannelBuckets[index]!.includes(bucket));
    let before = cursor?.bucket === bucket ? cursor.messageId : undefined;
    for (;;) {
      const pages = await Promise.all(
        partitions.map((channelId) => mediaCandidates(channelId, input.kind, bucket, PAGE, before)),
      );
      // Cada partición trae sus PAGE más nuevos: los PAGE más nuevos del merge son seguros.
      const merged = pages.flat().sort(newestFirst);
      const candidates = merged.slice(0, PAGE);
      const messages = await Promise.all(candidates.map(readMediaMessage));
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index]!;
        const message = messages[index];
        const found = (message?.attachments ?? []).filter(
          (attachment) => mediaKindFor(attachment) === input.kind,
        );
        // Un mensaje entra entero o pasa a la página siguiente.
        if (items.length > 0 && items.length + found.length > input.limit) {
          hasMore = true;
          break gallery;
        }
        last = candidate;
        scanned += 1;
        for (const attachment of found) {
          items.push({
            messageId: candidate.messageId,
            channelId: candidate.channelId,
            authorId: message!.authorId,
            createdAt: candidate.createdAt,
            attachment,
          });
        }
        if (items.length >= input.limit || scanned >= MAX_SCANNED) {
          hasMore =
            index < candidates.length - 1 ||
            merged.length > candidates.length ||
            pages.some((page) => page.length === PAGE) ||
            buckets.indexOf(bucket) < buckets.length - 1;
          break gallery;
        }
      }
      if (candidates.length < PAGE) break;
      before = last?.messageId;
    }
  }

  // Revalida acceso y canales borrados por si cambiaron durante la lectura.
  const current = new Set(await accessibleChannels(input.serverId, userId));
  return {
    items: items.filter((item) => current.has(item.channelId)),
    nextCursor:
      hasMore && last
        ? encodeCursor({ filter, bucket: last.bucket, messageId: last.messageId })
        : null,
  };
}
