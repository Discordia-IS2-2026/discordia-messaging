import { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { loggerFor } from '../logging/logger.js';
import { attachmentsColumn, attachmentsFromColumn, type MessageAttachment } from './attachments.js';
import { bucketFor } from './bucket.js';
import { componentsColumn, componentsField, componentsFromColumn, type MessageComponent } from './components.js';
import { embedsColumn, embedsField, type MessageEmbed } from './embeds.js';
import { forwardedColumn, forwardedFromColumn, type ForwardedInfo } from './forward.js';
import { createPoll, getPolls, type Poll, type PollInput } from './polls.js';
import { indexMessageMedia, unindexMessageMedia } from './media-gallery-index.js';
import { getReplyReferences, type ReplyReference } from './replies.js';
import { indexSearchDocument } from './search-index.js';

const logger = loggerFor('messages');
const { TimeUuid } = types;
const KEYSPACE = config.cassandra.keyspace;

/**
 * Aviso del sistema (como los de Discord): un mensaje sin texto propio que la UI
 * muestra como "X fijó un mensaje en este canal". Lo genera el servicio, nunca
 * el cliente; no se edita ni se fija, pero su autor (quien fijó) lo puede borrar.
 */
export interface SystemMessageInfo {
  type: 'pin';
  /** El mensaje que se fijó. */
  pinnedMessageId: string;
}

export const systemFromColumns = (type: unknown, ref: unknown): SystemMessageInfo | undefined =>
  type === 'pin' && ref !== null && ref !== undefined
    ? { type: 'pin', pinnedMessageId: String(ref) }
    : undefined;

/** Wire-format Message entity (docs/contracts/mensajeria.contract.md). */
export interface Message {
  messageId: string;
  channelId: string;
  authorId: string;
  content: string;
  /** Ids de usuarios mencionados, ya validados contra los miembros del servidor. */
  mentions: string[];
  /**
   * Ids de roles mencionados (`<@&roleId>`), ya validados (CA2).
   * Opcional para DMs y mensajes persistidos antes de CA2/CA3.
   */
  mentionedRoles?: string[];
  /** `true` si `@everyone` fue validado (CA3); ausente equivale a `false`. */
  mentionsEveryone?: boolean;
  /**
   * Cita del mensaje al que responde (null/ausente si no es una respuesta).
   * Se resuelve al leer (src/data/replies.ts).
   */
  replyTo?: ReplyReference | null;
  /** Encuesta del mensaje (src/data/polls.ts); null/ausente si no es una encuesta. */
  poll?: Poll | null;
  /** Archivos adjuntos ([] si no tiene; un mensaje borrado no los muestra). */
  attachments?: MessageAttachment[];
  edited: boolean;
  deleted: boolean;
  /** Solo en el historial y si lo eliminó alguien que no es el autor. */
  byModerator?: true;
  /**
   * Fijado en el canal (src/data/pins.ts). Lo completa el historial; ausente
   * equivale a `false` (mensajes recién enviados, borrados y DMs).
   */
  pinned?: boolean;
  /** Solo en los avisos del sistema (ver SystemMessageInfo). */
  system?: SystemMessageInfo;
  /**
   * Solo en los mensajes reenviados (src/data/forward.ts): texto y adjuntos son
   * una copia del original; `source` dice de dónde viene, o null si no se muestra.
   */
  forwarded?: ForwardedInfo;
  /**
   * Vistas previas de los links del texto (src/data/embeds.ts). Llegan después
   * del envío, por `message.updated`; ausente equivale a ninguna.
   */
  embeds?: MessageEmbed[];
  /** Botones del mensaje (src/data/components.ts); solo los pone un bot. */
  components?: MessageComponent[];
  createdAt: string;
  reactionsCount: number;
  /**
   * Solo lo completa sendMessage(). messages_by_channel no guarda
   * client_msg_id (ver db/schema.cql), así que editMessage() no puede
   * reconstruirlo y lo deja undefined.
   */
  clientMsgId?: string;
}

/** authorId no coincide con el autor real del mensaje (la capa HTTP lo mapea a 403). */
export class ForbiddenMessageActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenMessageActionError';
  }
}

