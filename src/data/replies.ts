import type { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';

const KEYSPACE = config.cassandra.keyspace;

/** Largo máximo del extracto del mensaje citado (la cita es de una línea). */
export const REPLY_EXCERPT_MAX = 200;

/**
 * Cita del mensaje al que responde otro (docs/contracts/mensajeria.contract.md,
 * "Responder mensajes"). Se resuelve al leer, así refleja ediciones y borrados
 * del original. Si el original se borró (o ya no existe) va `deleted: true`,
 * sin contenido.
 */
export interface ReplyReference {
  messageId: string;
  /** null solo si el original ya no existe (purgado). */
  authorId: string | null;
  /** Extracto del contenido (hasta REPLY_EXCERPT_MAX); '' si está borrado. */
  content: string;
  /** Menciones del original, para que el cliente pueda mostrar `@Nombre` en el extracto. */
  mentions: string[];
  deleted: boolean;
}

/** El mensaje citado no existe, está borrado o es de otro canal. */
export class InvalidReplyTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidReplyTargetError';
  }
}

const SELECT_INDEX_CQL = `
  SELECT channel_id, bucket, author_id
  FROM ${KEYSPACE}.messages_by_id
  WHERE message_id = ?
`;

const SELECT_ROW_CQL = `
  SELECT author_id, content, mentions, deleted
  FROM ${KEYSPACE}.messages_by_channel
  WHERE channel_id = ? AND bucket = ? AND message_id = ?
`;

const excerpt = (content: string): string =>
  content.length > REPLY_EXCERPT_MAX ? `${content.slice(0, REPLY_EXCERPT_MAX)}…` : content;

const toStrings = (value: unknown): string[] => {
  if (value === null || value === undefined) return [];
  const items = value instanceof Set ? [...value] : Array.isArray(value) ? value : [];
  return items.map((item) => String(item));
};

const missing = (messageId: string): ReplyReference => ({
  messageId,
  authorId: null,
  content: '',
  mentions: [],
  deleted: true,
});

interface LoadedReply {
  channelId: string;
  reference: ReplyReference;
}

const loadReply = async (messageId: string): Promise<LoadedReply | null> => {
  const client = getCassandraClient();
  const index = (await client.execute(SELECT_INDEX_CQL, [messageId], { prepare: true })).first();
  if (!index) return null;
  const channelId = (index.get('channel_id') as types.Uuid).toString();
  const bucket = index.get('bucket') as number;
  const row = (
    await client.execute(SELECT_ROW_CQL, [channelId, bucket, messageId], { prepare: true })
  ).first();
  const authorId = (index.get('author_id') as types.Uuid).toString();
  if (!row || row.get('deleted') === true) {
    return { channelId, reference: { ...missing(messageId), authorId } };
  }
  return {
    channelId,
    reference: {
      messageId,
      authorId,
      content: excerpt(row.get('content') as string),
      mentions: toStrings(row.get('mentions')),
      deleted: false,
    },
  };
};

/**
 * Valida el mensaje al que se quiere responder: tiene que existir, no estar
 * borrado y ser del mismo canal. Devuelve la cita para la respuesta del POST.
 */
export const resolveReplyTarget = async (
  channelId: string,
  replyToMessageId: string,
): Promise<ReplyReference> => {
  const loaded = await loadReply(replyToMessageId);
  if (!loaded || loaded.channelId !== channelId.toLowerCase()) {
    throw new InvalidReplyTargetError(`message ${replyToMessageId} is not in channel ${channelId}`);
  }
  if (loaded.reference.deleted) {
    throw new InvalidReplyTargetError(`message ${replyToMessageId} was deleted`);
  }
  return loaded.reference;
};

/**
 * Citas de una página de historial, en lote. Un original que ya no existe se
 * devuelve como borrado: la respuesta sigue mostrando "mensaje eliminado".
 */
export const getReplyReferences = async (
  messageIds: readonly string[],
): Promise<Map<string, ReplyReference>> => {
  const unique = [...new Set(messageIds)];
  const loaded = await Promise.all(unique.map((id) => loadReply(id)));
  return new Map(
    unique.map((id, index) => [id, loaded[index]?.reference ?? missing(id)] as const),
  );
};
