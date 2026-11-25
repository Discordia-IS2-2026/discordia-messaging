import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as GalleryModule from '../data/media-gallery.js';

const mocks = vi.hoisted(() => ({ list: vi.fn(), revoked: vi.fn() }));
vi.mock('../data/media-gallery.js', async (original) => ({
  ...(await original<typeof GalleryModule>()),
  listServerMedia: mocks.list,
}));
vi.mock('../infra/revocation.js', () => ({ isTokenRevoked: mocks.revoked }));
import { config } from '../config/index.js';
import { MediaGalleryError } from '../data/media-gallery.js';
import { createApp } from './server.js';

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SERVER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const token = (payload = {}) =>
  jwt.sign({ sub: USER, type: 'access', ...payload }, config.jwtSecret, { expiresIn: '1h' });
const app = createApp();
const url = `/messages/media?serverId=${SERVER}&kind=image`;
const get = (path: string, auth = `Bearer ${token()}`) =>
  request(app).get(path).set('Authorization', auth);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue({ items: [], nextCursor: null });
});

describe('GET /messages/media', () => {
  it('toma el usuario del JWT (no de x-user-id) y pasa los filtros validados', async () => {
    const result = await get(`${url}&limit=20&cursor=opaco`).set('x-user-id', OTHER);

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ items: [], nextCursor: null });
    expect(result.headers['cache-control']).toBe('private, no-store');
    expect(mocks.list).toHaveBeenCalledWith(
      { serverId: SERVER, kind: 'image', limit: 20, cursor: 'opaco' },
      USER,
    );
  });

  it('usa 50 por página si no se pide otro límite', async () => {
    await get(`/messages/media?serverId=${SERVER.toUpperCase()}&kind=file`);
    expect(mocks.list).toHaveBeenCalledWith(
      { serverId: SERVER, kind: 'file', limit: 50, cursor: undefined },
      USER,
    );
  });

  it.each([
    ['sin token', ''],
    ['token inválido', 'Bearer basura'],
    ['token de refresh', `Bearer ${token({ type: 'refresh' })}`],
  ])('401 %s', async (_name, auth) => {
    const result = await get(url, auth);
    expect(result.status).toBe(401);
    expect(result.body.error.code).toBe('unauthorized');
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('401 con un token revocado', async () => {
    mocks.revoked.mockResolvedValueOnce(true);
    expect((await get(url)).status).toBe(401);
  });

  it.each([
    ['sin serverId', '/messages/media?kind=image'],
    ['serverId inválido', '/messages/media?serverId=x&kind=image'],
    ['sin kind', `/messages/media?serverId=${SERVER}`],
    ['kind gif', `/messages/media?serverId=${SERVER}&kind=gif`],
    ['límite chico', `${url}&limit=9`],
    ['límite grande', `${url}&limit=101`],
    ['límite no numérico', `${url}&limit=1e2`],
    ['cursor vacío', `${url}&cursor=`],
    ['parámetro desconocido', `${url}&q=hola`],
    ['parámetro repetido', `${url}&kind=video`],
  ])('400 %s', async (_name, path) => {
    const result = await get(path);
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('invalid_query');
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('responde los errores de la galería con su status y código', async () => {
    mocks.list.mockRejectedValueOnce(new MediaGalleryError(403, 'forbidden', 'server is not accessible'));
    const result = await get(url);
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: { code: 'forbidden', message: 'server is not accessible' } });
  });

  it('503 ante un error inesperado', async () => {
    mocks.list.mockRejectedValueOnce(new Error('cassandra down'));
    const result = await get(url);
    expect(result.status).toBe(503);
    expect(result.body.error.code).toBe('media_gallery_unavailable');
  });
});
