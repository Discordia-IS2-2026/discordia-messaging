import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';

import {
  AttachmentError,
  isValidMessageContent,
  objectKeyForAttachment,
  parseAttachmentRefs,
  parseGifRef,
  resolveAttachments,
  resolveGif,
  type GifRef,
  type MessageAttachment,
} from '../data/attachments.js';
import { isChannelDeleted } from '../data/channels.js';
import {
  copyForwardAttachments,
  discardForwardCopies,
  ForwardError,
  loadForwardSource,
  parseForwardRef,
  type ForwardRef,
  type ForwardSnapshot,
} from '../data/forward.js';
import { recordActivityMessage } from '../data/activity.js';
import { purgeMessage } from '../data/purge.js';
import { addReaction, getReactions, removeReaction } from '../data/reactions.js';
import {
  InvalidCursorError,
  getChannelMessagesByIds,
  getMessages,
  getMessagesAround,
  type HistoryDirection,
} from '../data/history.js';
import {
  extractMentionedRoleIds,
  extractMentionedUserIds,
  extractMentionsEveryone,
} from '../data/mentions.js';
import {
  bucketForMessageId,
  createdAtForMessageId,
  deleteMessage,
  editMessage,
  ForbiddenMessageActionError,
  ForwardedNotEditableError,
  getMessageComponents,
  getMessageForReport,
  MessageDeletedError,
  PollNotEditableError,
  createSystemMessage,
  sendMessage,
  setMessageComponents,
  SystemMessageNotEditableError,
  type Message,
} from '../data/messages.js';
import {
  endPoll,
  InvalidPollError,
  InvalidVoteError,
  parsePollInput,
  PollEndedError,
  PollForbiddenError,
  PollNotFoundError,
  pollText,
  votePoll,
  type Poll,
  type PollInput,
} from '../data/polls.js';
import {
  listPins,
  PinLimitError,
  pinMessage,
  PinSystemMessageError,
  PinTargetNotFoundError,
  unpinMessage,
} from '../data/pins.js';
import { findBlockedWords } from '../data/word-filter.js';
import { InvalidComponentsError, parseComponentsInput, type MessageComponent } from '../data/components.js';
import { MAX_REACTION_EMOJI_LENGTH } from '../data/custom-emojis.js';
import { PremiumAuthorizationError } from '../infra/premium.js';
import {
  applyCustomEmojis,
  CustomEmojiLookupError,
  isReactionEmojiUsable,
} from '../infra/custom-emojis.js';
import { InvalidReplyTargetError, resolveReplyTarget, type ReplyReference } from '../data/replies.js';
import {
  canManageMessages,
  checkChannelMembership,
  requireMembership,
  timedOutUntilBlockingSend,
} from '../infra/membership.js';
import { deleteMediaObjects } from '../infra/media.js';
import { resolveMentions } from '../infra/mentions.js';
import { publishEvent } from '../infra/rabbitmq.js';
import type {
  MessageCreatedEventPayload,
  MessageDeletedEventPayload,
  MessageInteractionEventPayload,
  MessagePinnedEventPayload,
  MessageUnpinnedEventPayload,
  MessageUpdatedEventPayload,
  PollUpdatedEventPayload,
  ReactionEventPayload,
} from '../infra/rabbitmq.js';
import { loggerFor } from '../logging/logger.js';
import { TIMEUUID_RE, UUID_RE } from '../validation.js';
import { createDirectRouter } from './direct.js';
import { createActivityRouter } from './activity.js';
import { createGifsRouter } from './gifs.js';
import { createMediaGalleryRouter } from './media-gallery.js';
import { createSearchRouter } from './search.js';
import { scheduleChannelEmbeds } from '../jobs/link-embeds.js';

const logger = loggerFor('http');

// TODO(duo-1/JWT): placeholder de autenticación. Reemplazar por el authorId
// derivado de un JWT verificado (gateway / discordia-users) cuando esa
// integración esté lista. Hoy confía en que quien llama manda este header.
const AUTHOR_ID_HEADER = 'x-user-id';
/** Lo pone el gateway (a partir del claim `bot` del JWT) y pisa el del cliente. */
const BOT_HEADER = 'x-user-bot';

/** La request viene de una cuenta de servicio (un bot): puede poner botones. */
const isBotRequest = (req: Request): boolean => req.header(BOT_HEADER) === 'true';

interface ErrorBody {
  error: { message: string; code: string; words?: string[]; until?: string };
}

const sendError = (
  res: Response,
  status: number,
  code: string,
  message: string,
  details: { words?: string[] } = {},
): void => {
  const body: ErrorBody = { error: { message, code, ...details } };
  res.status(status).json(body);
};

const BLOCKED_WORDS_MESSAGE = 'message contains words blocked in this server';

/**
 * Filtro de palabras prohibidas (CA1): si el content tiene alguna, responde 422
 * `blocked_words` con las palabras que chocaron y devuelve true. El handler corta
 * antes de persistir, publicar eventos o registrar actividad.
 */
const rejectBlockedWords = (
  res: Response,
  content: string,
  blockedWords: readonly string[] | undefined,
): boolean => {
  const words = findBlockedWords(content, blockedWords ?? []);
  if (words.length === 0) return false;
  sendError(res, 422, 'blocked_words', BLOCKED_WORDS_MESSAGE, { words });
  return true;
};

/**
 * Aislamiento temporal (servers lo informa con timedOutUntil y sin SEND_MESSAGES):
 * 403 con un código propio y el fin del aislamiento, para que el cliente muestre
 * "Aislado hasta HH:MM". Nunca 401: los clientes lo tratan como sesión vencida.
 */
export const MEMBER_TIMED_OUT = 'member_timed_out';

const sendMemberTimedOut = (res: Response, until: string): void => {
  const body: ErrorBody = {
    error: { code: MEMBER_TIMED_OUT, message: `member is timed out until ${until}`, until },
  };
  res.status(403).json(body);
};

const extractAuthorId = (req: Request): string | undefined => {
  const header = req.header(AUTHOR_ID_HEADER);
  return typeof header === 'string' && header.length > 0 ? header : undefined;
};

/**
 * serverId del chequeo de membresía, para los eventos de mensajes. Si servers
 * no lo devolvió (o SKIP_MEMBERSHIP_CHECK), el campo no va en el evento.
 */
const serverIdField = (serverId: string | undefined): { serverId?: string } =>
  serverId ? { serverId } : {};

