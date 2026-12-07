import { createHash } from 'node:crypto';
import { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { deleteMediaObjects } from '../infra/media.js';
import {
  attachmentsColumn, attachmentsFromColumn, objectKeyForAttachment, type MessageAttachment,
} from './attachments.js';
import { bucketFor } from './bucket.js';
import { embedsColumn, embedsField, type MessageEmbed } from './embeds.js';
import { decodeMessageCursor, InvalidCursorError, type HistoryDirection } from './history.js';
import { forwardedField, systemFromColumns, type Message, type SystemMessageInfo } from './messages.js';
import { forwardedColumn, forwardedFromColumn, type ForwardedInfo } from './forward.js';
import type { ReactionGroup } from './reactions.js';
import { isDirectBlocked } from './direct-blocks.js';
import {
  getDirectPinnedIds, insertDirectPin, listDirectPins, MAX_PINS_PER_CONVERSATION,
} from './direct-pins.js';
import type { PinRow } from './pins.js';
import { enqueueDirectEvent, removeDirectEvent } from './direct-outbox.js';
import type { PendingDirectEvent } from './direct-outbox.js';

const keyspace = config.cassandra.keyspace;
const options = { prepare: true };
const serialOptions = {
  ...options,
  consistency: types.consistencies.localQuorum,
  serialConsistency: types.consistencies.localSerial,
};
const durableOptions = { ...options, consistency: types.consistencies.localQuorum };

export class DirectError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

export interface DirectConversation {
  conversationId: string;
  participantIds: [string, string];
  createdAt: string;
}

// Channel mentions are validated against server membership; DMs have no server.
export type DirectMessage = Omit<Message, 'channelId' | 'mentions'> & { conversationId: string };

/** UUID v5: the same unordered pair always resolves to the same conversation. */
export const directConversationId = (first: string, second: string): string => {
  const namespace = Buffer.from('052cdf14750342be94d725bfef5a3f10', 'hex');
  const pair = [first.toLowerCase(), second.toLowerCase()].sort().join(':');
  const bytes = createHash('sha1').update(namespace).update(pair).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return new types.Uuid(bytes).toString();
};

const conversationFromRow = (row: types.Row): DirectConversation => ({
  conversationId: (row.get('conversation_id') as types.Uuid).toString(),
  participantIds: [
    (row.get('first_user_id') as types.Uuid).toString(),
    (row.get('second_user_id') as types.Uuid).toString(),
  ],
  createdAt: (row.get('created_at') as Date).toISOString(),
});

export const getDirectConversation = async (
  conversationId: string, userId: string,
): Promise<DirectConversation> => {
  const row = (await getCassandraClient().execute(
    `SELECT * FROM ${keyspace}.direct_conversations WHERE conversation_id = ?`,
    [conversationId], options,
  )).first();
  if (!row) throw new DirectError(404, 'not_found', 'conversation not found');
  const conversation = conversationFromRow(row);
  if (!conversation.participantIds.includes(userId.toLowerCase())) {
    throw new DirectError(403, 'forbidden', 'only participants may access this conversation');
  }
  return conversation;
};

export const listDirectConversations = async (userId: string, limit: number, cursor?: string) => {
  const result = await getCassandraClient().execute(
    `SELECT * FROM ${keyspace}.direct_conversations_by_user WHERE user_id = ?` +
      (cursor ? ' AND conversation_id > ?' : '') + ' LIMIT ?',
    cursor ? [userId, cursor, limit + 1] : [userId, limit + 1], options,
  );
  const items = result.rows.slice(0, limit).map(conversationFromRow);
  return {
    items,
    nextCursor: result.rows.length > limit ? items.at(-1)!.conversationId : null,
  };
};

const ensureConversation = async (authorId: string, recipientId: string, createdAt: Date) => {
  const conversationId = directConversationId(authorId, recipientId);
  const [first, second] = [authorId, recipientId].sort();
  const client = getCassandraClient();
  await client.execute(
    `INSERT INTO ${keyspace}.direct_conversations
      (conversation_id, first_user_id, second_user_id, created_at) VALUES (?, ?, ?, ?) IF NOT EXISTS`,
    [conversationId, first, second, createdAt], serialOptions,
  );
  // A delayed retry can persist an older first message after a newer send.
  await client.execute(
    `UPDATE ${keyspace}.direct_conversations SET created_at = ?
      WHERE conversation_id = ? IF created_at > ?`,
    [createdAt, conversationId, createdAt], serialOptions,
  );
  const conversation = await getDirectConversation(conversationId, authorId);
  // Repair both inbox projections on retries; no new participant can be added.
  await Promise.all(conversation.participantIds.map((userId) => client.execute(
    `INSERT INTO ${keyspace}.direct_conversations_by_user
      (user_id, conversation_id, first_user_id, second_user_id, created_at) VALUES (?, ?, ?, ?, ?)`,
    [userId, conversationId, ...conversation.participantIds, new Date(conversation.createdAt)], durableOptions,
  )));
  return conversation;
};

const toMessage = (
  row: types.Row, conversationId: string, reactionsCount = 0, pinned?: ReadonlySet<string>,
): DirectMessage => {
  const messageId = (row.get('message_id') as types.TimeUuid).toString();
  const deleted = row.get('deleted') as boolean;
  const system = systemFromColumns(row.get('system_type'), row.get('system_ref'));
  return {
    conversationId, messageId,
    authorId: (row.get('author_id') as types.Uuid).toString(),
    content: deleted ? '' : row.get('content') as string,
    attachments: deleted ? [] : attachmentsFromColumn(row.get('attachments')),
    ...(deleted ? {} : forwardedField(row.get('forwarded'))),
    ...(deleted ? {} : embedsField(row.get('embeds'))),
    edited: row.get('edited') as boolean, deleted,
    // Solo el historial y los fijados lo saben: el resto de las lecturas no lo trae.
    ...(pinned && !deleted ? { pinned: pinned.has(messageId) } : {}),
    // Un aviso borrado sigue marcado: la UI lo oculta en vez de mostrar "eliminado".
    ...(system ? { system } : {}),
    createdAt: types.TimeUuid.fromString(messageId).getDate().toISOString(),
    reactionsCount: deleted ? 0 : reactionsCount,
  };
};

export const directMessageRow = async (conversationId: string, messageId: string): Promise<types.Row> => {
  const bucket = bucketFor(types.TimeUuid.fromString(messageId).getDate());
  const row = (await getCassandraClient().execute(
    `SELECT * FROM ${keyspace}.direct_messages WHERE conversation_id = ? AND bucket = ? AND message_id = ?`,
    [conversationId, bucket, messageId], options,
  )).first();
  if (!row) throw new DirectError(404, 'not_found', 'message not found in this conversation');
  return row;
};

export const getDirectReactions = async (conversationId: string, messageId: string) => {
  const row = await directMessageRow(conversationId, messageId);
  if (row.get('deleted')) return { conversationId, reactions: [] as ReactionGroup[] };
  const result = await getCassandraClient().execute(
    `SELECT emoji, user_id FROM ${keyspace}.direct_reactions WHERE message_id = ?`, [messageId], options,
  );
  const groups = new Map<string, string[]>();
  for (const reaction of result.rows) {
    const emoji = reaction.get('emoji') as string;
    const users = groups.get(emoji) ?? [];
    users.push((reaction.get('user_id') as types.Uuid).toString());
    groups.set(emoji, users);
  }
  return {
    conversationId,
    reactions: [...groups].map(([emoji, userIds]) => ({ emoji, userIds, count: userIds.length })),
  };
};

export const getDirectMessage = async (
  conversationId: string, messageId: string, pinned?: ReadonlySet<string>,
) => {
  const row = await directMessageRow(conversationId, messageId);
  const { reactions } = await getDirectReactions(conversationId, messageId);
  return toMessage(row, conversationId, reactions.reduce((total, group) => total + group.count, 0), pinned);
};

/**
 * Aviso del sistema en el chat privado ("X fijó un mensaje"), con `authorId` =
 * quien hizo la acción. No pasa por las claves de envío ni por la outbox de
 * dm.created: no notifica. Su autor lo puede borrar como cualquier mensaje.
 */
export const createDirectSystemMessage = async (
  conversationId: string, authorId: string, system: SystemMessageInfo,
): Promise<DirectMessage> => {
  const now = new Date();
  const messageId = types.TimeUuid.fromDate(now);
  await getCassandraClient().execute(
    `INSERT INTO ${keyspace}.direct_messages
      (conversation_id, bucket, message_id, author_id, content, system_type, system_ref, edited, deleted)
      VALUES (?, ?, ?, ?, '', ?, ?, false, false)`,
    [conversationId, bucketFor(now), messageId, authorId, system.type, system.pinnedMessageId],
    durableOptions,
  );
  return {
    conversationId, messageId: messageId.toString(), authorId, content: '', attachments: [],
    edited: false, deleted: false, system, createdAt: now.toISOString(), reactionsCount: 0,
  };
};

/** Columna de adjuntos como se guarda, o null: para comparar reintentos. */
const storedAttachments = (attachments: readonly MessageAttachment[]): string | null => {
  const column = attachmentsColumn(attachments);
  return typeof column === 'string' ? column : null;
};

export const sendDirectMessage = async (input: {
  authorId: string; recipientId: string; content: string; clientMsgId: string;
  /** Ya validados contra media (src/data/attachments.ts). */
  attachments?: MessageAttachment[];
  /** Marca del reenvío (src/data/forward.ts): content y attachments son la copia. */
  forwarded?: ForwardedInfo | null;
}) => {
  const { authorId, recipientId, content, clientMsgId, attachments = [], forwarded = null } = input;
  // A block in either direction prevents new sends, before any writes.
  // Each participant can remove only the block they own.
  const blocks = await Promise.all([
    isDirectBlocked(recipientId, authorId),
    isDirectBlocked(authorId, recipientId),
  ]);
  if (blocks.some(Boolean)) {
    throw new DirectError(403, 'direct_message_blocked', 'cannot send direct messages to this user');
  }
  const conversationId = directConversationId(authorId, recipientId);
  const client = getCassandraClient();
  const newId = types.TimeUuid.now();
  const claim = await client.execute(
    `INSERT INTO ${keyspace}.direct_send_keys
      (author_id, conversation_id, client_msg_id, message_id, content, attachments, forwarded, persisted)
      VALUES (?, ?, ?, ?, ?, ?, ?, false) IF NOT EXISTS`,
    [
      authorId, conversationId, clientMsgId, newId, content, attachmentsColumn(attachments),
      forwardedColumn(forwarded),
    ],
    serialOptions,
  );
  const existing = claim.first();
  const messageId = claim.wasApplied() ? newId.toString()
    : (existing!.get('message_id') as types.TimeUuid).toString();
  // Un reintento de un reenvío trae copias nuevas de los adjuntos (otras URLs):
  // ahí alcanza con que coincidan el texto y que sea un reenvío, y valen los guardados.
  const storedForward = claim.wasApplied() ? null : forwardedFromColumn(existing!.get('forwarded')) ?? null;
  if (!claim.wasApplied() && (existing!.get('content') !== content ||
      (storedForward !== null) !== (forwarded !== null) ||
      (!forwarded && (existing!.get('attachments') ?? null) !== storedAttachments(attachments)))) {
    throw new DirectError(409, 'idempotency_conflict', 'clientMsgId was already used with different content');
  }
  const sendAttachments = storedForward ? attachmentsFromColumn(existing!.get('attachments')) : attachments;
  const sendForwarded = storedForward ?? forwarded;
  const wasReplayed = !claim.wasApplied() && existing!.get('persisted') === true;
  // Once an intent exists, the relay can finish this accepted send even if the
  // process dies during a message/inbox write. Never acknowledge an unqueued MD.
  if (claim.wasApplied() || existing!.get('event_published') !== true) {
    await enqueueDirectEvent({ conversationId, messageId, authorId, recipientId, clientMsgId });
  }
  return persistDirectSend(
    { conversationId, messageId, authorId, recipientId, clientMsgId },
    content, sendAttachments, sendForwarded, wasReplayed,
  );
};

const persistDirectSend = async (
  intent: PendingDirectEvent, content: string, attachments: readonly MessageAttachment[],
  forwarded: ForwardedInfo | null, wasReplayed: boolean,
) => {
  const { conversationId, messageId, authorId, recipientId, clientMsgId } = intent;
  const client = getCassandraClient();
  const createdAt = types.TimeUuid.fromString(messageId).getDate();
  let wasCreated = false;
  if (!wasReplayed) {
    // IF NOT EXISTS makes a concurrent replay or a partial-failure retry safe:
    // it cannot overwrite a message that was already edited or deleted.
    const inserted = await client.execute(
      `INSERT INTO ${keyspace}.direct_messages
        (conversation_id, bucket, message_id, author_id, content, attachments, forwarded, edited, deleted)
        VALUES (?, ?, ?, ?, ?, ?, ?, false, false) IF NOT EXISTS`,
      [
        conversationId, bucketFor(createdAt), messageId, authorId, content, attachmentsColumn(attachments),
        forwardedColumn(forwarded),
      ],
      serialOptions,
    );
    wasCreated = inserted.wasApplied();
  }
  const conversation = await ensureConversation(authorId, recipientId, createdAt);
  await client.execute(
    `UPDATE ${keyspace}.direct_send_keys SET persisted = true
      WHERE author_id = ? AND conversation_id = ? AND client_msg_id = ?`,
    [authorId, conversationId, clientMsgId], durableOptions,
  );
  const message = { ...await getDirectMessage(conversationId, messageId), clientMsgId };
  return { conversation, message, wasReplayed, wasCreated };
};

/** Resume an accepted send; subsequent blocks must not erase an earlier MD. */
export async function recoverDirectSend(intent: PendingDirectEvent): Promise<DirectMessage | null> {
  const row = (await getCassandraClient().execute(
    `SELECT message_id, content, attachments, forwarded, persisted, event_published FROM ${keyspace}.direct_send_keys
     WHERE author_id = ? AND conversation_id = ? AND client_msg_id = ?`,
    [intent.authorId, intent.conversationId, intent.clientMsgId], durableOptions,
  )).first();
  if (!row || String(row.get('message_id')) !== intent.messageId ||
      directConversationId(intent.authorId, intent.recipientId) !== intent.conversationId) {
    throw new Error('outbox intent does not match its send key');
  }
  if (row.get('event_published') === true) {
    await removeDirectEvent(intent);
    return null;
  }
  return (await persistDirectSend(
    intent, row.get('content') as string, attachmentsFromColumn(row.get('attachments')),
    forwardedFromColumn(row.get('forwarded')) ?? null, row.get('persisted') === true,
  )).message;
}

/** Broker confirm first, then durable receipt, then removal. Ambiguity retries the same event ID. */
export async function completeDirectEvent(intent: PendingDirectEvent): Promise<void> {
  await getCassandraClient().execute(
    `UPDATE ${keyspace}.direct_send_keys SET event_published = true
     WHERE author_id = ? AND conversation_id = ? AND client_msg_id = ?`,
    [intent.authorId, intent.conversationId, intent.clientMsgId], durableOptions,
  );
  await removeDirectEvent(intent);
}

export const editDirectMessage = async (
  conversationId: string, messageId: string, authorId: string, content: string,
  authorizeContent?: (content: string, previousContent: string) => Promise<string>,
) => {
  const row = await directMessageRow(conversationId, messageId);
  if ((row.get('author_id') as types.Uuid).toString() !== authorId) {
    throw new DirectError(403, 'forbidden', 'only the author may edit this message');
  }
  if (row.get('deleted')) throw new DirectError(404, 'not_found', 'message was deleted');
  if (row.get('system_type')) {
    throw new DirectError(400, 'system_message_not_editable', 'system messages cannot be edited');
  }
  if (forwardedFromColumn(row.get('forwarded'))) {
    throw new DirectError(400, 'forwarded_message_not_editable', 'forwarded messages cannot be edited');
  }
  const authorizedContent = authorizeContent
    ? await authorizeContent(content, (row.get('content') as string | null) ?? '') : content;
  const result = await getCassandraClient().execute(
    `UPDATE ${keyspace}.direct_messages SET content = ?, edited = true
      WHERE conversation_id = ? AND bucket = ? AND message_id = ? IF deleted = false`,
    [authorizedContent, conversationId, bucketFor(types.TimeUuid.fromString(messageId).getDate()), messageId], serialOptions,
  );
  if (!result.wasApplied()) throw new DirectError(404, 'not_found', 'message was deleted');
  return getDirectMessage(conversationId, messageId);
};

/**
 * Guarda las vistas previas del DM si su texto sigue siendo `content` (ver
 * setMessageEmbeds). Devuelve false si se editó o borró mientras tanto.
 */
export const setDirectMessageEmbeds = async (input: {
  conversationId: string; messageId: string; content: string; embeds: readonly MessageEmbed[];
}): Promise<boolean> => {
  const result = await getCassandraClient().execute(
    `UPDATE ${keyspace}.direct_messages SET embeds = ?
      WHERE conversation_id = ? AND bucket = ? AND message_id = ? IF content = ? AND deleted = false`,
    [
      embedsColumn(input.embeds), input.conversationId,
      bucketFor(types.TimeUuid.fromString(input.messageId).getDate()), input.messageId, input.content,
    ],
    serialOptions,
  );
  return result.wasApplied();
};

export const deleteDirectMessage = async (conversationId: string, messageId: string, authorId: string) => {
  const row = await directMessageRow(conversationId, messageId);
  if ((row.get('author_id') as types.Uuid).toString() !== authorId) {
    throw new DirectError(403, 'forbidden', 'only the author may delete this message');
  }
  await getCassandraClient().execute(
    `UPDATE ${keyspace}.direct_messages SET deleted = true
      WHERE conversation_id = ? AND bucket = ? AND message_id = ? IF EXISTS`,
    [conversationId, bucketFor(types.TimeUuid.fromString(messageId).getDate()), messageId], serialOptions,
  );
  // Borrado = los archivos de sus adjuntos dejan de ser accesibles (best effort).
  await deleteMediaObjects(attachmentsFromColumn(row.get('attachments'))
    .map(objectKeyForAttachment).filter((key): key is string => key !== null));
  return { ...toMessage(row, conversationId), content: '', attachments: [], deleted: true, reactionsCount: 0 };
};

export const changeDirectReaction = async (
  conversationId: string, messageId: string, userId: string, emoji: string, add: boolean,
) => {
  const row = await directMessageRow(conversationId, messageId);
  if (row.get('deleted')) throw new DirectError(404, 'not_found', 'message was deleted');
  const result = await getCassandraClient().execute(
    add
      ? `INSERT INTO ${keyspace}.direct_reactions (message_id, emoji, user_id) VALUES (?, ?, ?) IF NOT EXISTS`
      : `DELETE FROM ${keyspace}.direct_reactions WHERE message_id = ? AND emoji = ? AND user_id = ? IF EXISTS`,
    [messageId, emoji, userId], serialOptions,
  );
  return result.wasApplied();
};

export const getDirectHistory = async (input: {
  conversation: DirectConversation; cursor?: string; direction: HistoryDirection; limit: number;
}) => {
  const { conversation, cursor, direction, limit } = input;
  const decoded = cursor ? decodeMessageCursor(cursor) : null;
  if (direction === 'after' && !decoded) throw new InvalidCursorError('direction=after requires a cursor');
  const now = new Date();
  let date = decoded
    ? types.TimeUuid.fromString(decoded.messageId).getDate()
    : now;
  // Walk actual calendar months, rather than subtracting from YYYYMM.
  date = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  const firstBucket = bucketFor(new Date(conversation.createdAt));
  const lastBucket = bucketFor(now);
  const rows: types.Row[] = [];
  let bound = decoded?.messageId;
  while (rows.length < limit && bucketFor(date) >= firstBucket && bucketFor(date) <= lastBucket) {
    const params: (string | number)[] = [conversation.conversationId, bucketFor(date)];
    if (bound) params.push(bound);
    params.push(limit - rows.length);
    const result = await getCassandraClient().execute(
      `SELECT * FROM ${keyspace}.direct_messages WHERE conversation_id = ? AND bucket = ?` +
        (bound ? ` AND message_id ${direction === 'before' ? '<' : '>'} ?` : '') +
        ` ORDER BY message_id ${direction === 'before' ? 'DESC' : 'ASC'} LIMIT ?`, params, options,
    );
    rows.push(...result.rows);
    date.setUTCMonth(date.getUTCMonth() + (direction === 'before' ? -1 : 1));
    bound = undefined;
  }
  if (direction === 'before') rows.reverse();
  const pinned = await getDirectPinnedIds(conversation.conversationId);
  const items = await Promise.all(rows.map(async (row) => {
    const messageId = (row.get('message_id') as types.TimeUuid).toString();
    const { reactions } = await getDirectReactions(conversation.conversationId, messageId);
    return toMessage(
      row, conversation.conversationId, reactions.reduce((sum, group) => sum + group.count, 0), pinned,
    );
  }));
  const boundary = direction === 'before' ? items[0] : items.at(-1);
  return { items, nextCursor: items.length === limit ? boundary!.messageId : null, prevCursor: null };
};

/**
 * Fija un mensaje del chat: cualquiera de los dos participantes puede (como en
 * Discord). Idempotente: si ya estaba fijado devuelve el fijado original. Con un
 * bloqueo en cualquier sentido no se puede fijar (deja un aviso en el chat).
 */
export const pinDirectMessage = async (
  conversation: DirectConversation, messageId: string, userId: string,
): Promise<{ pin: PinRow; created: boolean }> => {
  const otherId = conversation.participantIds.find((id) => id !== userId)!;
  const blocks = await Promise.all([isDirectBlocked(otherId, userId), isDirectBlocked(userId, otherId)]);
  if (blocks.some(Boolean)) {
    throw new DirectError(403, 'direct_message_blocked', 'cannot pin messages in this conversation');
  }
  const row = await directMessageRow(conversation.conversationId, messageId);
  if (row.get('deleted')) throw new DirectError(404, 'not_found', 'message was deleted');
  if (row.get('system_type')) {
    throw new DirectError(400, 'system_message_not_pinnable', 'system messages cannot be pinned');
  }
  const existing = await listDirectPins(conversation.conversationId);
  const current = existing.find((pin) => pin.messageId.toLowerCase() === messageId);
  if (current) return { pin: current, created: false };
  if (existing.length >= MAX_PINS_PER_CONVERSATION) {
    throw new DirectError(
      409, 'pin_limit_reached', `a conversation can have at most ${MAX_PINS_PER_CONVERSATION} pinned messages`,
    );
  }
  const pinnedAt = new Date();
  await insertDirectPin(conversation.conversationId, messageId, userId, pinnedAt);
  return { pin: { messageId, pinnedBy: userId, pinnedAt: pinnedAt.toISOString() }, created: true };
};
