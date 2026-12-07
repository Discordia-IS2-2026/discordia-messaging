import type { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { loggerFor } from '../logging/logger.js';
import { attachmentsFromColumn, type MessageAttachment } from './attachments.js';
import { componentsFromColumn, type MessageComponent } from './components.js';
import { embedsFromColumn, type MessageEmbed } from './embeds.js';
import { forwardedFromColumn, type ForwardedInfo } from './forward.js';
import { currentBucket, nextBucket, previousBucket } from './bucket.js';
import {
  bucketForMessageId,
  createdAtForMessageId,
  systemFromColumns,
  toUuidStringArray,
  type Message,
  type SystemMessageInfo,
} from './messages.js';
import { getPinnedMessageIds } from './pins.js';
import { getPolls, type Poll } from './polls.js';
import { getReplyReferences, type ReplyReference } from './replies.js';

const logger = loggerFor('history');
const KEYSPACE = config.cassandra.keyspace;

const MAX_BUCKETS_TRAVERSED = 2;
const MAX_PAGE_SIZE = 100;

export type HistoryDirection = 'before' | 'after';

export interface DecodedCursor {
  bucket: number;
  messageId: string;
}

export class InvalidCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCursorError';
  }
}

// Formato de un timeuuid v1 (versión 1, variante IETF) tal como lo genera TimeUuid.
const TIMEUUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const decodeMessageCursor = (raw: string): DecodedCursor => {
  // Acepta dos formas: el cursor opaco "bucket:messageId" emitido por
  // versiones previas, y el message_id pelado (el contrato define el cursor
  // de resume como el último message_id recibido). El bucket se puede derivar
  // del timestamp embebido del timeuuid porque sendMessage inserta con el
  // mismo Date para messageId y bucket.
  const sep = raw.indexOf(':');
  if (sep > 0 && sep < raw.length - 1) {
    const bucket = Number.parseInt(raw.slice(0, sep), 10);
    const messageId = raw.slice(sep + 1);
    if (
      !Number.isInteger(bucket) ||
      bucket < 202001 ||
      bucket > 212012 ||
      !TIMEUUID_RE.test(messageId)
    ) {
      throw new InvalidCursorError(`invalid cursor: "${raw}"`);
    }
    return { bucket, messageId };
  }
  if (!TIMEUUID_RE.test(raw)) {
    throw new InvalidCursorError(`invalid cursor: "${raw}"`);
  }
  return { bucket: bucketForMessageId(raw), messageId: raw };
};

interface RawMessage {
  messageId: types.Uuid;
  authorId: types.Uuid;
  content: string;
  mentions: string[];
  mentionedRoles: string[];
  mentionsEveryone: boolean;
  replyToMessageId: string | null;
  hasPoll: boolean;
  system: SystemMessageInfo | undefined;
  attachments: MessageAttachment[];
  forwarded: ForwardedInfo | undefined;
  embeds: MessageEmbed[];
  components: MessageComponent[];
  edited: boolean;
  deleted: boolean;
  deletedBy: string | null;
}

const SELECT_MESSAGES_BASE = `
  SELECT message_id, author_id, content, mentions, mentioned_roles, mentions_everyone,
    reply_to_message_id, has_poll, system_type, system_ref, attachments, forwarded, embeds, components, edited,
    deleted, deleted_by
  FROM ${KEYSPACE}.messages_by_channel
  WHERE channel_id = ? AND bucket = ?
`;

const selectMessagesCql = (bound: 'lt' | 'gt' | null): string =>
  bound === 'lt'
    ? `${SELECT_MESSAGES_BASE} AND message_id < ? LIMIT ?`
    : bound === 'gt'
      ? `${SELECT_MESSAGES_BASE} AND message_id > ? LIMIT ?`
      : `${SELECT_MESSAGES_BASE} LIMIT ?`;

const replyIdFromRow = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** Citas de los mensajes de la página que son respuestas (los borrados no muestran la suya). */
const replyReferencesFor = (rows: RawMessage[]): Promise<Map<string, ReplyReference>> =>
  getReplyReferences(
    rows
      .filter((row) => !row.deleted && row.replyToMessageId !== null)
      .map((row) => row.replyToMessageId!),
  );

/** Encuestas de los mensajes de la página que las tienen (las borradas no se muestran). */
const pollsFor = (rows: RawMessage[]): Promise<Map<string, Poll>> =>
  getPolls(rows.filter((row) => !row.deleted && row.hasPoll).map((row) => row.messageId.toString()));