/**
 * Chequeo posterior a una escritura. El chequeo de deleted_channels del inicio
 * del request no alcanza: si el canal se borra entre ese chequeo y la escritura,
 * el mensaje (o un UPDATE, que en Cassandra crea la fila si no existe) quedaría
 * después de la purga. Como el consumidor de channel.deleted marca el canal ANTES
 * de purgar, cualquier escritura queda cubierta: o la purga ya la ve, o este
 * chequeo ve la marca y la deshace. true = se deshizo y el request responde 404.
 */
const discardIfChannelDeleted = async (channelId: string, messageId: string): Promise<boolean> => {
  if (!(await isChannelDeleted(channelId))) return false;
  await purgeMessage(channelId, bucketForMessageId(messageId), messageId);
  logger.info({ channelId, messageId }, 'write raced a channel deletion; message purged');
  return true;
};

const isValidContent = (content: unknown): content is string =>
  typeof content === 'string' && content.length >= 1 && content.length <= 2000;

// Hasta 80: entra un emoji personalizado `<a:nombre:id>` (73 como máximo).
const isValidEmoji = (emoji: unknown): emoji is string =>
  typeof emoji === 'string' && emoji.length >= 1 && emoji.length <= MAX_REACTION_EMOJI_LENGTH;

const sendEmojiLookupUnavailable = (res: Response): void =>
  sendError(res, 503, 'emoji_lookup_unavailable', 'custom emojis cannot be validated right now');

const requestLogger = (req: Request, res: Response, next: NextFunction): void => {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    logger.info(
      {
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        durationMs,
      },
      'request completed',
    );
  });
  next();
};

type ChannelParams = { channelId: string };
type MessageParams = { channelId: string; messageId: string };
type HistoryQuery = Record<string, string | undefined>;