/** Los avisos del sistema no se editan; la capa HTTP lo mapea a 400. */
export class SystemMessageNotEditableError extends Error {
  constructor(message = 'system messages cannot be edited') {
    super(message);
    this.name = 'SystemMessageNotEditableError';
  }
}

/** Los reenviados no se editan (como en Discord); la capa HTTP lo mapea a 400. */
export class ForwardedNotEditableError extends Error {
  constructor(message = 'forwarded messages cannot be edited') {
    super(message);
    this.name = 'ForwardedNotEditableError';
  }
}

/** Las encuestas no se editan (como en Discord); la capa HTTP lo mapea a 400. */
export class PollNotEditableError extends Error {
  constructor(message = 'polls cannot be edited') {
    super(message);
    this.name = 'PollNotEditableError';
  }
}

/** Forma del JSON guardado en idempotency_store.context (ver ADR-0002). */
interface IdempotencyContext {
  type: 'message.send';
  channelId: string;
  bucket: number;
  messageId: string;
  status: 'persisted';
}

const parseIdempotencyContext = (raw: string): IdempotencyContext =>
  JSON.parse(raw) as IdempotencyContext;

/**
 * Mismo criterio de redacción que src/data/history.ts (toWireMessage): un
 * mensaje deleted:true se entrega sin content real, sin mentions y con
 * reactionsCount=0 (docs/contracts/mensajeria.contract.md, regla de "entrega
 * delgada").
 */
const redactIfDeleted = (message: Message): Message =>
  message.deleted
    ? {
        ...message,
        content: '',
        mentions: [],
        mentionedRoles: [],
        mentionsEveryone: false,
        replyTo: null,
        poll: null,
        attachments: [],
        forwarded: undefined,
        components: undefined,
        reactionsCount: 0,
      }
    : message;

/** Normaliza la columna set<uuid> (array o Set; null/ausente) a string[]. */
export const toUuidStringArray = (value: unknown): string[] => {
  if (value === null || value === undefined) {
    return [];
  }
  const items = value instanceof Set ? [...value] : Array.isArray(value) ? value : [];
  return items.map((item) => String(item));
};

/** bucket derivado del timeuuid, sin query — lo usa src/http/server.ts para los eventos de RabbitMQ. */
export const bucketForMessageId = (messageId: string): number =>
  bucketFor(TimeUuid.fromString(messageId).getDate());

/** createdAt (ISO) derivado del timeuuid — mismo uso que bucketForMessageId. */
export const createdAtForMessageId = (messageId: string): string =>
  TimeUuid.fromString(messageId).getDate().toISOString();

const INSERT_IDEMPOTENCY_CQL = `
  INSERT INTO ${KEYSPACE}.idempotency_store (operation_key, context, created_at)
  VALUES (?, ?, ?)
  IF NOT EXISTS
`;

const INSERT_MESSAGE_BY_CHANNEL_CQL = `
  INSERT INTO ${KEYSPACE}.messages_by_channel
    (channel_id, bucket, message_id, author_id, content, mentions, mentioned_roles, mentions_everyone,
     has_poll, reply_to_message_id, attachments, forwarded, components, edited, deleted)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, false, false)
`;

const INSERT_MESSAGE_BY_ID_CQL = `
  INSERT INTO ${KEYSPACE}.messages_by_id (message_id, channel_id, bucket, author_id)
  VALUES (?, ?, ?, ?)
`;

const SELECT_MESSAGE_BY_CHANNEL_CQL = `
  SELECT author_id, content, mentions, mentioned_roles, mentions_everyone, reply_to_message_id,
    has_poll, system_type, attachments, forwarded, embeds, components, edited, deleted, deleted_by
  FROM ${KEYSPACE}.messages_by_channel
  WHERE channel_id = ? AND bucket = ? AND message_id = ?
`;

