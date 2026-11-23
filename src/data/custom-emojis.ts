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
  name: string;
  animated: boolean;
}

export const formatCustomEmoji = (emoji: UsableEmoji): string =>
  `<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>`;

/** El token de una reacción, o null si es un emoji Unicode común. */
export const parseCustomEmoji = (value: string): CustomEmojiToken | null => {
  const match = TOKEN_RE.exec(value);
  return match
    ? { animated: match[1] === 'a', name: match[2]!, id: match[3]!.toLowerCase() }
    : null;
};

/** Ids distintos de los emojis personalizados que aparecen en el texto. */
export const extractCustomEmojiIds = (content: string): string[] => [
  ...new Set([...content.matchAll(new RegExp(TOKEN_SOURCE, 'g'))].map((m) => m[3]!.toLowerCase())),
];

/**
 * CA3: un emoji eliminado (o que el autor no puede usar) deja de estar
 * disponible en mensajes nuevos. El mensaje igual se envía: el token queda como
 * texto `:nombre:`, como cuando en Discord se pega un emoji ajeno. Los que sí se
 * pueden usar se reescriben con el nombre y la marca de animado reales.
 */
export const normalizeCustomEmojis = (
  content: string,
  usable: readonly UsableEmoji[],
): string => {
  const byId = new Map(usable.map((emoji) => [emoji.id.toLowerCase(), emoji]));
  return content.replace(new RegExp(TOKEN_SOURCE, 'g'), (_token, _a, name: string, id: string) => {
    const emoji = byId.get(id.toLowerCase());
    return emoji ? formatCustomEmoji(emoji) : `:${name}:`;
  });
};
