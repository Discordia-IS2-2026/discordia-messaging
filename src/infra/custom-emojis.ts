import { config } from '../config/index.js';
import {
  extractCustomEmojiIds,
  formatCustomEmoji,
  normalizeCustomEmojis,
  parseCustomEmoji,
  type UsableEmoji,
} from '../data/custom-emojis.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';
import { requirePremium } from './premium.js';

export type EmojiDestination = { kind: 'channel'; serverId: string | undefined } | { kind: 'direct' };

const authorizeExternal = async (emojis: UsableEmoji[], userId: string, destination: EmojiDestination) => {
  if (destination.kind === 'channel' && (!destination.serverId || !UUID_RE.test(destination.serverId))) {
    throw new CustomEmojiLookupError('invalid destination server');
  }
  if (emojis.some((emoji) => destination.kind === 'direct' ||
      emoji.serverId !== destination.serverId?.toLowerCase())) await requirePremium(userId);
  else logger.debug({ reason: 'not_required' }, 'custom emoji Premium authorization');
};

const logger = loggerFor('custom-emojis');

/** servers no respondió: no se puede saber si el emoji sigue disponible. */
export class CustomEmojiLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CustomEmojiLookupError';
  }
}

/**
 * GET /internal/emojis?ids={csv}&userId={uuid} en discordia-servers: de los ids
 * pedidos, los que el usuario puede usar ahora (activos, de un servidor no
 * suspendido del que es miembro). Falla cerrado: sin respuesta válida lanza, y
 * el handler responde 503 en vez de dejar pasar un emoji eliminado.
 */
export const fetchUsableEmojis = async (
  ids: readonly string[],
  userId: string,
): Promise<UsableEmoji[]> => {
  if (ids.length === 0) return [];
  if (config.skipMembershipCheck) return [];
  if (!config.serversServiceUrl) throw new CustomEmojiLookupError('SERVERS_SERVICE_URL is not configured');

  const url =
    `${config.serversServiceUrl}/internal/emojis?ids=${ids.map(encodeURIComponent).join(',')}` +
    `&userId=${encodeURIComponent(userId)}`;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: process.env.INTERNAL_SERVICE_TOKEN
        ? { 'x-internal-token': process.env.INTERNAL_SERVICE_TOKEN }
        : {},
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
  } catch {
    logger.error('custom emoji lookup failed');
    throw new CustomEmojiLookupError('custom emoji lookup failed');
  }
  if (response.status !== 200) {
    throw new CustomEmojiLookupError(`unexpected custom emoji response: ${response.status}`);
  }
  const body = (await response.json().catch(() => null)) as { emojis?: unknown } | null;
  if (!body || !Array.isArray(body.emojis)) {
    throw new CustomEmojiLookupError('invalid custom emoji response');
  }
  const seen = new Set<string>();
  const valid = body.emojis.every(
    (emoji): emoji is UsableEmoji =>
      typeof emoji === 'object' &&
      emoji !== null &&
      typeof (emoji as UsableEmoji).id === 'string' &&
      UUID_RE.test((emoji as UsableEmoji).id) &&
      typeof (emoji as UsableEmoji).serverId === 'string' &&
      UUID_RE.test((emoji as UsableEmoji).serverId) &&
      typeof (emoji as UsableEmoji).name === 'string' &&
      /^[A-Za-z0-9_]{2,32}$/.test((emoji as UsableEmoji).name) &&
      typeof (emoji as UsableEmoji).animated === 'boolean',
  );
  if (!valid) throw new CustomEmojiLookupError('invalid custom emoji row');
  const emojis = body.emojis as UsableEmoji[];
  for (const emoji of emojis) {
    const id = emoji.id.toLowerCase();
    if (!ids.includes(id) || seen.has(id)) throw new CustomEmojiLookupError('unexpected custom emoji id');
    seen.add(id);
  }
  return emojis.map((emoji) => ({ ...emoji, id: emoji.id.toLowerCase(), serverId: emoji.serverId.toLowerCase() }));
};

/** Texto listo para guardar: los emojis que el autor no puede usar quedan como `:nombre:`. */
export const applyCustomEmojis = async (
  content: string, userId: string, destination: EmojiDestination, previousContent = '',
): Promise<string> => {
  const ids = extractCustomEmojiIds(content, previousContent);
  if (ids.length === 0) return content;
  const usable = await fetchUsableEmojis(ids, userId);
  await authorizeExternal(usable, userId, destination);
  return normalizeCustomEmojis(content, usable, previousContent);
};

/**
 * Reacción con un emoji personalizado: true si el usuario lo puede usar con
 * exactamente ese token (nombre y marca de animado reales). Un emoji Unicode
 * siempre pasa sin llamar a servers.
 */
export const isReactionEmojiUsable = async (
  emoji: string, userId: string, destination: EmojiDestination,
): Promise<boolean> => {
  const token = parseCustomEmoji(emoji);
  if (!token) return true;
  const [usable] = await fetchUsableEmojis([token.id], userId);
  if (!usable || formatCustomEmoji(usable) !== emoji) return false;
  await authorizeExternal([usable], userId, destination);
  return true;
};
