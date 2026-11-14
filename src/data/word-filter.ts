/**
 * Filtro automático de palabras prohibidas (lista por servidor). La lista la
 * define el owner/ADMINISTRATOR en `discordia-servers` y llega en cada envío
 * dentro de check-membership (`blockedWords`), así que no hay caché acá: un
 * cambio aplica al siguiente mensaje.
 *
 * Coincidencia por **palabra completa**, sin distinguir mayúsculas ni tildes:
 * "Camion" y "CAMIÓN" chocan con "camión", pero "clase" no choca con "las".
 */

// Los tokens de mención llevan UUIDs ("…-dead-…"): se sacan antes de partir en
// palabras para que un id no coincida con una palabra prohibida.
const MENTION_TOKEN_RE = /<@&?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}>/gi;
const WORD_SEPARATOR_RE = /[^\p{L}\p{N}]+/u;

/** Minúsculas y sin tildes: la misma clave que usa servers para deduplicar. */
export const foldWord = (value: string): string =>
  value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * Palabras prohibidas que aparecen en `content`, tal como están en la lista
 * (para mostrárselas al autor), sin repetir y en el orden de la lista.
 * `[]` si no hay ninguna o la lista está vacía.
 */
export const findBlockedWords = (content: string, blockedWords: readonly string[]): string[] => {
  if (blockedWords.length === 0) return [];
  const tokens = new Set(
    foldWord(content.replace(MENTION_TOKEN_RE, ' '))
      .split(WORD_SEPARATOR_RE)
      .filter((token) => token.length > 0),
  );
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const word of blockedWords) {
    const key = foldWord(word.trim());
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    if (tokens.has(key)) matched.push(word);
  }
  return matched;
};
