import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../config/index.js';
import {
  clearGiphyCache,
  getGif,
  GiphyUnavailableError,
  ratingAllowed,
  searchGifs,
  toGif,
  trendingGifs,
} from './giphy.js';

const giphyGif = (overrides: Record<string, unknown> = {}) => ({
  id: 'abc123',
  title: 'Dancing Cat GIF',
  rating: 'g',
  images: {
    original: {
      width: '480',
      height: '270',
      mp4: 'https://media2.giphy.com/media/abc123/giphy.mp4?cid=x',
      mp4_size: '123456',
    },
    fixed_height: {
      mp4: 'https://media2.giphy.com/media/abc123/200.mp4?cid=x',
      url: 'https://media2.giphy.com/media/abc123/200.gif?cid=x',
    },
    fixed_height_small: { url: 'https://media2.giphy.com/media/abc123/100.gif?cid=x' },
    original_still: { url: 'https://media2.giphy.com/media/abc123/giphy_s.gif?cid=x' },
  },
  ...overrides,
});

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

const originalGiphy = { ...config.giphy };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  clearGiphyCache();
  config.giphy = { apiKey: 'test-key', baseUrl: 'https://giphy.test', rating: 'pg-13', lang: 'es' };
});

afterEach(() => {
  config.giphy = { ...originalGiphy };
  vi.unstubAllGlobals();
});

describe('toGif', () => {
  it('toma el MP4 original, la vista previa de 200 px y el cuadro fijo', () => {
    expect(toGif(giphyGif())).toEqual({
      id: 'abc123',
      title: 'Dancing Cat GIF',
      url: 'https://media2.giphy.com/media/abc123/giphy.mp4?cid=x',
      previewUrl: 'https://media2.giphy.com/media/abc123/200.mp4?cid=x',
      stillUrl: 'https://media2.giphy.com/media/abc123/giphy_s.gif?cid=x',
      gifUrl: 'https://media2.giphy.com/media/abc123/200.gif?cid=x',
      previewGifUrl: 'https://media2.giphy.com/media/abc123/100.gif?cid=x',
      width: 480,
      height: 270,
      sizeBytes: 123456,
    });
  });

  it('sin título usa "GIF"', () => {
    expect(toGif(giphyGif({ title: '  ' }))?.title).toBe('GIF');
  });

  it('descarta un GIF sin rendiciones o con URLs fuera de GIPHY', () => {
    expect(toGif(giphyGif({ images: {} }))).toBeNull();
    const evil = giphyGif();
    (evil.images.original as Record<string, string>).mp4 = 'https://evil.test/giphy.mp4';
    expect(toGif(evil)).toBeNull();
    const http = giphyGif();
    (http.images.original as Record<string, string>).mp4 = 'http://media2.giphy.com/a.mp4';
    expect(toGif(http)).toBeNull();
    expect(toGif(null)).toBeNull();
  });
});

describe('ratingAllowed', () => {
  it('acepta hasta el rating configurado y rechaza lo desconocido', () => {
    expect(ratingAllowed('g', 'pg-13')).toBe(true);
    expect(ratingAllowed('PG-13', 'pg-13')).toBe(true);
    expect(ratingAllowed('r', 'pg-13')).toBe(false);
    expect(ratingAllowed('pg', 'g')).toBe(false);
    expect(ratingAllowed(undefined, 'pg-13')).toBe(false);
  });
});

describe('searchGifs / trendingGifs', () => {
  it('busca con la key, el rating y el idioma, y pagina por offset', async () => {
    fetchMock.mockResolvedValue(
      json({ data: [giphyGif(), giphyGif({ id: 'def456' })], pagination: { total_count: 10, count: 2 } }),
    );

    const page = await searchGifs('gato', 2, 0);

    const url = new URL(fetchMock.mock.calls[0]![0] as URL);
    expect(url.origin + url.pathname).toBe('https://giphy.test/v1/gifs/search');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      api_key: 'test-key', q: 'gato', limit: '2', offset: '0', rating: 'pg-13', lang: 'es',
    });
    expect(page.results.map((gif) => gif.id)).toEqual(['abc123', 'def456']);
    expect(page.next).toBe(2);
  });

  it('next es null en la última página', async () => {
    fetchMock.mockResolvedValue(json({ data: [giphyGif()], pagination: { total_count: 1, count: 1 } }));

    expect((await trendingGifs(24, 0)).next).toBeNull();
  });

  it('cachea la misma consulta un rato', async () => {
    fetchMock.mockResolvedValue(json({ data: [giphyGif()], pagination: { total_count: 1 } }));

    await searchGifs('gato', 24, 0);
    await searchGifs('gato', 24, 0);
    await searchGifs('perro', 24, 0);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sin API key no llama a GIPHY: gifs_unavailable', async () => {
    config.giphy.apiKey = undefined;

    await expect(searchGifs('gato', 24, 0)).rejects.toMatchObject({ code: 'gifs_unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('un error de GIPHY (key inválida, cuota) o de red es giphy_unavailable', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 429));
    await expect(searchGifs('gato', 24, 0)).rejects.toBeInstanceOf(GiphyUnavailableError);

    fetchMock.mockRejectedValueOnce(new Error('timeout'));
    await expect(trendingGifs(24, 0)).rejects.toMatchObject({ code: 'giphy_unavailable' });
  });
});

describe('getGif', () => {
  it('devuelve el GIF por id', async () => {
    fetchMock.mockResolvedValue(json({ data: giphyGif() }));

    expect((await getGif('abc123'))?.id).toBe('abc123');
    expect(new URL(fetchMock.mock.calls[0]![0] as URL).pathname).toBe('/v1/gifs/abc123');
  });

  it('404 → null', async () => {
    fetchMock.mockResolvedValue(json({}, 404));

    expect(await getGif('nope')).toBeNull();
  });

  it('un GIF por encima del rating configurado → null', async () => {
    fetchMock.mockResolvedValue(json({ data: giphyGif({ rating: 'r' }) }));

    expect(await getGif('abc123')).toBeNull();
  });
});
