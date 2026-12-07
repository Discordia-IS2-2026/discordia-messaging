import { Router } from 'express';
import { MAX_REACTION_EMOJI_LENGTH } from '../data/custom-emojis.js';
import { applyCustomEmojis, CustomEmojiLookupError, isReactionEmojiUsable } from '../infra/custom-emojis.js';
import { PremiumAuthorizationError } from '../infra/premium.js';
import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

import { config } from '../config/index.js';
import {
  AttachmentError, isValidMessageContent, parseAttachmentRefs, parseGifRef, resolveAttachments, resolveGif,
} from '../data/attachments.js';
import {
  DirectError, changeDirectReaction, deleteDirectMessage, editDirectMessage,
  getDirectConversation, getDirectHistory, getDirectMessage, getDirectReactions,
  listDirectConversations, pinDirectMessage, sendDirectMessage, createDirectSystemMessage,
} from '../data/direct.js';
import { deleteDirectPin, listDirectPins } from '../data/direct-pins.js';
import {
  copyForwardAttachments, discardForwardCopies, ForwardError, loadForwardSource, parseForwardRef,
} from '../data/forward.js';
import type { DirectConversation, DirectMessage } from '../data/direct.js';
import { InvalidCursorError } from '../data/history.js';
import { isTokenRevoked } from '../infra/revocation.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';
import { publishDirectEvent } from '../events/direct.js';
import { isDirectBlocked, setDirectBlock } from '../data/direct-blocks.js';
import { scheduleDirectEmbeds } from '../jobs/link-embeds.js';

const logger = loggerFor('direct-http');
const TIMEUUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ error: { code, message } });

const authorize = async (req: Request, res: Response, next: NextFunction) => {
  const header = req.header('authorization');
  if (!header?.startsWith('Bearer ')) {
    fail(res, 401, 'unauthorized', 'an access token is required');
    return;
  }
  try {
    const payload = jwt.verify(header.slice(7), config.jwtSecret, { algorithms: ['HS256'] });
    if (typeof payload === 'string' || payload.type !== 'access' ||
        typeof payload.sub !== 'string' || !UUID_RE.test(payload.sub) ||
        await isTokenRevoked(payload.sub, payload.iat)) {
      fail(res, 401, 'unauthorized', 'invalid or revoked access token');
      return;
    }
    // Never take the author from a body, query or client-provided x-user-id.
    res.locals.directUserId = payload.sub.toLowerCase();
    next();
  } catch {
    fail(res, 401, 'unauthorized', 'invalid or expired access token');
  }
};

const validContent = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= 2000;

const parseLimit = (value: unknown): number => {
  if (value === undefined) return 50;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) {
    throw new DirectError(400, 'invalid_limit', 'limit must be an integer between 1 and 100');
  }
  return Number(value);
};