// Solo si el texto sigue siendo el que se usó para armarlas: si el mensaje se
// editó (o borró) mientras tanto, gana el job de la edición.
const UPDATE_MESSAGE_EMBEDS_CQL = `
  UPDATE ${KEYSPACE}.messages_by_channel
  SET embeds = ?
  WHERE channel_id = ? AND bucket = ? AND message_id = ?
  IF content = ? AND deleted = false
`;

const SELECT_MESSAGE_INDEX_CQL = `
  SELECT channel_id, bucket, author_id
  FROM ${KEYSPACE}.messages_by_id
  WHERE message_id = ?
`;

const UPDATE_MESSAGE_CONTENT_CQL = `
  UPDATE ${KEYSPACE}.messages_by_channel
  SET content = ?, edited = true
  WHERE channel_id = ? AND bucket = ? AND message_id = ?
`;

const UPDATE_MESSAGE_DELETED_CQL = `
  UPDATE ${KEYSPACE}.messages_by_channel
  SET deleted = true, deleted_by = ?
  WHERE channel_id = ? AND bucket = ? AND message_id = ?
`;

const COUNT_REACTIONS_CQL = `
  SELECT COUNT(*) AS count FROM ${KEYSPACE}.reactions_by_message WHERE message_id = ?
`;

export interface SendMessageInput {
  channelId: string;
  authorId: string;
  content: string;
  clientMsgId: string;
  /** Ids de usuarios mencionados, ya validados (src/infra/mentions.ts). */
  mentions: string[];
  /** Ids de roles mencionados (`<@&roleId>`), ya validados (CA2). */
  mentionedRoles?: string[];
  /** `true` si `@everyone` fue validado (CA3); default false. */
  mentionsEveryone?: boolean;
  /** Mensaje citado, ya validado (resolveReplyTarget): mismo canal y no borrado. */
  replyTo?: ReplyReference | null;
  /** Encuesta ya validada (parsePollInput). content lleva la pregunta. */
  poll?: PollInput | null;
  /** Adjuntos ya validados contra media (src/data/attachments.ts). */
  attachments?: MessageAttachment[];
  /** Marca del reenvío (src/data/forward.ts): content y attachments son la copia. */
  forwarded?: ForwardedInfo | null;
  /** Botones ya validados (parseComponentsInput); solo los manda un bot. */
  components?: MessageComponent[];
}

/** Encuesta de una fila con has_poll, o null. */
const pollFromRow = async (messageId: string, hasPoll: unknown): Promise<Poll | null> =>
  hasPoll === true ? ((await getPolls([messageId])).get(messageId) ?? null) : null;

/** `{ forwarded }` si la columna marca un reenvío; si no, nada (el campo no va). */
export const forwardedField = (value: unknown): { forwarded?: ForwardedInfo } => {
  const forwarded = forwardedFromColumn(value);
  return forwarded ? { forwarded } : {};
};

/** Cita del reply_to_message_id de una fila, o null si no es una respuesta. */
const replyFromRow = async (value: unknown): Promise<ReplyReference | null> => {
  if (value === null || value === undefined) return null;
  const id = String(value);
  return (await getReplyReferences([id])).get(id) ?? null;
};

export interface SendMessageResult {
  message: Message;
  /** true si clientMsgId ya había sido procesado (dedupe vía idempotency_store). */
  wasReplayed: boolean;
}

