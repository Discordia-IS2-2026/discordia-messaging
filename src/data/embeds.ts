/**
 * Vista previa de links (docs/contracts/mensajeria.contract.md, "Embeds"): la
 * tarjeta que se muestra debajo de un mensaje con una URL. La arma un job en
 * segundo plano (src/jobs/link-embeds.ts) a partir de las etiquetas OpenGraph.
 */
export interface MessageEmbedImage {
  url: string;
  width?: number;
  height?: number;
}

export interface MessageEmbed {
  /** `link`: página con título/descripción; `image`: la URL es directamente una imagen. */
  type: 'link' | 'image';
  /** La URL del mensaje (la que se abre al tocar la tarjeta). */
  url: string;
  siteName?: string;
  title?: string;
  description?: string;
  image?: MessageEmbedImage;
}

/** Como Discord: hasta 3 vistas previas por mensaje. */
export const MAX_EMBEDS = 3;

// Una URL termina en espacio o en `<>`; los signos de puntuación finales
// (". , ) ! ?") suelen ser del texto, no de la URL.
const URL_RE = /<?https?:\/\/[^\s<>]+>?/gi;
const TRAILING_PUNCTUATION_RE = /[.,;:!?'"\]]+$/;

/** Saca un `)` final que no abre dentro de la URL (p. ej. "(ver https://x.com/a)"). */
const trimUnbalancedParen = (url: string): string => {
  let result = url;
  while (result.endsWith(')') && (result.match(/\(/g)?.length ?? 0) < (result.match(/\)/g)?.length ?? 0)) {
    result = result.slice(0, -1).replace(TRAILING_PUNCTUATION_RE, '');
  }
  return result;
};

/**
 * URLs http(s) del mensaje que llevan vista previa, sin repetir y en orden. Las
 * que van entre `<...>` no la llevan (como en Discord: así se suprime).
 */
export const extractPreviewUrls = (content: string, max = MAX_EMBEDS): string[] => {
  const urls: string[] = [];
  for (const match of content.matchAll(URL_RE)) {
    const raw = match[0];
    if (raw.startsWith('<') && raw.endsWith('>')) continue;
    const candidate = trimUnbalancedParen(raw.replace(/^</, '').replace(/>$/, '').replace(TRAILING_PUNCTUATION_RE, ''));
    let normalized: string;
    try {
      const url = new URL(candidate);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      url.hash = '';
      normalized = url.toString();
    } catch {
      continue;
    }
    if (!urls.includes(normalized)) urls.push(normalized);
    if (urls.length >= max) break;
  }
  return urls;
};

/** Valor de la columna `embeds`: null si no hay (una lista vacía también se guarda como null). */
export const embedsColumn = (embeds: readonly MessageEmbed[]): string | null =>
  embeds.length > 0 ? JSON.stringify(embeds) : null;

/** Lee la columna `embeds`. Filas viejas (null) o JSON corrupto → []. */
export const embedsFromColumn = (value: unknown): MessageEmbed[] => {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as MessageEmbed[]) : [];
  } catch {
    return [];
  }
};

/** `{ embeds }` si la columna tiene alguno; si no, nada (el campo no va). */
export const embedsField = (value: unknown): { embeds?: MessageEmbed[] } => {
  const embeds = embedsFromColumn(value);
  return embeds.length > 0 ? { embeds } : {};
};
