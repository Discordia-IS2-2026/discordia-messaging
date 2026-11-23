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
    });
  } catch (error) {
    logger.error({ err: error }, 'custom emoji lookup failed');
    throw new CustomEmojiLookupError('custom emoji lookup failed');
  }
  if (response.status !== 200) {
    throw new CustomEmojiLookupError(`unexpected custom emoji response: ${response.status}`);
  }
  const body = (await response.json().catch(() => null)) as { emojis?: unknown } | null;
  if (!body || !Array.isArray(body.emojis)) {
    throw new CustomEmojiLookupError('invalid custom emoji response');
  }
  return body.emojis.filter(
    (emoji): emoji is UsableEmoji =>
      typeof emoji === 'object' &&
      emoji !== null &&
      typeof (emoji as UsableEmoji).id === 'string' &&
      UUID_RE.test((emoji as UsableEmoji).id) &&
      typeof (emoji as UsableEmoji).name === 'string' &&
      typeof (emoji as UsableEmoji).animated === 'boolean',
  );
};

/** Texto listo para guardar: los emojis que el autor no puede usar quedan como `:nombre:`. */
export const applyCustomEmojis = async (content: string, userId: string): Promise<string> => {
  const ids = extractCustomEmojiIds(content);
  if (ids.length === 0) return content;
  return normalizeCustomEmojis(content, await fetchUsableEmojis(ids, userId));
};

/**
 * Reacción con un emoji personalizado: true si el usuario lo puede usar con
 * exactamente ese token (nombre y marca de animado reales). Un emoji Unicode
 * siempre pasa sin llamar a servers.
 */
export const isReactionEmojiUsable = async (emoji: string, userId: string): Promise<boolean> => {
  const token = parseCustomEmoji(emoji);
  if (!token) return true;
  const [usable] = await fetchUsableEmojis([token.id], userId);
  return usable !== undefined && formatCustomEmoji(usable) === emoji;
};