export const sendMessage = async ({
  channelId,
  authorId,
  content,
  clientMsgId,
  mentions,
  mentionedRoles = [],
  mentionsEveryone = false,
  replyTo = null,
  poll = null,
  attachments = [],
  forwarded = null,
  components = [],
}: SendMessageInput): Promise<SendMessageResult> => {
  const client = getCassandraClient();
  const now = new Date();
  // Misma fecha para el timeuuid y el bucket: evita que un mensaje generado
  // justo en el límite de un mes quede con message_id y bucket desalineados.
  const messageId = TimeUuid.fromDate(now);
  const bucket = bucketFor(now);

  const context: IdempotencyContext = {
    type: 'message.send',
    channelId,
    bucket,
    messageId: messageId.toString(),
    status: 'persisted',
  };

  const idempotencyResult = await client.execute(
    INSERT_IDEMPOTENCY_CQL,
    [clientMsgId, JSON.stringify(context), now],
    {
      prepare: true,
      // ADR-0002 "Idempotencia": LWT con consistency LOCAL_QUORUM + serial
      // consistency LOCAL_SERIAL para la ronda Paxos del IF NOT EXISTS.
      consistency: types.consistencies.localQuorum,
      serialConsistency: types.consistencies.localSerial,
    },
  );

  if (!idempotencyResult.wasApplied()) {
    const existingRaw = idempotencyResult.first()?.get('context') as string | undefined;
    if (!existingRaw) {
      throw new Error(
        `idempotency_store row for clientMsgId=${clientMsgId} has no context; data may be corrupt`,
      );
    }
    const existing = parseIdempotencyContext(existingRaw);

    logger.info({ clientMsgId, messageId: existing.messageId }, 'sendMessage: idempotent replay');

    const row = (
      await client.execute(
        SELECT_MESSAGE_BY_CHANNEL_CQL,
        [existing.channelId, existing.bucket, existing.messageId],
        { prepare: true },
      )
    ).first();

    if (!row) {
      throw new Error(
        `messages_by_channel row missing for previously persisted messageId=${existing.messageId}`,
      );
    }

    // A retry repairs index writes that failed after message persistence.
    await indexSearchDocument({
      channelId: existing.channelId,
      messageId: existing.messageId,
      authorId: String(row.get('author_id')),
      content: row.get('content') as string,
      deleted: row.get('deleted') as boolean,
    });
    await indexMessageMedia({
      channelId: existing.channelId,
      messageId: existing.messageId,
      attachments: attachmentsFromColumn(row.get('attachments')),
      deleted: row.get('deleted') as boolean,
    });

    return {
      message: redactIfDeleted({
        messageId: existing.messageId,
        channelId: existing.channelId,
        authorId: (row.get('author_id') as types.Uuid).toString(),
        content: row.get('content') as string,
        mentions: toUuidStringArray(row.get('mentions')),
        mentionedRoles: toUuidStringArray(row.get('mentioned_roles')),
        mentionsEveryone: (row.get('mentions_everyone') as boolean | null) === true,
        replyTo: await replyFromRow(row.get('reply_to_message_id')),
        poll: await pollFromRow(existing.messageId, row.get('has_poll')),
        attachments: attachmentsFromColumn(row.get('attachments')),
        ...forwardedField(row.get('forwarded')),
        ...componentsField(row.get('components')),
        edited: row.get('edited') as boolean,
        deleted: row.get('deleted') as boolean,
        createdAt: TimeUuid.fromString(existing.messageId).getDate().toISOString(),
        reactionsCount: 0,
        clientMsgId,
      }),
      wasReplayed: true,
    };
  }

  // La encuesta va antes que el mensaje: una fila con has_poll siempre la tiene.
  const createdPoll = poll ? await createPoll(messageId.toString(), poll, now) : null;

  // Escrituras en paralelo: ambas se completan antes del ack, sin batch
  // atómico entre particiones (ADR-0002: tablas no transaccionales entre sí).
  await Promise.all([
    client.execute(
      INSERT_MESSAGE_BY_CHANNEL_CQL,
      [
        channelId,
        bucket,
        messageId,
        authorId,
        content,
        mentions,
        mentionedRoles,
        mentionsEveryone,
        createdPoll ? true : types.unset,
        // unset en vez de null: un mensaje que no es respuesta no deja tombstone.
        replyTo ? replyTo.messageId : types.unset,
        attachmentsColumn(attachments),
        forwardedColumn(forwarded),
        // unset: un mensaje sin botones (casi todos) no deja tombstone.
        components.length > 0 ? componentsColumn(components) : types.unset,
      ],
      { prepare: true },
    ),
    client.execute(INSERT_MESSAGE_BY_ID_CQL, [messageId, channelId, bucket, authorId], {
      prepare: true,
    }),
  ]);

  logger.info({ clientMsgId, messageId: messageId.toString(), channelId }, 'message sent');

  await indexSearchDocument({ channelId, messageId: messageId.toString(), authorId, content });
  await indexMessageMedia({ channelId, messageId: messageId.toString(), attachments });

  return {
    message: {
      messageId: messageId.toString(),
      channelId,
      authorId,
      content,
      mentions,
      mentionedRoles,
      mentionsEveryone,
      replyTo,
      ...(createdPoll ? { poll: createdPoll } : {}),
      attachments,
      ...(forwarded ? { forwarded } : {}),
      ...(components.length > 0 ? { components } : {}),
      edited: false,
      deleted: false,
      createdAt: messageId.getDate().toISOString(),
      reactionsCount: 0,
      clientMsgId,
    },
    wasReplayed: false,
  };
};

