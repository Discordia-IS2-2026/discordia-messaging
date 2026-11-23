import { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { copyMediaObject, deleteMediaObjects, MediaUnavailableError } from '../infra/media.js';
import { checkChannelMembership } from '../infra/membership.js';
import { TIMEUUID_RE, UUID_RE } from '../validation.js';
import { attachmentsFromColumn, objectKeyForAttachment, type MessageAttachment } from './attachments.js';
import { bucketFor } from './bucket.js';
import { isChannelDeleted } from './channels.js';

const KEYSPACE = config.cassandra.keyspace;

/**
 * De dónde viene un mensaje reenviado (docs/contracts/mensajeria.contract.md,
 * "Reenviar"). Los nombres se guardan al reenviar: quien lo recibe puede no estar
 * en ese servidor. Pueden faltar si servers no los mandó.
 */
export interface ForwardSource {
  serverId?: string;
  serverName?: string;
  channelId: string;
  channelName?: string;
  messageId: string;
}

/**
 * Marca de un mensaje reenviado. `source` es null si quien reenvió eligió no
 * mostrar el origen, o si el original es de un chat privado (nunca se muestra).
 */
export interface ForwardedInfo {
  source: ForwardSource | null;
}

/** Lo que manda el cliente: el mensaje a reenviar y dónde está. */
export interface ForwardRef {
  messageId: string;
  /** El original está en un canal de servidor... */
  channelId?: string;
  /** ...o en un chat privado (exactamente uno de los dos). */
  conversationId?: string;
  /** Mostrar de qué servidor y canal viene. Se ignora si el original es de un DM. */
  showSource: boolean;
}

/** El original, listo para enviarse como mensaje nuevo (adjuntos sin copiar todavía). */
export interface ForwardSnapshot {
  content: string;
  attachments: MessageAttachment[];
  forwarded: ForwardedInfo;
}

/** Un reenvío inválido. La capa HTTP lo responde con su status y código. */
export class ForwardError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ForwardError';
  }
}

const invalid = (message: string) => new ForwardError(400, 'invalid_forward', message);
const notFound = () =>
  new ForwardError(404, 'forward_source_not_found', 'the message to forward does not exist or is not accessible');
const notForwardable = (message: string) => new ForwardError(400, 'message_not_forwardable', message);

/**
 * Valida la forma de `forward` (sin red). Ausente o null = no es un reenvío.
 * Un reenvío no lleva texto, adjuntos, GIF, encuesta ni respuesta propios: eso
 * lo valida quien llama, con `hasOwnContent`.
 */
export const parseForwardRef = (raw: unknown, hasOwnContent: boolean): ForwardRef | null => {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('forward must be an object');
  const { messageId, channelId, conversationId, showSource } = raw as Record<string, unknown>;
  if (typeof messageId !== 'string' || !TIMEUUID_RE.test(messageId)) {
    throw invalid('forward.messageId must be a message id');
  }
  const hasChannel = channelId !== undefined && channelId !== null;
  const hasConversation = conversationId !== undefined && conversationId !== null;
  if (hasChannel === hasConversation) {
    throw invalid('forward needs exactly one of channelId or conversationId');
  }
  if (hasChannel && (typeof channelId !== 'string' || !UUID_RE.test(channelId))) {
    throw invalid('forward.channelId must be a uuid');
  }
  if (hasConversation && (typeof conversationId !== 'string' || !UUID_RE.test(conversationId))) {
    throw invalid('forward.conversationId must be a uuid');
  }
  if (showSource !== undefined && typeof showSource !== 'boolean') {
    throw invalid('forward.showSource must be a boolean');
  }
  if (hasOwnContent) {
    throw invalid('a forwarded message cannot have its own content, attachments, gif, poll or reply');
  }
  return {
    messageId: messageId.toLowerCase(),
    ...(hasChannel
      ? { channelId: (channelId as string).toLowerCase() }
      : { conversationId: (conversationId as string).toLowerCase() }),
    showSource: showSource === true,
  };
};

const SELECT_CHANNEL_SOURCE_CQL = `
  SELECT content, attachments, has_poll, system_type, deleted
  FROM ${KEYSPACE}.messages_by_channel
  WHERE channel_id = ? AND bucket = ? AND message_id = ?
`;

const SELECT_DIRECT_SOURCE_CQL = `
  SELECT content, attachments, system_type, deleted
  FROM ${KEYSPACE}.direct_messages
  WHERE conversation_id = ? AND bucket = ? AND message_id = ?
`;

const SELECT_CONVERSATION_CQL = `
  SELECT first_user_id, second_user_id FROM ${KEYSPACE}.direct_conversations WHERE conversation_id = ?
`;

const bucketForId = (messageId: string): number =>
  bucketFor(types.TimeUuid.fromString(messageId).getDate());

