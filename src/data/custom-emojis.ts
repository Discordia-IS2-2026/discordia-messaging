/**
 * Emojis personalizados de servidores (los guarda discordia-servers).
 *
 * En el texto de un mensaje y como clave de una reacción viajan como
 * `<:nombre:id>` (estático) o `<a:nombre:id>` (animado), igual que en Discord.
 * El nombre va en el token para que un cliente que no conoce el emoji pueda
 * mostrar `:nombre:`; el id es el que manda.
 */
const TOKEN_SOURCE = '<(a?):([A-Za-z0-9_]{2,32}):([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})>';
const TOKEN_RE = new RegExp(`^${TOKEN_SOURCE}$`);

/** Un `<:nombre:id>` / `<a:nombre:id>` arranca con 3 letras fijas y mide hasta 73. */
export const MAX_REACTION_EMOJI_LENGTH = 80;

export interface CustomEmojiToken {
  id: string;
  name: string;
  animated: boolean;
}

/** Lo que servers dice que el autor puede usar ahora (`GET /internal/emojis`). */
export interface UsableEmoji {
  id: string;
  serverId: string;
  name: string;
  animated: boolean;
}

export const formatCustomEmoji = (emoji: CustomEmojiToken): string =>
  `<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>`;

/** El token de una reacción, o null si es un emoji Unicode común. */
export const parseCustomEmoji = (value: string): CustomEmojiToken | null => {
  const match = TOKEN_RE.exec(value);
  return match
    ? { animated: match[1] === 'a', name: match[2]!, id: match[3]!.toLowerCase() }
    : null;
};

/** Ids distintos de los emojis personalizados que aparecen en el texto. */
/** Exact historical occurrences may remain; extra occurrences are new uses. */
const historicalUses = (previousContent: string) => {
  const counts = new Map<string, number>();
  for (const [token] of previousContent.matchAll(new RegExp(TOKEN_SOURCE, 'g'))) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return (token: string): boolean => {
    const count = counts.get(token) ?? 0;
    if (!count) return false;
    counts.set(token, count - 1);
    return true;
  };
};

export const extractCustomEmojiIds = (content: string, previousContent = ''): string[] => {
  const preserved = historicalUses(previousContent);
  return [...new Set([...content.matchAll(new RegExp(TOKEN_SOURCE, 'g'))]
    .filter(([token]) => !preserved(token)).map((m) => m[3]!.toLowerCase()))];
};

/**
 * CA3: un emoji eliminado (o que el autor no puede usar) deja de estar
 * disponible en mensajes nuevos. El mensaje igual se envía: el token queda como
 * texto `:nombre:`, como cuando en Discord se pega un emoji ajeno. Los que sí se
 * pueden usar se reescriben con el nombre y la marca de animado reales.
 */
export const normalizeCustomEmojis = (
  content: string,
  usable: readonly UsableEmoji[],
  previousContent = '',
): string => {
  const byId = new Map(usable.map((emoji) => [emoji.id.toLowerCase(), emoji]));
  const preserved = historicalUses(previousContent);
  return content.replace(new RegExp(TOKEN_SOURCE, 'g'), (token, _a, name: string, id: string) => {
    if (preserved(token)) return token;
    const emoji = byId.get(id.toLowerCase());
    return emoji ? formatCustomEmoji(emoji) : `:${name}:`;
  });
};