export interface EditMessageInput {
  /** El canal sobre el que se autorizó: el mensaje tiene que ser de ahí. */
  channelId: string;
  messageId: string;
  authorId: string;
  newContent: string;
  authorizeContent?: (content: string, previousContent: string) => Promise<string>;
}

/**
 * null si el mensaje no existe o es de otro canal. Los permisos se evaluaron sobre
 * `channelId`, así que se compara antes de cualquier escritura.
 */
export const editMessage = async ({
  channelId,
  messageId,
  authorId,
  newContent,
  authorizeContent,
}: EditMessageInput): Promise<Message | null> => {
  const client = getCassandraClient();

  const indexRow = (
    await client.execute(SELECT_MESSAGE_INDEX_CQL, [messageId], {
      prepare: true,
    })
  ).first();

  if (!indexRow || (indexRow.get('channel_id') as types.Uuid).toString() !== channelId) {
    return null;
  }

  const bucket = indexRow.get('bucket') as number;
  const realAuthorId = (indexRow.get('author_id') as types.Uuid).toString();

  if (realAuthorId !== authorId) {
    throw new ForbiddenMessageActionError(
      `authorId ${authorId} is not the author of message ${messageId}`,
    );
  }

  const currentRow = (
    await client.execute(SELECT_MESSAGE_BY_CHANNEL_CQL, [channelId, bucket, messageId], {
      prepare: true,
    })
  ).first();
  if (currentRow?.get('has_poll') === true) {
    throw new PollNotEditableError();
  }
  if (currentRow?.get('system_type')) {
    throw new SystemMessageNotEditableError();
  }
  if (forwardedFromColumn(currentRow?.get('forwarded'))) {
    throw new ForwardedNotEditableError();
  }
  const authorizedContent = authorizeContent
    ? await authorizeContent(newContent, (currentRow?.get('content') as string | null) ?? '')
    : newContent;
  const deleted = currentRow ? (currentRow.get('deleted') as boolean) : false;
  // Editar no recalcula menciones (fuera de alcance re-notificar por edición):
  // se devuelven las persistidas tal cual.
  const mentions = currentRow ? toUuidStringArray(currentRow.get('mentions')) : [];
  const mentionedRoles = currentRow ? toUuidStringArray(currentRow.get('mentioned_roles')) : [];
  const mentionsEveryone = currentRow ? currentRow.get('mentions_everyone') === true : false;
  const replyTo = currentRow ? await replyFromRow(currentRow.get('reply_to_message_id')) : null;
  const attachments = currentRow ? attachmentsFromColumn(currentRow.get('attachments')) : [];

  // Retain old postings for concurrent edits/backfills; searches recheck live content.
  await indexSearchDocument({ channelId, messageId, authorId: realAuthorId,
    content: authorizedContent, deleted });

  await client.execute(UPDATE_MESSAGE_CONTENT_CQL, [authorizedContent, channelId, bucket, messageId], {
    prepare: true,
  });

  const reactionsCountRow = (
    await client.execute(COUNT_REACTIONS_CQL, [messageId], { prepare: true })
  ).first();
  const reactionsCount = reactionsCountRow
    ? (reactionsCountRow.get('count') as types.Long).toNumber()
    : 0;

  logger.info({ messageId, channelId, authorId }, 'message edited');

  // Decisión: no se bloquea editar un mensaje ya borrado (el contrato no lo
  // menciona) — se permite la escritura y se redacta la respuesta con el
  // mismo criterio que el resto de los casos deleted:true.
  return redactIfDeleted({
    messageId,
    channelId,
    authorId: realAuthorId,
    content: authorizedContent,
    mentions,
    mentionedRoles,
    mentionsEveryone,
    replyTo,
    attachments,
    ...embedsField(currentRow?.get('embeds')),
    ...componentsField(currentRow?.get('components')),
    edited: true,
    deleted,
    createdAt: TimeUuid.fromString(messageId).getDate().toISOString(),
    reactionsCount,
  });
};

