import type { Namespace, Socket } from 'socket.io';

import { DirectError, getDirectConversation } from '../data/direct.js';
import { isDirectBlocked } from '../data/direct-blocks.js';
import { checkChannelMembership } from '../infra/membership.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';
import { userRoom } from './rooms.js';

const logger = loggerFor('ws-typing');

/**
 * "Está escribiendo…": efímero, sin persistencia ni RabbitMQ. El cliente avisa
 * (como mucho cada ~3 s mientras escribe) y el server lo reenvía a los demás.
 * No hay evento de "dejó de escribir": el cliente borra el aviso cuando dejan de
 * llegar (unos 8 s) o cuando llega el mensaje de ese autor.
 *
 * Eventos (cliente -> server -> resto):
 * - canal: `typing.start` -> `typing` { channelId, userId } al room del canal,
 *   sin el emisor (socket.to excluye al propio socket).
 * - MD (namespace /direct): `dm.typing.start` { conversationId } ->
 *   `dm.typing` { conversationId, userId } al room del otro participante.
 */
export const CHANNEL_TYPING_EVENT = 'typing';
export const DIRECT_TYPING_EVENT = 'dm.typing';

/** Avisos más seguidos que esto se descartan (el cliente ya los espacia ~3 s). */
export const TYPING_MIN_INTERVAL_MS = 2_000;
/** Cuánto se reutiliza el resultado de un chequeo de permiso o bloqueo. */
export const TYPING_CHECK_TTL_MS = 30_000;
const MAX_CACHED_CONVERSATIONS = 50;

const now = () => Date.now();

/** Throttle por socket: true si el aviso pasa. */
const createThrottle = () => {
  const last = new Map<string, number>();
  return (key: string): boolean => {
    const at = now();
    const previous = last.get(key);
    if (previous !== undefined && at - previous < TYPING_MIN_INTERVAL_MS) return false;
    last.set(key, at);
    if (last.size > MAX_CACHED_CONVERSATIONS) last.delete(last.keys().next().value!);
    return true;
  };
};

/**
 * Canal: el handshake ya verificó que es miembro. Para avisar además tiene que
 * poder escribir (SEND_MESSAGES): alguien aislado o sin permiso no "escribe".
 * Se re-chequea contra discordia-servers como mucho cada TYPING_CHECK_TTL_MS.
 */
export const registerChannelTyping = (socket: Socket): void => {
  const userId = socket.data.userId as string;
  const channelId = socket.data.channelId as string;
  const allow = createThrottle();
  let canSend: { value: boolean; until: number } | undefined;
  let checking: Promise<boolean> | undefined;

  const checkCanSend = async (): Promise<boolean> => {
    if (canSend && canSend.until > now()) return canSend.value;
    checking ??= checkChannelMembership(userId, channelId)
      .then((membership) => membership.allowed && membership.permissions.includes('SEND_MESSAGES'))
      .catch((error: unknown) => {
        // Falla cerrado: sin poder confirmarlo, no se avisa.
        logger.warn({ err: error, userId, channelId }, 'typing permission check failed');
        return false;
      })
      .then((value) => {
        canSend = { value, until: now() + TYPING_CHECK_TTL_MS };
        checking = undefined;
        return value;
      });
    return checking;
  };

  socket.on('typing.start', () => {
    if (!allow(channelId)) return;
    void checkCanSend().then((ok) => {
      if (ok && socket.connected) {
        socket.to(channelId).emit(CHANNEL_TYPING_EVENT, { channelId, userId });
      }
    });
  });
};

/**
 * MD: solo un participante puede avisar, y solo si ninguno de los dos bloqueó
 * al otro (mismo criterio que enviar un MD). El destino sale de la
 * conversación guardada, nunca de un id que mande el cliente.
 */
export const registerDirectTyping = (socket: Socket, direct: Namespace): void => {
  const userId = socket.data.authenticatedUserId as string;
  const allow = createThrottle();
  const peers = new Map<string, { peerId: string | null; until: number }>();

  const resolvePeer = async (conversationId: string): Promise<string | null> => {
    const cached = peers.get(conversationId);
    if (cached && cached.until > now()) return cached.peerId;
    let peerId: string | null = null;
    try {
      const conversation = await getDirectConversation(conversationId, userId);
      const other = conversation.participantIds.find((id) => id !== userId) ?? null;
      if (other) {
        const blocks = await Promise.all([isDirectBlocked(other, userId), isDirectBlocked(userId, other)]);
        peerId = blocks.some(Boolean) ? null : other;
      }
    } catch (error) {
      if (!(error instanceof DirectError)) {
        logger.warn({ err: error, userId, conversationId }, 'typing conversation check failed');
      }
    }
    peers.set(conversationId, { peerId, until: now() + TYPING_CHECK_TTL_MS });
    if (peers.size > MAX_CACHED_CONVERSATIONS) peers.delete(peers.keys().next().value!);
    return peerId;
  };

  socket.on('dm.typing.start', (payload: unknown) => {
    const conversationId = (payload as { conversationId?: unknown } | null)?.conversationId;
    if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) return;
    const id = conversationId.toLowerCase();
    if (!allow(id)) return;
    void resolvePeer(id).then((peerId) => {
      if (peerId && socket.connected) {
        direct.to(userRoom(peerId)).emit(DIRECT_TYPING_EVENT, { conversationId: id, userId });
      }
    });
  });
};