const rawFromRow = (row: types.Row): RawMessage => ({
  messageId: row.get('message_id') as types.Uuid,
  authorId: row.get('author_id') as types.Uuid,
  content: row.get('content') as string,
  mentions: toUuidStringArray(row.get('mentions')),
  mentionedRoles: toUuidStringArray(row.get('mentioned_roles')),
  mentionsEveryone: row.get('mentions_everyone') === true,
  replyToMessageId: replyIdFromRow(row.get('reply_to_message_id')),
  hasPoll: row.get('has_poll') === true,
  system: systemFromColumns(row.get('system_type'), row.get('system_ref')),
  attachments: attachmentsFromColumn(row.get('attachments')),
  forwarded: forwardedFromColumn(row.get('forwarded')),
  embeds: embedsFromColumn(row.get('embeds')),
  components: componentsFromColumn(row.get('components')),
  edited: row.get('edited') as boolean,
  deleted: row.get('deleted') as boolean,
  deletedBy: row.get('deleted_by') ? String(row.get('deleted_by')) : null,
});

const fetchBucketPage = async (
  channelId: string,
  bucket: number,
  opts: { before?: string; after?: string; limit: number },
): Promise<{ rows: RawMessage[]; pageFull: boolean }> => {
  const client = getCassandraClient();
  const bound = opts.before ? 'lt' : opts.after ? 'gt' : null;
  const params: (string | number)[] = [channelId, bucket];
  if (opts.before) {
    params.push(opts.before);
  }
  if (opts.after) {
    params.push(opts.after);
  }
  params.push(opts.limit);

  const result = await client.execute(selectMessagesCql(bound), params, {
    prepare: true,
  });
  const rows: RawMessage[] = result.rows.map(rawFromRow);
  return { rows, pageFull: rows.length >= opts.limit };
};

const SELECT_REACTION_COUNTS_CQL = `
  SELECT message_id, COUNT(*) AS count
  FROM ${KEYSPACE}.reactions_by_message
  WHERE message_id IN ?
  GROUP BY message_id
`;

const reactionCountsByIds = async (messageIds: string[]): Promise<Map<string, number>> => {
  if (messageIds.length === 0) {
    return new Map();
  }
  const client = getCassandraClient();
  const result = await client.execute(SELECT_REACTION_COUNTS_CQL, [messageIds], { prepare: true });
  const counts = new Map<string, number>();
  for (const row of result.rows) {
    counts.set(
      (row.get('message_id') as types.Uuid).toString(),
      (row.get('count') as types.Long).toNumber(),
    );
  }
  return counts;
};

const toWireMessage = (
  raw: RawMessage,
  channelId: string,
  reactionsCount: number,
  replies: ReadonlyMap<string, ReplyReference>,
  polls: ReadonlyMap<string, Poll> = new Map(),
  pinned: ReadonlySet<string> = new Set(),
): Message => {
  const messageId = raw.messageId.toString();
  const createdAt = createdAtForMessageId(messageId);
  if (raw.deleted) {
    return {
      messageId,
      channelId,
      authorId: raw.authorId.toString(),
      edited: raw.edited,
      deleted: true,
      ...(raw.deletedBy && raw.deletedBy !== raw.authorId.toString() ? { byModerator: true } : {}),
      content: '',
      mentions: [],
      mentionedRoles: [],
      mentionsEveryone: false,
      replyTo: null,
      poll: null,
      attachments: [],
      // Un aviso borrado sigue marcado: la UI lo oculta en vez de mostrar "eliminado".
      ...(raw.system ? { system: raw.system } : {}),
      createdAt,
      reactionsCount: 0,
    };
  }
  return {
    messageId,
    channelId,
    authorId: raw.authorId.toString(),
    content: raw.content,
    mentions: raw.mentions,
    mentionedRoles: raw.mentionedRoles,
    mentionsEveryone: raw.mentionsEveryone,
    replyTo: raw.replyToMessageId ? (replies.get(raw.replyToMessageId) ?? null) : null,
    ...(raw.hasPoll ? { poll: polls.get(messageId) ?? null } : {}),
    attachments: raw.attachments,
    ...(raw.forwarded ? { forwarded: raw.forwarded } : {}),
    ...(raw.embeds.length > 0 ? { embeds: raw.embeds } : {}),
    ...(raw.components.length > 0 ? { components: raw.components } : {}),
    edited: raw.edited,
    deleted: false,
    pinned: pinned.has(messageId),
    ...(raw.system ? { system: raw.system } : {}),
    createdAt,
    reactionsCount,
  };
};

export interface GetMessagesInput {
  channelId: string;
  cursor?: string | null;
  direction?: HistoryDirection;
  limit?: number;
}

export interface HistoryPage {
  items: Message[];
  nextCursor: string | null;
  prevCursor: string | null;
}