/**
 * Guarda las vistas previas del mensaje si su texto sigue siendo `content`.
 * Devuelve false si no se guardaron (se editó o borró mientras tanto).
 */
export const setMessageEmbeds = async (input: {
  channelId: string;
  messageId: string;
  content: string;
  embeds: readonly MessageEmbed[];
}): Promise<boolean> => {
  const result = await getCassandraClient().execute(
    UPDATE_MESSAGE_EMBEDS_CQL,
    [embedsColumn(input.embeds), input.channelId, bucketForMessageId(input.messageId), input.messageId, input.content],
    { prepare: true },
  );
  return result.wasApplied();
};

const UPDATE_MESSAGE_COMPONENTS_CQL = `
  UPDATE ${KEYSPACE}.messages_by_channel
  SET components = ?
  WHERE channel_id = ? AND bucket = ? AND message_id = ?
`;

/** El mensaje está borrado: no se le cambian los botones ni se lo toca (404 en HTTP). */
export class MessageDeletedError extends Error {
  constructor(message = 'message was deleted') {
    super(message);
    this.name = 'MessageDeletedError';
  }
}

export interface MessageComponentsInfo {
  authorId: string;
  content: string;
  edited: boolean;
  components: MessageComponent[];
}

/**
 * Botones actuales de un mensaje del canal. null si no existe, es de otro canal
 * o está borrado.
 */
export const getMessageComponents = async (
  channelId: string,
  messageId: string,
): Promise<MessageComponentsInfo | null> => {
  const client = getCassandraClient();
  const indexRow = (await client.execute(SELECT_MESSAGE_INDEX_CQL, [messageId], { prepare: true })).first();
  if (!indexRow || (indexRow.get('channel_id') as types.Uuid).toString() !== channelId) return null;
  const row = (
    await client.execute(SELECT_MESSAGE_BY_CHANNEL_CQL, [channelId, indexRow.get('bucket') as number, messageId], {
      prepare: true,
    })
  ).first();
  if (!row || row.get('deleted') === true) return null;
  return {
    authorId: (row.get('author_id') as types.Uuid).toString(),
    content: row.get('content') as string,
    edited: row.get('edited') === true,
    components: componentsFromColumn(row.get('components')),
  };
};

/**
 * Reemplaza los botones de un mensaje (una lista vacía los saca). Solo su autor;
 * si no, ForbiddenMessageActionError. null si no existe o es de otro canal;
 * MessageDeletedError si está borrado. No marca el mensaje como editado.
 */
