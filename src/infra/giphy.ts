import { config } from '../config/index.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('giphy');
const TIMEOUT_MS = 3000;
/** Respuestas de búsqueda/trending: GIPHY cambia poco en un minuto. */
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 500;

/** Un GIF tal como lo ven los clientes (picker y mensaje). */
export interface Gif {
  /** id de GIPHY: lo que el cliente manda al enviar el mensaje. */
  id: string;
  title: string;
  /** Loop en MP4 (rendición original): lo que se muestra en el mensaje. */
  url: string;
  /** Loop chico (200 px de alto) para la grilla del picker. */
  previewUrl: string;
  /** Cuadro fijo (poster del video, o para reduced motion). */
  stillUrl: string;
  /**
   * GIF animado de 200 px de alto: lo que muestra mobile (el Image de React
   * Native anima GIFs, no reproduce MP4).
   */
  gifUrl: string;
  /** GIF animado de 100 px de alto, para la grilla del picker de mobile. */
  previewGifUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface GifPage {
  results: Gif[];
  /** offset de la página siguiente, o null si no hay más. */
  next: number | null;
}

/** GIPHY no está configurado o no respondió bien. */
export class GiphyUnavailableError extends Error {
  constructor(
    public readonly code: 'gifs_unavailable' | 'giphy_unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'GiphyUnavailableError';
  }
}

// Los archivos de GIPHY se sirven desde media.giphy.com y media0-4.giphy.com.
const GIPHY_MEDIA_HOST_RE = /^media[0-4]?\.giphy\.com$/;

const isGiphyMediaUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && GIPHY_MEDIA_HOST_RE.test(url.hostname);
  } catch {
    return false;
  }
};

const positiveInt = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

type Rendition = Record<string, unknown> | undefined;

/**
 * Pasa un objeto GIF de la API de GIPHY a nuestro formato. Devuelve null si le
 * falta algo (GIPHY a veces omite rendiciones): mejor no mostrarlo que romper.
 */
export const toGif = (raw: unknown): Gif | null => {
  if (typeof raw !== 'object' || raw === null) return null;
  const { id, title, images } = raw as { id?: unknown; title?: unknown; images?: Record<string, Rendition> };
  if (typeof id !== 'string' || id.length === 0 || typeof images !== 'object' || images === null) return null;
  const original = images.original;
  const preview = images.fixed_height;
  const still = images.original_still;
  const small = images.fixed_height_small;
  const width = positiveInt(original?.width);
  const height = positiveInt(original?.height);
  const sizeBytes = positiveInt(original?.mp4_size);
  if (
    !isGiphyMediaUrl(original?.mp4) ||
    !isGiphyMediaUrl(preview?.mp4) ||
    !isGiphyMediaUrl(still?.url) ||
    !isGiphyMediaUrl(preview?.url) ||
    !isGiphyMediaUrl(small?.url) ||
    width === null ||
    height === null ||
    sizeBytes === null
  ) {
    return null;
  }
  return {
    id,
    title: typeof title === 'string' && title.trim().length > 0 ? title.trim().slice(0, 255) : 'GIF',
    url: original.mp4,
    previewUrl: preview.mp4,
    stillUrl: still.url,
    gifUrl: preview.url,
    previewGifUrl: small.url,
    width,
    height,
    sizeBytes,
  };
};

const cache = new Map<string, { expiresAt: number; value: unknown }>();

/** Para los tests. */
export const clearGiphyCache = (): void => cache.clear();

const requireApiKey = (): string => {
  const { apiKey } = config.giphy;
  if (!apiKey) throw new GiphyUnavailableError('gifs_unavailable', 'gifs are not configured');
  return apiKey;
};

/** GET a la API de GIPHY con la key. 404 → null; cualquier otro error → GiphyUnavailableError. */
const giphyGet = async (path: string, params: Record<string, string>): Promise<unknown> => {
  const url = new URL(`${config.giphy.baseUrl}${path}`);
  url.searchParams.set('api_key', requireApiKey());
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const cacheKey = `${path}?${new URLSearchParams(params).toString()}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value;

  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    logger.warn({ err: error, path }, 'giphy request failed');
    throw new GiphyUnavailableError('giphy_unavailable', 'cannot reach GIPHY right now');
  }
  if (response.status === 404) return null;
  if (!response.ok) {
    // 401/403: key inválida o revocada; 429: cuota agotada. No se loguea la URL (lleva la key).
    logger.warn({ status: response.status, path }, 'giphy returned an error');
    throw new GiphyUnavailableError('giphy_unavailable', 'cannot reach GIPHY right now');
  }
  const body: unknown = await response.json();

  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, value: body });
  return body;
};

// Sin `bundle`: el de mensajería (messaging_non_clips) no trae original_still,
// el cuadro fijo que usamos de poster y con "reducir movimiento".
const toPage = (body: unknown, offset: number, limit: number): GifPage => {
  const { data, pagination } = (body ?? {}) as {
    data?: unknown;
    pagination?: { total_count?: unknown; count?: unknown };
  };
  const results = Array.isArray(data) ? data.map(toGif).filter((gif): gif is Gif => gif !== null) : [];
  const count = Array.isArray(data) ? data.length : 0;
  const total = typeof pagination?.total_count === 'number' ? pagination.total_count : null;
  const nextOffset = offset + count;
  const hasMore = count === limit && (total === null || nextOffset < total);
  return { results, next: hasMore ? nextOffset : null };
};

export const searchGifs = async (q: string, limit: number, offset: number): Promise<GifPage> => {
  const { rating, lang } = config.giphy;
  const body = await giphyGet('/v1/gifs/search', {
    q,
    limit: String(limit),
    offset: String(offset),
    rating,
    lang,
  });
  return toPage(body, offset, limit);
};

export const trendingGifs = async (limit: number, offset: number): Promise<GifPage> => {
  const body = await giphyGet('/v1/gifs/trending', {
    limit: String(limit),
    offset: String(offset),
    rating: config.giphy.rating,
  });
  return toPage(body, offset, limit);
};

const RATING_ORDER = ['g', 'pg', 'pg-13', 'r'];

/** El rating del GIF no supera el configurado. Sin rating conocido, no pasa. */
export const ratingAllowed = (rating: unknown, max = config.giphy.rating): boolean => {
  const level = typeof rating === 'string' ? RATING_ORDER.indexOf(rating.toLowerCase()) : -1;
  const maxLevel = RATING_ORDER.indexOf(max.toLowerCase());
  return level >= 0 && level <= (maxLevel >= 0 ? maxLevel : RATING_ORDER.indexOf('pg-13'));
};

/**
 * El GIF con ese id, o null si GIPHY no lo tiene, no tiene las rendiciones que
 * usamos o supera el rating (la búsqueda filtra por rating, el GET por id no).
 */
export const getGif = async (id: string): Promise<Gif | null> => {
  const body = await giphyGet(`/v1/gifs/${encodeURIComponent(id)}`, {});
  if (body === null) return null;
  const data = (body as { data?: unknown }).data;
  if (!ratingAllowed((data as { rating?: unknown } | null)?.rating)) return null;
  return toGif(data);
};