export const getMessages = async ({
  channelId,
  cursor = null,
  direction = 'before',
  limit = 50,
}: GetMessagesInput): Promise<HistoryPage> => {
  const pageSize = Math.min(Math.max(limit, 1), MAX_PAGE_SIZE);
  const decoded = cursor ? decodeMessageCursor(cursor) : null;

  if (direction === 'after' && decoded === null) {
    throw new InvalidCursorError('direction=after requires a cursor (last received message id)');
  }

  const raw: RawMessage[] = [];
  let bucket = decoded?.bucket ?? currentBucket();
  let bound: { before?: string; after?: string } =
    decoded === null
      ? {}
      : direction === 'before'
        ? { before: decoded.messageId }
        : { after: decoded.messageId };
  let remaining = pageSize;
  let hasMore = false;

  for (let traversed = 0; traversed < MAX_BUCKETS_TRAVERSED && remaining > 0; traversed += 1) {
    // Una fila extra permite distinguir una página llena de una que además
    // tiene mensajes más viejos en el mismo bucket.
    const { rows, pageFull } = await fetchBucketPage(channelId, bucket, {
      ...bound,
      limit: direction === 'before' ? remaining + 1 : remaining,
    });
    if (direction === 'before' && rows.length > remaining) {
      raw.push(...rows.slice(0, remaining));
      hasMore = true;
      break;
    }
    raw.push(...rows);
    remaining -= rows.length;
    if (pageFull) {
      break;
    }
    bucket = direction === 'before' ? previousBucket(bucket) : nextBucket(bucket);
    bound = {};
  }

  if (raw.length === 0) {
    logger.info({ channelId, direction }, 'history: no messages found');
    return { items: [], nextCursor: null, prevCursor: null };
  }

  const [counts, replies, polls, pinned] = await Promise.all([
    reactionCountsByIds(raw.map((r) => r.messageId.toString())),
    replyReferencesFor(raw),
    pollsFor(raw),
    getPinnedMessageIds(channelId),
  ]);

  // El clustering es DESC; se revierte para entregar la página cronológica ascendente (CA3).
  raw.reverse();
  const items = raw.map((r) =>
    toWireMessage(r, channelId, counts.get(r.messageId.toString()) ?? 0, replies, polls, pinned),
  );

  if (direction === 'after') {
    return { items, nextCursor: null, prevCursor: null };
  }

  const first = items[0];
  if (!first) {
    return { items: [], nextCursor: null, prevCursor: null };
  }
  if (!hasMore) {
    // La próxima carga arranca en el bucket del mensaje más viejo (ya agotado)
    // y solo llega a mirar el bucket anterior. Si ahí no hay nada, no hay más.
    const olderBucket = previousBucket(bucketForMessageId(first.messageId));
    if (olderBucket >= 202001) {
      const probe = await fetchBucketPage(channelId, olderBucket, { limit: 1 });
      hasMore = probe.rows.length > 0;
    }
  }
  return { items, nextCursor: hasMore ? first.messageId : null, prevCursor: null };
};

/** A bounded window containing the requested message, without scanning from the latest page. */
export const getMessagesAround = async (
  channelId: string,
  messageId: string,
): Promise<HistoryPage | null> => {
  const { bucket } = decodeMessageCursor(messageId);
  const client = getCassandraClient();
  const [target, before, after] = await Promise.all([
    client.execute(`${SELECT_MESSAGES_BASE} AND message_id = ?`, [channelId, bucket, messageId], { prepare: true }),
    getMessages({ channelId, cursor: messageId, direction: 'before', limit: 25 }),
    getMessages({ channelId, cursor: messageId, direction: 'after', limit: 25 }),
  ]);
  const row = target.rows[0];
  if (!row) return null;
  const raw = rawFromRow(row);
  const [counts, replies, polls, pinned] = await Promise.all([
    reactionCountsByIds([messageId]),
    replyReferencesFor([raw]),
    pollsFor([raw]),
    getPinnedMessageIds(channelId),
  ]);
  return {
    items: [
      ...before.items,
      toWireMessage(raw, channelId, counts.get(messageId) ?? 0, replies, polls, pinned),
      ...after.items,
    ],
    nextCursor: before.nextCursor,
    prevCursor: null,
  };
};

/**
 * Mensajes del canal por id, en el orden pedido. Los que no existen (o son de
 * otro canal) no vuelven; los borrados vuelven con deleted=true y sin contenido.
 * Lo usa la lista de mensajes fijados (src/data/pins.ts).
 */
export const getChannelMessagesByIds = async (
  channelId: string,
  messageIds: readonly string[],
): Promise<Message[]> => {
  if (messageIds.length === 0) return [];
  const client = getCassandraClient();
  const results = await Promise.all(
    messageIds.map((messageId) =>
      client.execute(
        `${SELECT_MESSAGES_BASE} AND message_id = ?`,
        [channelId, bucketForMessageId(messageId), messageId],
        { prepare: true },
      ),
    ),
  );
  const raw = results
    .map((result) => result.rows[0])
    .filter((row): row is types.Row => row !== undefined)
    .map(rawFromRow);
  const [counts, replies, polls] = await Promise.all([
    reactionCountsByIds(raw.map((r) => r.messageId.toString())),
    replyReferencesFor(raw),
    pollsFor(raw),
  ]);
  const pinned = new Set(messageIds.map((id) => id.toLowerCase()));
  return raw.map((r) =>
    toWireMessage(r, channelId, counts.get(r.messageId.toString()) ?? 0, replies, polls, pinned),
  );
};