export const createApp = (): Express => {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());
  app.use(requestLogger);
  app.use(createActivityRouter());
  app.use(createDirectRouter());
  app.use(createSearchRouter());
  app.use(createMediaGalleryRouter());
  app.use(createGifsRouter());

  app.post('/channels/:channelId/messages', async (req: Request<ChannelParams>, res: Response) => {
    const { channelId } = req.params;
    const authorId = extractAuthorId(req);
    if (!authorId) {
      sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
      return;
    }
    if (!UUID_RE.test(channelId)) {
      sendError(res, 400, 'invalid_channel_id', 'channelId must be a uuid');
      return;
    }

    const {
      clientMsgId,
      replyToMessageId,
      mentionReplied,
      attachments,
      gif: rawGif,
      poll: rawPoll,
      forward: rawForward,
      components: rawComponents,
    } = req.body as {
      clientMsgId?: unknown;
      content?: unknown;
      replyToMessageId?: unknown;
      mentionReplied?: unknown;
      attachments?: unknown;
      gif?: unknown;
      poll?: unknown;
      forward?: unknown;
      components?: unknown;
    };
    if (typeof clientMsgId !== 'string' || clientMsgId.length === 0) {
      sendError(res, 400, 'invalid_client_msg_id', 'clientMsgId is required');
      return;
    }
    // Reenviar: el texto y los adjuntos salen del original (después de la
    // membresía); el pedido no trae contenido propio.
    let forwardRef: ForwardRef | null;
    try {
      const ownContent = (req.body as { content?: unknown }).content;
      forwardRef = parseForwardRef(
        rawForward,
        (ownContent !== undefined && ownContent !== null && ownContent !== '') ||
          (Array.isArray(attachments) && attachments.length > 0) ||
          (rawGif !== undefined && rawGif !== null) ||
          (rawPoll !== undefined && rawPoll !== null) ||
          (replyToMessageId !== undefined && replyToMessageId !== null),
      );
    } catch (forwardError) {
      if (!(forwardError instanceof ForwardError)) throw forwardError;
      sendError(res, forwardError.status, forwardError.code, forwardError.message);
      return;
    }
    // Encuesta: el mensaje no lleva texto propio; content es la pregunta (así la
    // ven la búsqueda, las notificaciones y los clientes viejos).
    let poll: PollInput | null = null;
    if (rawPoll !== undefined && rawPoll !== null) {
      try {
        poll = parsePollInput(rawPoll);
      } catch (pollError) {
        if (!(pollError instanceof InvalidPollError)) throw pollError;
        sendError(res, 400, 'invalid_poll', pollError.message);
        return;
      }
      if (replyToMessageId !== undefined && replyToMessageId !== null) {
        sendError(res, 400, 'invalid_poll', 'a poll cannot reply to another message');
        return;
      }
      // Como en Discord, una encuesta no lleva archivos.
      if (Array.isArray(attachments) && attachments.length > 0) {
        sendError(res, 400, 'invalid_poll', 'a poll cannot have attachments');
        return;
      }
      if (rawGif !== undefined && rawGif !== null) {
        sendError(res, 400, 'invalid_poll', 'a poll cannot have a gif');
        return;
      }
    }
    const rawContent = poll ? poll.question : forwardRef ? '' : (req.body as { content?: unknown }).content;
    // Botones: solo un bot los pone, y no en encuestas ni reenvíos.
    let components: MessageComponent[] = [];
    if (rawComponents !== undefined && rawComponents !== null) {
      if (!isBotRequest(req)) {
        sendError(res, 403, 'components_bot_only', 'only bot accounts can send message components');
        return;
      }
      if (poll || forwardRef) {
        sendError(res, 400, 'invalid_components', 'polls and forwarded messages cannot have components');
        return;
      }
      try {
        components = parseComponentsInput(rawComponents);
      } catch (componentsError) {
        if (!(componentsError instanceof InvalidComponentsError)) throw componentsError;
        sendError(res, 400, 'invalid_components', componentsError.message);
        return;
      }
    }
    // Adjuntos: primero la forma (sin red). El texto puede quedar vacío si hay
    // al menos uno; el tipo y el tamaño reales se validan después contra media.
    // Un GIF cuenta como adjunto (el texto puede quedar vacío) y va sin archivos.
    let attachmentCount: number;
    let gifRef: GifRef | null;
    try {
      attachmentCount = parseAttachmentRefs(attachments).length;
      gifRef = parseGifRef(rawGif, attachmentCount);
    } catch (attachmentError) {
      if (attachmentError instanceof AttachmentError) {
        sendError(res, attachmentError.status, attachmentError.code, attachmentError.message);
        return;
      }
      throw attachmentError;
    }
    if (!isValidMessageContent(rawContent, attachmentCount + (gifRef ? 1 : 0) + (forwardRef ? 1 : 0))) {
      sendError(
        res,
        400,
        'invalid_content',
        'content must be between 1 and 2000 characters (or empty with attachments or a gif)',
      );
      return;
    }
    // Responder: replyToMessageId opcional (null = no es respuesta). mentionReplied
    // (default true, como Discord) menciona al autor del original.
    if (
      replyToMessageId !== undefined &&
      replyToMessageId !== null &&
      (typeof replyToMessageId !== 'string' || !TIMEUUID_RE.test(replyToMessageId))
    ) {
      sendError(res, 400, 'invalid_reply_to', 'replyToMessageId must be a message id');
      return;
    }
    if (mentionReplied !== undefined && typeof mentionReplied !== 'boolean') {
      sendError(res, 400, 'invalid_mention_replied', 'mentionReplied must be a boolean');
      return;
    }

    try {
      const isDeleted = await isChannelDeleted(channelId);
      if (isDeleted) {
        sendError(res, 404, 'channel_deleted', 'channel has been deleted');
        return;
      }

      const membership = await checkChannelMembership(authorId, channelId);
      if (
        !membership.allowed ||
        !membership.permissions?.includes('VIEW_CHANNEL') ||
        !membership.permissions?.includes('SEND_MESSAGES')
      ) {
        const timedOutUntil = timedOutUntilBlockingSend(membership);
        if (timedOutUntil && membership.permissions.includes('VIEW_CHANNEL')) {
          sendMemberTimedOut(res, timedOutUntil);
          return;
        }
        sendError(
          res,
          403,
          'forbidden',
          'VIEW_CHANNEL and SEND_MESSAGES are required to send channel messages',
        );
        return;
      }

      // El original se lee después de la membresía del destino: sin acceso al
      // canal destino no se revela nada del original.
      let forward: ForwardSnapshot | null = null;
      if (forwardRef) {
        try {
          forward = await loadForwardSource(forwardRef, authorId);
        } catch (forwardError) {
          if (!(forwardError instanceof ForwardError)) throw forwardError;
          sendError(res, forwardError.status, forwardError.code, forwardError.message);
          return;
        }
      }
      const content = forward ? forward.content : rawContent;

      // El filtro del servidor destino aplica también al texto reenviado.
      if (rejectBlockedWords(res, poll ? pollText(poll) : content, membership.blockedWords)) return;

      // Reenvíos son nuevos usos; las encuestas muestran texto plano.
      const finalContent =
        poll ? content : await applyCustomEmojis(content as string, authorId,
          { kind: 'channel', serverId: membership.serverId });

      // Los archivos se copian recién ahora, con todo lo demás validado.
      if (forward) {
        try {
          forward = await copyForwardAttachments(forward);
        } catch (forwardError) {
          if (!(forwardError instanceof ForwardError)) throw forwardError;
          sendError(res, forwardError.status, forwardError.code, forwardError.message);
          return;
        }
      }

      // El mensaje citado se valida después de la membresía: sin acceso al canal
      // no se revela si un id existe. Tiene que ser del mismo canal y no borrado.
      let replyTo: ReplyReference | null = null;
      if (typeof replyToMessageId === 'string') {
        try {
          replyTo = await resolveReplyTarget(channelId, replyToMessageId.toLowerCase());
        } catch (replyError) {
          if (replyError instanceof InvalidReplyTargetError) {
            sendError(
              res,
              400,
              'invalid_reply_to',
              'the replied message does not exist, was deleted or is in another channel',
            );
            return;
          }
          throw replyError;
        }
      }

      // Adjuntos contra el storage real, después de la membresía (sin acceso al
      // canal no se revela nada). CA2/CA3: formato o tamaño inválido → 422.
      let resolvedAttachments: MessageAttachment[] = [];
      if (attachmentCount > 0 || gifRef) {
        try {
          resolvedAttachments = gifRef ? [await resolveGif(gifRef)] : await resolveAttachments(attachments);
        } catch (attachmentError) {
          if (attachmentError instanceof AttachmentError) {
            sendError(res, attachmentError.status, attachmentError.code, attachmentError.message);
            return;
          }
          throw attachmentError;
        }
      }

      // Validación server-side de menciones (CA1 usuarios, CA2 roles, CA3
      // @everyone): el cliente no decide a quién menciona. Sin serverId (servers
      // sin actualizar o SKIP_MEMBERSHIP_CHECK) no hay contra qué validar, así
      // que quedan vacías. resolveMentions es fail-soft: nunca lanza.
      // Una encuesta no menciona a nadie (como en Discord).
      // Un reenvío tampoco: es una copia, no vuelve a avisar a los mencionados.
      const userCandidates = poll || forward ? [] : extractMentionedUserIds(content, authorId);
      // Responder con mención (default): el autor del original pasa por la misma
      // validación que una mención escrita (tiene que seguir siendo miembro).
      if (
        replyTo?.authorId &&
        mentionReplied !== false &&
        replyTo.authorId !== authorId.toLowerCase() &&
        !userCandidates.includes(replyTo.authorId)
      ) {
        userCandidates.push(replyTo.authorId);
      }
      const roleCandidates = poll || forward ? [] : extractMentionedRoleIds(content);
      const everyoneCandidate = poll || forward ? false : extractMentionsEveryone(content);
      const resolved =
        (userCandidates.length > 0 || roleCandidates.length > 0 || everyoneCandidate) &&
        membership.serverId
          ? await resolveMentions(membership.serverId, authorId, {
              userIds: userCandidates,
              roleIds: roleCandidates,
              everyone: everyoneCandidate,
            })
          : { userIds: [], roleIds: [], everyone: false };

      let sent: Awaited<ReturnType<typeof sendMessage>>;
      try {
        sent = await sendMessage({
          channelId,
          authorId,
          content: finalContent,
          clientMsgId,
          mentions: resolved.userIds,
          mentionedRoles: resolved.roleIds,
          mentionsEveryone: resolved.everyone,
          replyTo,
          poll,
          attachments: forward ? forward.attachments : resolvedAttachments,
          forwarded: forward?.forwarded ?? null,
          components,
        });
      } catch (failure) {
        if (forward) await discardForwardCopies(forward.attachments);
        throw failure;
      }
      const { message, wasReplayed } = sent;
      // Reintento de un reenvío ya procesado: las copias nuevas no se usaron.
      if (forward && wasReplayed) await discardForwardCopies(forward.attachments);

      if (await discardIfChannelDeleted(channelId, message.messageId)) {
        sendError(res, 404, 'channel_deleted', 'channel has been deleted');
        return;
      }

      if (membership.serverId) {
        await recordActivityMessage(membership.serverId, message.messageId, message.authorId);
      }

      if (!wasReplayed) {
        try {
          const payload: MessageCreatedEventPayload = {
            channelId: message.channelId,
            bucket: bucketForMessageId(message.messageId),
            messageId: message.messageId,
            authorId: message.authorId,
            content: message.content,
            mentions: message.mentions,
            mentionedRoles: message.mentionedRoles ?? [],
            mentionsEveryone: message.mentionsEveryone ?? false,
            replyTo: message.replyTo ?? null,
            poll: message.poll ?? null,
            attachments: message.attachments ?? [],
            ...(message.forwarded ? { forwarded: message.forwarded } : {}),
            ...(message.components ? { components: message.components } : {}),
            edited: message.edited,
            deleted: message.deleted,
            createdAt: message.createdAt,
            clientMsgId,
            ...serverIdField(membership.serverId),
            ...(membership.parentChannelId ? { parentChannelId: membership.parentChannelId } : {}),
          };
          await publishEvent('message.created', payload);
        } catch (publishError) {
          // Cassandra ya persistió el mensaje (fuente de verdad); un fallo al
          // publicar (ej. RabbitMQ caído) NO debe tumbar la respuesta HTTP.
          logger.error(
            { err: publishError, channelId, messageId: message.messageId },
            'failed to publish message.created event',
          );
        }
        // Vista previa de los links: en segundo plano, llega por message.updated.
        void scheduleChannelEmbeds(message, membership.serverId);
      }

      res.status(wasReplayed ? 200 : 201).json(message);
    } catch (error) {
      if (error instanceof PremiumAuthorizationError) {
        sendError(res, error.status, error.code, error.message);
        return;
      }
      if (error instanceof CustomEmojiLookupError) {
        sendEmojiLookupUnavailable(res);
        return;
      }
      logger.error({ err: error, channelId, authorId }, 'sendMessage failed');
      sendError(res, 500, 'internal_error', 'unexpected error sending message');
    }
  });

  app.patch(
    '/channels/:channelId/messages/:messageId',
    async (req: Request<MessageParams>, res: Response) => {
      const { channelId, messageId } = req.params;
      const authorId = extractAuthorId(req);
      if (!authorId) {
        sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
        return;
      }
      if (!UUID_RE.test(channelId)) {
        sendError(res, 400, 'invalid_channel_id', 'channelId must be a uuid');
        return;
      }
      if (!UUID_RE.test(messageId)) {
        sendError(res, 400, 'invalid_message_id', 'messageId must be a uuid');
        return;
      }

      const { content } = req.body as { content?: unknown };
      if (!isValidContent(content)) {
        sendError(res, 400, 'invalid_content', 'content must be between 1 and 2000 characters');
        return;
      }

      try {
        const isDeleted = await isChannelDeleted(channelId);
        if (isDeleted) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        const membership = await checkChannelMembership(authorId, channelId);
        if (!membership.allowed) {
          sendError(
            res,
            403,
            'forbidden',
            `user ${authorId} is not a member of channel ${channelId}`,
          );
          return;
        }
        // Editar suma contenido: un miembro aislado no puede. Sin aislamiento se
        // conserva el comportamiento previo (solo membresía + autoría).
        const timedOutUntil = timedOutUntilBlockingSend(membership);
        if (timedOutUntil) {
          sendMemberTimedOut(res, timedOutUntil);
          return;
        }

        // Editar no puede colar una palabra prohibida en un mensaje ya enviado.
        if (rejectBlockedWords(res, content, membership.blockedWords)) return;

        const updated = await editMessage({
          channelId,
          messageId,
          authorId,
          newContent: content,
          authorizeContent: (next, previous) => applyCustomEmojis(next, authorId,
            { kind: 'channel', serverId: membership.serverId }, previous),
        });
        if (!updated) {
          sendError(res, 404, 'not_found', 'message not found');
          return;
        }
        if (await discardIfChannelDeleted(channelId, messageId)) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        try {
          const payload: MessageUpdatedEventPayload = {
            channelId: updated.channelId,
            bucket: bucketForMessageId(updated.messageId),
            messageId: updated.messageId,
            authorId: updated.authorId,
            content: updated.content,
            edited: updated.edited,
            deleted: updated.deleted,
            createdAt: updated.createdAt,
            ...serverIdField(membership.serverId),
          };
          await publishEvent('message.updated', payload);
        } catch (publishError) {
          // Ídem sendMessage: el edit ya está en Cassandra, no rompemos el 200.
          logger.error(
            { err: publishError, channelId, messageId },
            'failed to publish message.updated event',
          );
        }
        // El texto cambió: las vistas previas se recalculan (y se borran si no hay links).
        void scheduleChannelEmbeds(updated, membership.serverId);

        res.status(200).json(updated);
      } catch (error) {
        if (error instanceof PremiumAuthorizationError) {
          sendError(res, error.status, error.code, error.message);
          return;
        }
        if (error instanceof CustomEmojiLookupError) {
          sendEmojiLookupUnavailable(res);
          return;
        }
        if (error instanceof PollNotEditableError) {
          sendError(res, 400, 'poll_not_editable', error.message);
          return;
        }
        if (error instanceof SystemMessageNotEditableError) {
          sendError(res, 400, 'system_message_not_editable', error.message);
          return;
        }
        if (error instanceof ForwardedNotEditableError) {
          sendError(res, 400, 'forwarded_message_not_editable', error.message);
          return;
        }
        if (error instanceof ForbiddenMessageActionError) {
          sendError(res, 403, 'forbidden', error.message);
          return;
        }
        logger.error({ err: error, channelId, messageId, authorId }, 'editMessage failed');
        sendError(res, 500, 'internal_error', 'unexpected error editing message');
      }
    },
  );

  /** Valida los ids de una ruta de mensaje; si no son válidos ya respondió 400. */
  const validMessageRoute = (req: Request<MessageParams>, res: Response): string | null => {
    const userId = extractAuthorId(req);
    if (!userId) {
      sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
      return null;
    }
    if (!UUID_RE.test(req.params.channelId)) {
      sendError(res, 400, 'invalid_channel_id', 'channelId must be a uuid');
      return null;
    }
    if (!TIMEUUID_RE.test(req.params.messageId)) {
      sendError(res, 400, 'invalid_message_id', 'messageId must be a message id');
      return null;
    }
    return userId;
  };

  /**
   * Cambia los botones de un mensaje propio (un bot). `{ components: [] }` los
   * saca: así el reproductor viejo deja de ser clickeable cuando cambia la
   * canción. No marca el mensaje como editado.
   */
  app.put(
    '/channels/:channelId/messages/:messageId/components',
    async (req: Request<MessageParams>, res: Response) => {
      const authorId = validMessageRoute(req, res);
      if (!authorId) return;
      const { channelId } = req.params;
      const messageId = req.params.messageId.toLowerCase();
      if (!isBotRequest(req)) {
        sendError(res, 403, 'components_bot_only', 'only bot accounts can change message components');
        return;
      }
      let components: MessageComponent[];
      try {
        components = parseComponentsInput((req.body as { components?: unknown } | undefined)?.components);
      } catch (componentsError) {
        if (!(componentsError instanceof InvalidComponentsError)) throw componentsError;
        sendError(res, 400, 'invalid_components', componentsError.message);
        return;
      }

      try {
        if (await isChannelDeleted(channelId)) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }
        const membership = await checkChannelMembership(authorId, channelId);
        if (!membership.allowed) {
          sendError(res, 403, 'forbidden', `user ${authorId} is not a member of channel ${channelId}`);
          return;
        }
        const updated = await setMessageComponents({ channelId, messageId, authorId, components });
        if (!updated) {
          sendError(res, 404, 'not_found', 'message not found');
          return;
        }

        try {
          const payload: MessageUpdatedEventPayload = {
            channelId,
            bucket: bucketForMessageId(messageId),
            messageId,
            authorId: updated.authorId,
            content: updated.content,
            edited: updated.edited,
            deleted: false,
            createdAt: createdAtForMessageId(messageId),
            components: updated.components,
            ...serverIdField(membership.serverId),
          };
          await publishEvent('message.updated', payload);
        } catch (publishError) {
          logger.error({ err: publishError, channelId, messageId }, 'failed to publish message.updated event');
        }

        res.status(200).json({ channelId, messageId, components: updated.components });
      } catch (error) {
        if (error instanceof MessageDeletedError) {
          sendError(res, 404, 'not_found', 'message not found or deleted');
          return;
        }
        if (error instanceof ForbiddenMessageActionError) {
          sendError(res, 403, 'forbidden', error.message);
          return;
        }
        logger.error({ err: error, channelId, messageId }, 'setMessageComponents failed');
        sendError(res, 500, 'internal_error', 'unexpected error updating components');
      }
    },
  );

  /**
   * Tocar un botón de un mensaje: publica `message.interaction` para el bot que
   * lo puso (202, no espera su respuesta). Hace falta ver el canal, y un miembro
   * aislado no puede (como enviar).
   */
  app.post(
    '/channels/:channelId/messages/:messageId/interactions',
    async (req: Request<MessageParams>, res: Response) => {
      const userId = validMessageRoute(req, res);
      if (!userId) return;
      const { channelId } = req.params;
      const messageId = req.params.messageId.toLowerCase();
      const { componentId } = (req.body ?? {}) as { componentId?: unknown };
      if (typeof componentId !== 'string' || componentId.length === 0 || componentId.length > 64) {
        sendError(res, 400, 'invalid_component_id', 'componentId is required');
        return;
      }

      try {
        if (await isChannelDeleted(channelId)) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }
        const membership = await checkChannelMembership(userId, channelId);
        if (!membership.allowed || !membership.permissions?.includes('VIEW_CHANNEL')) {
          sendError(res, 403, 'forbidden', `user ${userId} cannot view channel ${channelId}`);
          return;
        }
        const timedOutUntil = timedOutUntilBlockingSend(membership);
        if (timedOutUntil) {
          sendMemberTimedOut(res, timedOutUntil);
          return;
        }
        const message = await getMessageComponents(channelId, messageId);
        if (!message || !message.components.some((component) => component.id === componentId)) {
          sendError(res, 404, 'component_not_found', 'message or component not found');
          return;
        }

        const payload: MessageInteractionEventPayload = {
          channelId,
          messageId,
          messageAuthorId: message.authorId,
          componentId,
          userId,
          createdAt: new Date().toISOString(),
          ...serverIdField(membership.serverId),
        };
        try {
          await publishEvent('message.interaction', payload);
        } catch (publishError) {
          logger.error({ err: publishError, channelId, messageId }, 'failed to publish message.interaction');
          sendError(res, 503, 'interaction_unavailable', 'could not deliver the interaction, try again');
          return;
        }
        res.status(202).json({ channelId, messageId, componentId });
      } catch (error) {
        logger.error({ err: error, channelId, messageId }, 'message interaction failed');
        sendError(res, 500, 'internal_error', 'unexpected error handling the interaction');
      }
    },
  );

  app.delete(
    '/channels/:channelId/messages/:messageId',
    async (req: Request<MessageParams>, res: Response) => {
      const { channelId, messageId } = req.params;
      const userId = extractAuthorId(req);
      if (!userId) {
        sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
        return;
      }
      if (!UUID_RE.test(channelId)) {
        sendError(res, 400, 'invalid_channel_id', 'channelId must be a uuid');
        return;
      }
      if (!UUID_RE.test(messageId)) {
        sendError(res, 400, 'invalid_message_id', 'messageId must be a uuid');
        return;
      }

      try {
        const isDeleted = await isChannelDeleted(channelId);
        if (isDeleted) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        const membership = await checkChannelMembership(userId, channelId);
        if (!membership.allowed) {
          sendError(
            res,
            403,
            'forbidden',
            `user ${userId} is not a member of channel ${channelId}`,
          );
          return;
        }

        const result = await deleteMessage({
          channelId,
          messageId,
          userId,
          canManageMessages: canManageMessages(membership),
        });
        if (!result) {
          sendError(res, 404, 'not_found', 'message not found');
          return;
        }
        if (await discardIfChannelDeleted(channelId, messageId)) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        // Un mensaje borrado no muestra sus adjuntos: sus archivos tampoco
        // tienen que quedar accesibles por URL (best effort, nunca falla el 204).
        await deleteMediaObjects(
          result.attachments
            .map(objectKeyForAttachment)
            .filter((key): key is string => key !== null),
        );

        try {
          const payload: MessageDeletedEventPayload = {
            channelId: result.channelId,
            bucket: bucketForMessageId(messageId),
            messageId,
            authorId: result.authorId,
            deletedBy: result.deletedBy,
            byModerator: result.deletedBy !== result.authorId,
            // El texto borrado no sale del servicio: este evento llega a todo el canal.
            content: '',
            edited: result.edited,
            deleted: true,
            createdAt: createdAtForMessageId(messageId),
            ...serverIdField(membership.serverId),
          };
          await publishEvent('message.deleted', payload);
        } catch (publishError) {
          // Ídem: el soft delete ya está en Cassandra, no rompemos el 204.
          logger.error(
            { err: publishError, channelId, messageId },
            'failed to publish message.deleted event',
          );
        }

        // Un mensaje borrado deja de estar fijado (best effort, nunca falla el 204).
        try {
          if (await unpinMessage(channelId, messageId.toLowerCase())) {
            const payload: MessageUnpinnedEventPayload = {
              channelId,
              messageId: messageId.toLowerCase(),
              userId,
              ...serverIdField(membership.serverId),
            };
            await publishEvent('message.unpinned', payload);
          }
        } catch (unpinError) {
          logger.error({ err: unpinError, channelId, messageId }, 'failed to unpin deleted message');
        }

        res.status(204).send();
      } catch (error) {
        if (error instanceof ForbiddenMessageActionError) {
          sendError(res, 403, 'forbidden', error.message);
          return;
        }
        logger.error({ err: error, channelId, messageId, userId }, 'deleteMessage failed');
        sendError(res, 500, 'internal_error', 'unexpected error deleting message');
      }
    },
  );

  app.get(
    '/channels/:channelId/messages',
    async (req: Request<ChannelParams, unknown, unknown, HistoryQuery>, res: Response) => {
      const { channelId } = req.params;
      const authorId = extractAuthorId(req);
      if (!authorId) {
        sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
        return;
      }
      if (!UUID_RE.test(channelId)) {
        sendError(res, 400, 'invalid_channel_id', 'channelId must be a uuid');
        return;
      }

      let limit = 50;
      const rawLimit = req.query.limit;
      if (rawLimit !== undefined) {
        limit = Number.parseInt(rawLimit, 10);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          sendError(res, 400, 'invalid_limit', 'limit must be an integer between 1 and 100');
          return;
        }
      }

      let direction: HistoryDirection = 'before';
      const rawDirection = req.query.direction;
      if (rawDirection !== undefined) {
        if (rawDirection !== 'before' && rawDirection !== 'after') {
          sendError(res, 400, 'invalid_direction', "direction must be 'before' or 'after'");
          return;
        }
        direction = rawDirection;
      }

      try {
        const isDeleted = await isChannelDeleted(channelId);
        if (isDeleted) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        const isMember = await requireMembership(authorId, channelId);
        if (!isMember) {
          sendError(
            res,
            403,
            'forbidden',
            `user ${authorId} is not a member of channel ${channelId}`,
          );
          return;
        }

        const around = req.query.around;
        if (around !== undefined && (typeof around !== 'string' || !around || req.query.cursor !== undefined || req.query.direction !== undefined)) {
          sendError(res, 400, 'invalid_around', 'around must be a message id without cursor or direction');
          return;
        }
        const page = around
          ? await getMessagesAround(channelId, around)
          : await getMessages({
              channelId,
              cursor: req.query.cursor ?? null,
              direction,
              limit,
            });
        if (!page) {
          sendError(res, 404, 'message_not_found', 'message not found in this channel');
          return;
        }
        res.status(200).json(page);
      } catch (error) {
        if (error instanceof InvalidCursorError) {
          sendError(res, 400, 'invalid_cursor', error.message);
          return;
        }
        logger.error({ err: error, channelId, authorId }, 'getMessages failed');
        sendError(res, 500, 'internal_error', 'unexpected error fetching messages');
      }
    },
  );

  /**
   * Votar, quitar el voto o terminar una encuesta. Mismo control que reaccionar:
   * miembro del canal y sin aislamiento (salvo quitar el voto propio).
   */
  const pollAction =
    (
      action: 'vote' | 'unvote' | 'end',
      run: (input: { channelId: string; messageId: string; userId: string; body: unknown }) => Promise<Poll>,
    ) =>
    async (req: Request<MessageParams>, res: Response): Promise<void> => {
      const { channelId, messageId } = req.params;
      const userId = extractAuthorId(req);
      if (!userId) {
        sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
        return;
      }
      if (!UUID_RE.test(channelId)) {
        sendError(res, 400, 'invalid_channel_id', 'channelId must be a uuid');
        return;
      }
      if (!TIMEUUID_RE.test(messageId)) {
        sendError(res, 400, 'invalid_message_id', 'messageId must be a message id');
        return;
      }

      try {
        if (await isChannelDeleted(channelId)) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }
        const membership = await checkChannelMembership(userId, channelId);
        if (!membership.allowed) {
          sendError(res, 403, 'forbidden', `user ${userId} is not a member of channel ${channelId}`);
          return;
        }
        const timedOutUntil = action === 'unvote' ? null : timedOutUntilBlockingSend(membership);
        if (timedOutUntil) {
          sendMemberTimedOut(res, timedOutUntil);
          return;
        }

        const poll = await run({ channelId, messageId: messageId.toLowerCase(), userId, body: req.body });
        if (await discardIfChannelDeleted(channelId, messageId)) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        try {
          const payload: PollUpdatedEventPayload = {
            channelId,
            messageId: messageId.toLowerCase(),
            userId,
            poll,
            ...serverIdField(membership.serverId),
          };
          await publishEvent('poll.updated', payload);
        } catch (publishError) {
          logger.error({ err: publishError, channelId, messageId }, 'failed to publish poll.updated');
        }

        res.status(200).json({ channelId, messageId: messageId.toLowerCase(), poll });
      } catch (error) {
        if (error instanceof PollNotFoundError) {
          sendError(res, 404, 'not_found', 'poll not found or deleted');
          return;
        }
        if (error instanceof PollEndedError) {
          sendError(res, 409, 'poll_ended', error.message);
          return;
        }
        if (error instanceof PollForbiddenError) {
          sendError(res, 403, 'forbidden', error.message);
          return;
        }
        if (error instanceof InvalidVoteError) {
          sendError(res, 400, 'invalid_answers', error.message);
          return;
        }
        logger.error({ err: error, channelId, messageId, action }, 'poll action failed');
        sendError(res, 500, 'internal_error', 'unexpected error updating poll');
      }
    };

  const parseAnswerIds = (body: unknown): number[] => {
    const { answerIds } = (body ?? {}) as { answerIds?: unknown };
    if (
      !Array.isArray(answerIds) ||
      answerIds.length === 0 ||
      !answerIds.every((answerId) => Number.isInteger(answerId))
    ) {
      throw new InvalidVoteError('answerIds must be a non-empty array of answer ids');
    }
    return answerIds as number[];
  };

  app.put(
    '/channels/:channelId/messages/:messageId/poll/votes',
    pollAction('vote', ({ body, ...target }) => votePoll({ ...target, answerIds: parseAnswerIds(body) })),
  );

  app.delete(
    '/channels/:channelId/messages/:messageId/poll/votes',
    pollAction('unvote', (target) => votePoll({ ...target, answerIds: [] })),
  );

  app.post(
    '/channels/:channelId/messages/:messageId/poll/end',
    pollAction('end', (target) => endPoll(target)),
  );

  /**
   * Mensajes fijados del canal (como en Discord), del fijado más reciente al más
   * viejo. Basta con ser miembro: cualquiera que lee el canal ve sus fijados.
   */
  app.get('/channels/:channelId/pins', async (req: Request<ChannelParams>, res: Response) => {
    const { channelId } = req.params;
    const userId = extractAuthorId(req);
    if (!userId) {
      sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
      return;
    }
    if (!UUID_RE.test(channelId)) {
      sendError(res, 400, 'invalid_channel_id', 'channelId must be a uuid');
      return;
    }

    try {
      if (await isChannelDeleted(channelId)) {
        sendError(res, 404, 'channel_deleted', 'channel has been deleted');
        return;
      }
      if (!(await checkChannelMembership(userId, channelId)).allowed) {
        sendError(res, 403, 'forbidden', `user ${userId} is not a member of channel ${channelId}`);
        return;
      }

      const pins = await listPins(channelId);
      const messages = new Map(
        (await getChannelMessagesByIds(channelId, pins.map((pin) => pin.messageId))).map(
          (message) => [message.messageId.toLowerCase(), message],
        ),
      );
      // Un fijado cuyo mensaje ya no está (o se borró) no se muestra.
      const items = pins.flatMap((pin) => {
        const message = messages.get(pin.messageId.toLowerCase());
        return message && !message.deleted ? [{ ...pin, message }] : [];
      });
      res.status(200).json({ channelId, items });
    } catch (error) {
      logger.error({ err: error, channelId }, 'listPins failed');
      sendError(res, 500, 'internal_error', 'unexpected error fetching pinned messages');
    }
  });

  /**
   * Fijar (PUT) o desfijar (DELETE) un mensaje del canal. Requiere PIN_MESSAGES
   * (lo calcula servers: owner/ADMINISTRATOR siempre, el resto por default, rol u
   * override del canal). Un miembro aislado no lo tiene: 403 member_timed_out.
   */
  const pinAction =
    (action: 'pin' | 'unpin') =>
    async (req: Request<MessageParams>, res: Response): Promise<void> => {
      const { channelId } = req.params;
      const userId = extractAuthorId(req);
      if (!userId) {
        sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
        return;
      }
      if (!UUID_RE.test(channelId)) {
        sendError(res, 400, 'invalid_channel_id', 'channelId must be a uuid');
        return;
      }
      if (!TIMEUUID_RE.test(req.params.messageId)) {
        sendError(res, 400, 'invalid_message_id', 'messageId must be a message id');
        return;
      }
      const messageId = req.params.messageId.toLowerCase();

      try {
        if (await isChannelDeleted(channelId)) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }
        const membership = await checkChannelMembership(userId, channelId);
        if (!membership.allowed) {
          sendError(res, 403, 'forbidden', `user ${userId} is not a member of channel ${channelId}`);
          return;
        }
        if (!membership.permissions.includes('PIN_MESSAGES')) {
          if (membership.timedOutUntil) {
            sendMemberTimedOut(res, membership.timedOutUntil);
            return;
          }
          sendError(res, 403, 'missing_permission', 'PIN_MESSAGES is required to pin messages');
          return;
        }

        if (action === 'unpin') {
          const removed = await unpinMessage(channelId, messageId);
          if (removed) {
            try {
              const payload: MessageUnpinnedEventPayload = {
                channelId,
                messageId,
                userId,
                ...serverIdField(membership.serverId),
              };
              await publishEvent('message.unpinned', payload);
            } catch (publishError) {
              logger.error({ err: publishError, channelId, messageId }, 'failed to publish message.unpinned');
            }
          }
          res.status(204).send();
          return;
        }

        const { pin, created } = await pinMessage({ channelId, messageId, userId });
        if (await isChannelDeleted(channelId)) {
          // El canal se borró mientras tanto: la purga ya pasó o va a borrar la partición.
          await unpinMessage(channelId, messageId);
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }
        const [message] = await getChannelMessagesByIds(channelId, [messageId]);
        if (!message) {
          sendError(res, 404, 'not_found', 'message not found or deleted');
          return;
        }
        // Como en Discord, fijar deja el aviso "X fijó un mensaje" en el canal.
        let systemMessage: Message | null = null;
        if (created) {
          try {
            systemMessage = await createSystemMessage({
              channelId,
              authorId: userId,
              system: { type: 'pin', pinnedMessageId: messageId },
            });
          } catch (systemError) {
            // El fijado ya está guardado: sin aviso, pero no se rompe la respuesta.
            logger.error({ err: systemError, channelId, messageId }, 'failed to create pin notice');
          }
          try {
            const payload: MessagePinnedEventPayload = {
              channelId,
              messageId,
              userId,
              pinnedAt: pin.pinnedAt,
              message,
              systemMessage,
              ...serverIdField(membership.serverId),
            };
            await publishEvent('message.pinned', payload);
          } catch (publishError) {
            logger.error({ err: publishError, channelId, messageId }, 'failed to publish message.pinned');
          }
        }
        res.status(created ? 201 : 200).json({ channelId, ...pin, message, systemMessage });
      } catch (error) {
        if (error instanceof PinTargetNotFoundError) {
          sendError(res, 404, 'not_found', 'message not found or deleted');
          return;
        }
        if (error instanceof PinLimitError) {
          sendError(res, 409, 'pin_limit_reached', error.message);
          return;
        }
        if (error instanceof PinSystemMessageError) {
          sendError(res, 400, 'system_message_not_pinnable', error.message);
          return;
        }
        logger.error({ err: error, channelId, messageId, action }, 'pin action failed');
        sendError(res, 500, 'internal_error', 'unexpected error updating pinned messages');
      }
    };

  app.put('/channels/:channelId/pins/:messageId', pinAction('pin'));
  app.delete('/channels/:channelId/pins/:messageId', pinAction('unpin'));

  app.put(
    '/channels/:channelId/messages/:messageId/reactions/:emoji',
    async (req: Request<MessageParams & { emoji: string }>, res: Response) => {
      const { channelId, messageId, emoji } = req.params;
      const userId = extractAuthorId(req);
      if (!userId) {
        sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
        return;
      }
      if (!isValidEmoji(emoji)) {
        sendError(res, 400, 'invalid_emoji', 'emoji must be a non-empty emoji string');
        return;
      }

      try {
        const isDeleted = await isChannelDeleted(channelId);
        if (isDeleted) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        // checkChannelMembership (no requireMembership) para conocer el aislamiento.
        const membership = await checkChannelMembership(userId, channelId);
        if (!membership.allowed) {
          sendError(
            res,
            403,
            'forbidden',
            `user ${userId} is not a member of channel ${channelId}`,
          );
          return;
        }
        // Reaccionar suma contenido: un miembro aislado no puede. Quitar su propia
        // reacción (DELETE) sigue permitido.
        const timedOutUntil = timedOutUntilBlockingSend(membership);
        if (timedOutUntil) {
          sendMemberTimedOut(res, timedOutUntil);
          return;
        }

        // CA3: un emoji personalizado eliminado ya no sirve para reacciones nuevas.
        // Quitar una reacción vieja (DELETE) sigue andando.
        if (!(await isReactionEmojiUsable(emoji, userId, { kind: 'channel', serverId: membership.serverId }))) {
          sendError(res, 422, 'unknown_emoji', 'this custom emoji is not available');
          return;
        }

        const result = await addReaction({
          channelId,
          messageId,
          userId,
          emoji,
        });
        if (!result) {
          sendError(res, 404, 'not_found', 'message not found or deleted');
          return;
        }
        if (await discardIfChannelDeleted(channelId, messageId)) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        if (result.added) {
          try {
            const payload: ReactionEventPayload = {
              channelId,
              messageId,
              userId,
              emoji,
            };
            await publishEvent('reaction.added', payload);
          } catch (publishError) {
            logger.error(
              { err: publishError, channelId, messageId },
              'failed to publish reaction.added',
            );
          }
        }

        res.status(result.added ? 201 : 200).send();
      } catch (error) {
        if (error instanceof PremiumAuthorizationError) {
          sendError(res, error.status, error.code, error.message);
          return;
        }
        if (error instanceof CustomEmojiLookupError) {
          sendEmojiLookupUnavailable(res);
          return;
        }
        logger.error({ err: error, channelId, messageId }, 'addReaction failed');
        sendError(res, 500, 'internal_error', 'unexpected error adding reaction');
      }
    },
  );

  app.delete(
    '/channels/:channelId/messages/:messageId/reactions/:emoji',
    async (req: Request<MessageParams & { emoji: string }>, res: Response) => {
      const { channelId, messageId, emoji } = req.params;
      const userId = extractAuthorId(req);
      if (!userId) {
        sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
        return;
      }
      if (!isValidEmoji(emoji)) {
        sendError(res, 400, 'invalid_emoji', 'emoji must be a non-empty emoji string');
        return;
      }

      try {
        const isDeleted = await isChannelDeleted(channelId);
        if (isDeleted) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        const isMember = await requireMembership(userId, channelId);
        if (!isMember) {
          sendError(
            res,
            403,
            'forbidden',
            `user ${userId} is not a member of channel ${channelId}`,
          );
          return;
        }

        const result = await removeReaction({
          channelId,
          messageId,
          userId,
          emoji,
        });
        if (!result) {
          sendError(res, 404, 'not_found', 'message not found or deleted');
          return;
        }

        if (result.removed) {
          try {
            const payload: ReactionEventPayload = {
              channelId,
              messageId,
              userId,
              emoji,
            };
            await publishEvent('reaction.removed', payload);
          } catch (publishError) {
            logger.error(
              { err: publishError, channelId, messageId },
              'failed to publish reaction.removed',
            );
          }
        }

        res.status(204).send();
      } catch (error) {
        logger.error({ err: error, channelId, messageId }, 'removeReaction failed');
        sendError(res, 500, 'internal_error', 'unexpected error removing reaction');
      }
    },
  );

  app.get(
    '/messages/:messageId/reactions',
    async (req: Request<{ messageId: string }>, res: Response) => {
      const { messageId } = req.params;
      const userId = extractAuthorId(req);
      if (!userId) {
        sendError(res, 400, 'missing_author', `missing ${AUTHOR_ID_HEADER} header`);
        return;
      }

      try {
        const reactionSummary = await getReactions(messageId);
        if (!reactionSummary) {
          sendError(res, 404, 'not_found', 'message not found or deleted');
          return;
        }

        const isDeleted = await isChannelDeleted(reactionSummary.channelId);
        if (isDeleted) {
          sendError(res, 404, 'channel_deleted', 'channel has been deleted');
          return;
        }

        const isMember = await requireMembership(userId, reactionSummary.channelId);
        if (!isMember) {
          sendError(
            res,
            403,
            'forbidden',
            `user ${userId} is not a member of channel ${reactionSummary.channelId}`,
          );
          return;
        }

        res.status(200).json({
          channelId: reactionSummary.channelId,
          reactions: reactionSummary.reactions,
        });
      } catch (error) {
        logger.error({ err: error, messageId }, 'getReactions failed');
        sendError(res, 500, 'internal_error', 'unexpected error fetching reactions');
      }
    },
  );

  // Interno (servers, al reportar un mensaje): el gateway no expone /internal. Si
  // INTERNAL_SERVICE_TOKEN está definido exige x-internal-token, igual que servers.
  app.get(
    '/internal/messages/:messageId',
    async (req: Request<{ messageId: string }>, res: Response) => {
      const internalToken = process.env.INTERNAL_SERVICE_TOKEN;
      if (internalToken && req.header('x-internal-token') !== internalToken) {
        sendError(res, 401, 'unauthorized', 'a valid x-internal-token is required');
        return;
      }
      const { messageId } = req.params;
      if (!UUID_RE.test(messageId)) {
        sendError(res, 400, 'invalid_message_id', 'messageId must be a uuid');
        return;
      }

      try {
        const message = await getMessageForReport(messageId);
        if (!message || (await isChannelDeleted(message.channelId))) {
          sendError(res, 404, 'not_found', 'message not found or deleted');
          return;
        }
        res.status(200).json(message);
      } catch (error) {
        logger.error({ err: error, messageId }, 'getMessageForReport failed');
        sendError(res, 500, 'internal_error', 'unexpected error fetching message');
      }
    },
  );

  app.use((req: Request, res: Response) => {
    sendError(res, 404, 'not_found', 'route not found');
  });

  // Express identifica el error handler por su aridad (4 parámetros): _next
  // debe seguir declarado aunque no se use.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const isBodyParseError = err instanceof SyntaxError && 'body' in err;
    if (isBodyParseError) {
      sendError(res, 400, 'invalid_json', 'malformed JSON body');
      return;
    }
    logger.error({ err, method: req.method, path: req.path }, 'unhandled error');
    sendError(res, 500, 'internal_error', 'unexpected error');
  });

  return app;
};