export const setMessageComponents = async (input: {
  channelId: string;
  messageId: string;
  authorId: string;
  components: readonly MessageComponent[];
}): Promise<MessageComponentsInfo | null> => {
  const current = await getMessageComponents(input.channelId, input.messageId);
  if (!current) {
    const exists = (
      await getCassandraClient().execute(SELECT_MESSAGE_INDEX_CQL, [input.messageId], { prepare: true })
    ).first();
    if (exists && (exists.get('channel_id') as types.Uuid).toString() === input.channelId) {
      throw new MessageDeletedError();
    }
    return null;
  }
  if (current.authorId !== input.authorId.toLowerCase()) {
    throw new ForbiddenMessageActionError(
      `authorId ${input.authorId} is not the author of message ${input.messageId}`,
    );
  }
  await getCassandraClient().execute(
    UPDATE_MESSAGE_COMPONENTS_CQL,
    [componentsColumn(input.components), input.channelId, bucketForMessageId(input.messageId), input.messageId],
    { prepare: true },
  );
  logger.info(
    { messageId: input.messageId, channelId: input.channelId, count: input.components.length },
    'message components updated',
  );
  return { ...current, components: [...input.components] };
};

export interface DeleteMessageInput {
  /** El canal sobre el que se autorizó: el mensaje tiene que ser de ahí. */
  channelId: string;
  messageId: string;
  /** Quien lo elimina. */
  userId: string;
  /** Puede eliminar mensajes ajenos en ese canal (MANAGE_MESSAGES o ADMINISTRATOR). */
  canManageMessages: boolean;
}

export interface DeleteMessageResult {
  channelId: string;
  /** El autor del mensaje: no cambia aunque lo elimine otra persona. */
  authorId: string;
  /** Quien lo eliminó. Si ya estaba eliminado, quien lo hizo la primera vez. */
  deletedBy: string;
  edited: boolean;
  /** Los adjuntos que tenía: la capa HTTP borra sus archivos en media. */
  attachments: MessageAttachment[];
}

/**
 * Lo elimina su autor o quien puede gestionar mensajes en el canal; si no, lanza
 * ForbiddenMessageActionError. null si el mensaje no existe o es de otro canal (ver
 * editMessage). En los dos casos no escribe nada.
 */
export const deleteMessage = async ({
  channelId,
  messageId,
  userId,
  canManageMessages,
}: DeleteMessageInput): Promise<DeleteMessageResult | null> => {
  const client = getCassandraClient();

  const indexRow = (
    await client.execute(SELECT_MESSAGE_INDEX_CQL, [messageId], {
      prepare: true,
    })
  ).first();

  if (!indexRow || (indexRow.get('channel_id') as types.Uuid).toString() !== channelId) {
    return null;
  }

  const bucket = indexRow.get('bucket') as number;
  const realAuthorId = (indexRow.get('author_id') as types.Uuid).toString();

  if (realAuthorId !== userId && !canManageMessages) {
    throw new ForbiddenMessageActionError(
      `user ${userId} is not the author of message ${messageId} and cannot manage messages`,
    );
  }

  const currentRow = (
    await client.execute(SELECT_MESSAGE_BY_CHANNEL_CQL, [channelId, bucket, messageId], {
      prepare: true,
    })
  ).first();
  const edited = currentRow ? (currentRow.get('edited') as boolean) : false;
  const attachments = currentRow ? attachmentsFromColumn(currentRow.get('attachments')) : [];

  // Reintento sobre uno ya eliminado: no se pisa quién lo hizo. Sin deleted_by (de
  // antes de esa columna) solo pudo ser su autor.
  if (currentRow?.get('deleted') === true) {
    const storedDeletedBy = currentRow.get('deleted_by') as types.Uuid | null | undefined;
    return {
      channelId,
      authorId: realAuthorId,
      deletedBy: storedDeletedBy ? storedDeletedBy.toString() : realAuthorId,
      edited,
      attachments,
    };
  }

  await client.execute(UPDATE_MESSAGE_DELETED_CQL, [userId, channelId, bucket, messageId], {
    prepare: true,
  });

  logger.info(
    { messageId, channelId, authorId: realAuthorId, deletedBy: userId },
    'message deleted (soft)',
  );

  // Best effort: si falla, la galería igual descarta los eliminados al leer.
  await unindexMessageMedia({ channelId, messageId, attachments }).catch((error: unknown) =>
    logger.warn({ err: error, messageId, channelId }, 'media gallery unindex failed'),
  );

  return { channelId, authorId: realAuthorId, deletedBy: userId, edited, attachments };
};