/** Lo que se copia de la fila del original; valida que se pueda reenviar. */
const snapshotFromRow = (row: types.Row | null, forwarded: ForwardedInfo): ForwardSnapshot => {
  if (!row || row.get('deleted') === true) throw notFound();
  if (row.get('system_type')) throw notForwardable('system messages cannot be forwarded');
  if (row.get('has_poll') === true) throw notForwardable('polls cannot be forwarded');
  return {
    content: (row.get('content') as string | null) ?? '',
    attachments: attachmentsFromColumn(row.get('attachments')),
    forwarded,
  };
};

/**
 * Lee el mensaje a reenviar, verificando que `userId` lo pueda ver: miembro del
 * canal con VIEW_CHANNEL, o participante del chat privado. Sin acceso responde
 * lo mismo que si no existiera (no revela ids). No copia adjuntos todavía: eso
 * va después de validar el destino (copyForwardAttachments).
 */
export const loadForwardSource = async (ref: ForwardRef, userId: string): Promise<ForwardSnapshot> => {
  const client = getCassandraClient();
  const bucket = bucketForId(ref.messageId);

  if (ref.conversationId) {
    const conversation = (
      await client.execute(SELECT_CONVERSATION_CQL, [ref.conversationId], { prepare: true })
    ).first();
    const participants = conversation
      ? [String(conversation.get('first_user_id')), String(conversation.get('second_user_id'))]
      : [];
    if (!participants.includes(userId.toLowerCase())) throw notFound();
    const row = (
      await client.execute(SELECT_DIRECT_SOURCE_CQL, [ref.conversationId, bucket, ref.messageId], {
        prepare: true,
      })
    ).first();
    // Un chat privado nunca muestra de dónde viene, aunque se pida.
    return snapshotFromRow(row, { source: null });
  }

  const channelId = ref.channelId!;
  if (await isChannelDeleted(channelId)) throw notFound();
  const membership = await checkChannelMembership(userId, channelId);
  if (!membership.allowed || !membership.permissions.includes('VIEW_CHANNEL')) throw notFound();
  const row = (
    await client.execute(SELECT_CHANNEL_SOURCE_CQL, [channelId, bucket, ref.messageId], { prepare: true })
  ).first();
  const source: ForwardSource | null = ref.showSource
    ? {
        ...(membership.serverId ? { serverId: membership.serverId } : {}),
        ...(membership.serverName ? { serverName: membership.serverName } : {}),
        channelId,
        ...(membership.channelName ? { channelName: membership.channelName } : {}),
        messageId: ref.messageId,
      }
    : null;
  return snapshotFromRow(row, { source });
};

/**
 * Copia en media los archivos del original: el reenviado tiene los suyos, así
 * borrar cualquiera de los dos no rompe al otro. Los GIF de GIPHY no viven en
 * media y se reusan. Un archivo que ya no está en el storage se omite; si no
 * queda nada que mostrar (sin texto ni adjuntos), no se puede reenviar.
 * Si falla a la mitad, borra las copias que alcanzó a hacer.
 */
export const copyForwardAttachments = async (snapshot: ForwardSnapshot): Promise<ForwardSnapshot> => {
  const base = config.mediaPublicBaseUrl;
  const copied: string[] = [];
  const attachments: MessageAttachment[] = [];
  try {
    for (const attachment of snapshot.attachments) {
      const objectKey = objectKeyForAttachment(attachment);
      if (!objectKey) {
        attachments.push(attachment);
        continue;
      }
      const newKey = await copyMediaObject(objectKey);
      if (!newKey) continue;
      copied.push(newKey);
      attachments.push({ ...attachment, url: `${base}/${newKey}` });
    }
  } catch (error) {
    await deleteMediaObjects(copied);
    if (error instanceof MediaUnavailableError) {
      throw new ForwardError(503, 'media_unavailable', 'cannot copy the attachments right now');
    }
    throw error;
  }
  if (snapshot.content.length === 0 && attachments.length === 0) {
    throw notForwardable('the message has nothing left to forward');
  }
  return { ...snapshot, attachments };
};

/** Borra las copias de un reenvío que no se usó (reintento ya procesado o envío fallido). */
export const discardForwardCopies = async (attachments: readonly MessageAttachment[]): Promise<void> => {
  await deleteMediaObjects(
    attachments.map(objectKeyForAttachment).filter((key): key is string => key !== null),
  );
};

/**
 * Valor de la columna `forwarded` (JSON). Un mensaje que no es reenvío va `unset`:
 * no deja tombstone, igual que attachments.
 */
export const forwardedColumn = (forwarded: ForwardedInfo | null | undefined): string | typeof types.unset =>
  forwarded ? JSON.stringify(forwarded) : types.unset;

/** Lee la columna `forwarded`. null, vacía o JSON corrupto → undefined (no es reenvío). */
export const forwardedFromColumn = (value: unknown): ForwardedInfo | undefined => {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || !('source' in parsed)) return undefined;
    const source = (parsed as { source: unknown }).source;
    return {
      source:
        typeof source === 'object' && source !== null && typeof (source as ForwardSource).channelId === 'string'
          ? (source as ForwardSource)
          : null,
    };
  } catch {
    return undefined;
  }
};