const recipientExists = async (recipientId: string, authorization: string) => {
  try {
    const url = new URL('/users', config.usersServiceUrl);
    url.searchParams.set('ids', recipientId);
    const response = await fetch(url, {
      headers: { authorization }, signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`users returned ${response.status}`);
    const users: unknown = await response.json();
    if (!Array.isArray(users)) throw new Error('invalid users response');
    if (!users.some((user: unknown) => typeof user === 'object' && user !== null &&
      'id' in user && typeof user.id === 'string' && user.id.toLowerCase() === recipientId)) {
      throw new DirectError(404, 'recipient_not_found', 'recipient does not exist');
    }
  } catch (error) {
    if (error instanceof DirectError) throw error;
    logger.warn({ err: error }, 'recipient lookup failed');
    throw new DirectError(503, 'users_unavailable', 'cannot validate the recipient right now');
  }
};

export const createDirectRouter = (): Router => {
  const router = Router();
  router.use(['/direct-messages', '/direct-conversations'], authorize);

  const blockPath = '/direct-messages/blocks/:userId';
  router.use(blockPath, (req, res, next) => {
    if (!UUID_RE.test(req.params.userId) || req.params.userId.toLowerCase() === res.locals.directUserId) {
      throw new DirectError(400, 'invalid_recipient', 'choose another user with a valid uuid');
    }
    res.locals.blockedUserId = req.params.userId.toLowerCase();
    next();
  });
  router.get(blockPath, async (_req, res) => {
    const [blocked, blockedByRecipient] = await Promise.all([
      isDirectBlocked(res.locals.directUserId, res.locals.blockedUserId),
      isDirectBlocked(res.locals.blockedUserId, res.locals.directUserId),
    ]);
    res.json({ blocked, canSend: !blocked && !blockedByRecipient });
  });
  router.put(blockPath, async (req, res) => {
    await recipientExists(res.locals.blockedUserId, req.header('authorization')!);
    await setDirectBlock(res.locals.directUserId, res.locals.blockedUserId, true);
    res.status(204).send();
  });
  router.delete(blockPath, async (_req, res) => {
    await setDirectBlock(res.locals.directUserId, res.locals.blockedUserId, false);
    res.status(204).send();
  });

  const send = async (req: Request, res: Response, conversation?: DirectConversation) => {
    const userId = res.locals.directUserId as string;
    const body = req.body as {
      recipientId?: unknown; content?: unknown; clientMsgId?: unknown; attachments?: unknown; gif?: unknown;
      forward?: unknown;
    } | undefined;
    const recipientId = conversation
      ? conversation.participantIds.find((id) => id !== userId)!
      : typeof body?.recipientId === 'string' ? body.recipientId.toLowerCase() : '';
    if (!UUID_RE.test(recipientId)) throw new DirectError(400, 'invalid_recipient', 'recipientId must be a uuid');
    if (recipientId === userId) throw new DirectError(400, 'invalid_recipient', 'choose another user');
    // Shape first (no network); the text may be empty only with attachments or a gif.
    // Reenviar: el texto y los adjuntos salen del original, el pedido no trae propios.
    const forwardRef = parseForwardRef(
      body?.forward,
      (body?.content !== undefined && body?.content !== null && body?.content !== '') ||
        (Array.isArray(body?.attachments) && body.attachments.length > 0) ||
        (body?.gif !== undefined && body?.gif !== null),
    );
    const attachmentCount = parseAttachmentRefs(body?.attachments).length;
    const gifRef = parseGifRef(body?.gif, attachmentCount);
    const ownContent = forwardRef ? '' : body?.content;
    if (!isValidMessageContent(ownContent, attachmentCount + (gifRef ? 1 : 0) + (forwardRef ? 1 : 0))) {
      throw new DirectError(
        400, 'invalid_content', 'content must have 1 to 2000 characters (or be empty with attachments or a gif)',
      );
    }
    if (typeof body?.clientMsgId !== 'string' || body.clientMsgId.length < 1 || body.clientMsgId.length > 200) {
      throw new DirectError(400, 'invalid_client_msg_id', 'clientMsgId must have 1 to 200 characters');
    }
    await recipientExists(recipientId, req.header('authorization')!);
    // Autorizar el contenido nuevo antes de copiar archivos del reenvío.
    let forward = forwardRef ? await loadForwardSource(forwardRef, userId) : null;
    const content = await applyCustomEmojis(forward ? forward.content : ownContent as string,
      userId, { kind: 'direct' });
    if (forward) forward = await copyForwardAttachments({ ...forward, content });
    // Real type and size from the storage (CA2/CA3), not what the client declared.
    const attachments = forward
      ? forward.attachments
      : gifRef ? [await resolveGif(gifRef)]
        : attachmentCount > 0 ? await resolveAttachments(body!.attachments) : [];
    let result: Awaited<ReturnType<typeof sendDirectMessage>>;
    try {
      result = await sendDirectMessage({
        authorId: userId, recipientId, content,
        clientMsgId: body.clientMsgId, attachments, forwarded: forward?.forwarded ?? null,
      });
    } catch (error) {
      if (forward) await discardForwardCopies(forward.attachments);
      throw error;
    }
    // Reintento de un reenvío: valen los adjuntos guardados, las copias nuevas sobran.
    if (forward) {
      const kept = new Set((result.message.attachments ?? []).map((attachment) => attachment.url));
      await discardForwardCopies(forward.attachments.filter((attachment) => !kept.has(attachment.url)));
    }
    // Vista previa de los links: en segundo plano, llega por dm.updated.
    if (!result.wasReplayed) void scheduleDirectEmbeds(result.message);
    res.status(result.wasReplayed ? 200 : 201).json(result.message);
  };

  router.post('/direct-messages', async (req, res) => send(req, res));
  router.get('/direct-conversations', async (req, res) => {
    const cursor = req.query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || !UUID_RE.test(cursor))) {
      throw new DirectError(400, 'invalid_cursor', 'conversation cursor must be a uuid');
    }
    res.json(await listDirectConversations(res.locals.directUserId as string, parseLimit(req.query.limit), cursor));
  });

  // All nested routes validate participation before reading or writing messages.
  router.use('/direct-conversations/:conversationId', async (req, res, next) => {
    const conversationId = req.params.conversationId;
    if (!UUID_RE.test(conversationId)) throw new DirectError(400, 'invalid_conversation_id', 'conversationId must be a uuid');
    res.locals.directConversation = await getDirectConversation(conversationId.toLowerCase(), res.locals.directUserId as string);
    next();
  });
  router.get('/direct-conversations/:conversationId', (_req, res) => res.json(res.locals.directConversation));
  router.post('/direct-conversations/:conversationId/messages', async (req, res) =>
    send(req, res, res.locals.directConversation as DirectConversation));
  router.get('/direct-conversations/:conversationId/messages', async (req, res) => {
    const direction = req.query.direction ?? 'before';
    if (direction !== 'before' && direction !== 'after') {
      throw new DirectError(400, 'invalid_direction', 'direction must be before or after');
    }
    const cursor = req.query.cursor;
    if (cursor !== undefined && typeof cursor !== 'string') throw new InvalidCursorError('cursor must be a string');
    res.json(await getDirectHistory({
      conversation: res.locals.directConversation as DirectConversation,
      limit: parseLimit(req.query.limit), cursor, direction,
    }));
  });

  router.use('/direct-conversations/:conversationId/messages/:messageId', (req, _res, next) => {
    if (!TIMEUUID_RE.test(req.params.messageId)) throw new DirectError(400, 'invalid_message_id', 'messageId must be a timeuuid');
    next();
  });
  const ids = (req: Request, res: Response) => ({
    conversationId: (res.locals.directConversation as DirectConversation).conversationId,
    messageId: String(req.params.messageId).toLowerCase(),
    userId: res.locals.directUserId as string,
  });
  const messagePath = '/direct-conversations/:conversationId/messages/:messageId';
  router.get(messagePath, async (req, res) => {
    const { conversationId, messageId } = ids(req, res);
    res.json(await getDirectMessage(conversationId, messageId));
  });
  router.patch(messagePath, async (req, res) => {
    const content: unknown = req.body?.content;
    if (!validContent(content)) throw new DirectError(400, 'invalid_content', 'content must have 1 to 2000 characters');
    const { conversationId, messageId, userId } = ids(req, res);
    const message = await editDirectMessage(
      conversationId, messageId, userId, content,
      (next, previous) => applyCustomEmojis(next, userId, { kind: 'direct' }, previous),
    );
    await publishDirectEvent('dm.updated', () => ({
      conversation: res.locals.directConversation as DirectConversation, message,
    }));
    void scheduleDirectEmbeds(message);
    res.json(message);
  });
  router.delete(messagePath, async (req, res) => {
    const { conversationId, messageId, userId } = ids(req, res);
    const message = await deleteDirectMessage(conversationId, messageId, userId);
    await publishDirectEvent('dm.deleted', () => ({
      conversation: res.locals.directConversation as DirectConversation, message,
    }));
    // Un mensaje borrado deja de estar fijado (best effort, nunca falla el 204).
    try {
      if (await deleteDirectPin(conversationId, messageId)) {
        await publishDirectEvent('dm.unpinned', () => ({
          conversation: res.locals.directConversation as DirectConversation, messageId, userId,
        }));
      }
    } catch (error) {
      logger.error({ err: error, conversationId, messageId }, 'failed to unpin deleted direct message');
    }
    res.status(204).send();
  });

  // Fijados del chat (como en Discord): los ven y los manejan los dos participantes.
  router.get('/direct-conversations/:conversationId/pins', async (_req, res) => {
    const { conversationId } = res.locals.directConversation as DirectConversation;
    const pins = await listDirectPins(conversationId);
    const pinned = new Set(pins.map((pin) => pin.messageId.toLowerCase()));
    const items = (await Promise.all(pins.map(async (pin) => {
      try {
        const message = await getDirectMessage(conversationId, pin.messageId, pinned);
        return message.deleted ? [] : [{ ...pin, message }];
      } catch (error) {
        // Un fijado cuyo mensaje ya no está no se muestra.
        if (error instanceof DirectError && error.status === 404) return [];
        throw error;
      }
    }))).flat();
    res.json({ conversationId, items });
  });
  const pinPath = '/direct-conversations/:conversationId/pins/:messageId';
  router.use(pinPath, (req, _res, next) => {
    if (!TIMEUUID_RE.test(req.params.messageId)) throw new DirectError(400, 'invalid_message_id', 'messageId must be a timeuuid');
    next();
  });
  router.put(pinPath, async (req, res) => {
    const conversation = res.locals.directConversation as DirectConversation;
    const { conversationId, messageId, userId } = ids(req, res);
    const { pin, created } = await pinDirectMessage(conversation, messageId, userId);
    const message = await getDirectMessage(conversationId, messageId, new Set([messageId]));
    let systemMessage: DirectMessage | null = null;
    if (created) {
      try {
        systemMessage = await createDirectSystemMessage(
          conversationId, userId, { type: 'pin', pinnedMessageId: messageId },
        );
      } catch (error) {
        logger.error({ err: error, conversationId, messageId }, 'failed to create direct pin notice');
      }
      await publishDirectEvent('dm.pinned', () => ({
        conversation, messageId, userId, pinnedAt: pin.pinnedAt, message, systemMessage,
      }));
    }
    res.status(created ? 201 : 200).json({ conversationId, ...pin, message, systemMessage });
  });
  router.delete(pinPath, async (req, res) => {
    const { conversationId, messageId, userId } = ids(req, res);
    if (await deleteDirectPin(conversationId, messageId)) {
      await publishDirectEvent('dm.unpinned', () => ({
        conversation: res.locals.directConversation as DirectConversation, messageId, userId,
      }));
    }
    res.status(204).send();
  });
  router.get(`${messagePath}/reactions`, async (req, res) => {
    const { conversationId, messageId } = ids(req, res);
    res.json(await getDirectReactions(conversationId, messageId));
  });
  for (const method of ['put', 'delete'] as const) {
    router[method](`${messagePath}/reactions/:emoji`, async (req, res) => {
      const emoji = req.params.emoji;
      if (typeof emoji !== 'string' || emoji.length < 1 || emoji.length > MAX_REACTION_EMOJI_LENGTH) {
        throw new DirectError(400, 'invalid_emoji', `emoji must have 1 to ${MAX_REACTION_EMOJI_LENGTH} characters`);
      }
      const { conversationId, messageId, userId } = ids(req, res);
      // Quitar una reacción vieja siempre se puede; agregar, solo con un emoji disponible.
      if (method === 'put' && !(await isReactionEmojiUsable(emoji, userId, { kind: 'direct' }))) {
        throw new DirectError(422, 'unknown_emoji', 'this custom emoji is not available');
      }
      const changed = await changeDirectReaction(conversationId, messageId, userId, emoji, method === 'put');
      if (changed) {
        await publishDirectEvent(method === 'put' ? 'dm.reaction.added' : 'dm.reaction.removed', async () => ({
          conversation: res.locals.directConversation as DirectConversation,
          messageId, userId, emoji, reactions: (await getDirectReactions(conversationId, messageId)).reactions,
        }));
      }
      res.status(method === 'delete' ? 204 : changed ? 201 : 200).send();
    });
  }
  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (error instanceof DirectError || error instanceof AttachmentError || error instanceof ForwardError ||
        error instanceof PremiumAuthorizationError) {
      fail(res, error.status, error.code, error.message);
    } else if (error instanceof CustomEmojiLookupError) {
      fail(res, 503, 'emoji_lookup_unavailable', 'custom emojis cannot be validated right now');
    } else if (error instanceof InvalidCursorError) {
      fail(res, 400, 'invalid_cursor', error.message);
    } else next(error);
  });
  return router;
};