/** Lo que discordia-servers guarda de un mensaje reportado (GET /internal/messages/:id). */
export interface MessageForReport {
  messageId: string;
  channelId: string;
  authorId: string;
  content: string;
  /** Imágenes, GIFs y archivos del mensaje: el moderador tiene que poder verlos. */
  attachments: MessageAttachment[];
  createdAt: string;
}

/**
 * Busca un mensaje de canal por id, sin chequear membresía: es para el endpoint
 * interno que usa servers, que decide quién puede reportar. null si no existe
 * o está borrado (soft delete): un mensaje borrado no se puede reportar.
 */
export const getMessageForReport = async (messageId: string): Promise<MessageForReport | null> => {
  const client = getCassandraClient();

  const indexRow = (
    await client.execute(SELECT_MESSAGE_INDEX_CQL, [messageId], { prepare: true })
  ).first();
  if (!indexRow) {
    return null;
  }

  const channelId = (indexRow.get('channel_id') as types.Uuid).toString();
  const bucket = indexRow.get('bucket') as number;
  const row = (
    await client.execute(SELECT_MESSAGE_BY_CHANNEL_CQL, [channelId, bucket, messageId], {
      prepare: true,
    })
  ).first();
  if (!row || row.get('deleted') === true) {
    return null;
  }

  return {
    messageId,
    channelId,
    authorId: (row.get('author_id') as types.Uuid).toString(),
    content: row.get('content') as string,
    attachments: attachmentsFromColumn(row.get('attachments')),
    createdAt: createdAtForMessageId(messageId),
  };
};

const INSERT_SYSTEM_MESSAGE_CQL = `
  INSERT INTO ${KEYSPACE}.messages_by_channel
    (channel_id, bucket, message_id, author_id, content, system_type, system_ref, edited, deleted)
  VALUES (?, ?, ?, ?, '', ?, ?, false, false)
`;

/**
 * Agrega un aviso del sistema al canal (p. ej. "X fijó un mensaje"). Va al
 * historial como cualquier mensaje, con `authorId` = quien hizo la acción, y al
 * índice por id (así su autor lo puede borrar). No se indexa para la búsqueda
 * ni publica message.created: no notifica ni cuenta como actividad.
 */
export const createSystemMessage = async (input: {
  channelId: string;
  authorId: string;
  system: SystemMessageInfo;
}): Promise<Message> => {
  const client = getCassandraClient();
  const now = new Date();
  const messageId = TimeUuid.fromDate(now);
  const bucket = bucketFor(now);
  await client.execute(
    INSERT_SYSTEM_MESSAGE_CQL,
    [input.channelId, bucket, messageId, input.authorId, input.system.type, input.system.pinnedMessageId],
    { prepare: true },
  );
  await client.execute(
    INSERT_MESSAGE_BY_ID_CQL,
    [messageId, input.channelId, bucket, input.authorId],
    { prepare: true },
  );
  return {
    messageId: messageId.toString(),
    channelId: input.channelId,
    authorId: input.authorId,
    content: '',
    mentions: [],
    mentionedRoles: [],
    mentionsEveryone: false,
    replyTo: null,
    attachments: [],
    edited: false,
    deleted: false,
    system: input.system,
    createdAt: now.toISOString(),
    reactionsCount: 0,
  };
};
