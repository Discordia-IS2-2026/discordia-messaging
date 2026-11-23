import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../config/index.js';
import type * as ActivityModule from '../data/activity.js';
import type * as ChannelsModule from '../data/channels.js';
import type * as DirectModule from '../data/direct.js';
import type * as GiphyModule from '../infra/giphy.js';
import type * as MembershipModule from '../infra/membership.js';
import type * as MessagesModule from '../data/messages.js';

const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  checkChannelMembership: vi.fn(),
  resolveMentions: vi.fn(),
  sendMessage: vi.fn(),
  publishEvent: vi.fn(),
  purgeMessage: vi.fn(),
  recordActivityMessage: vi.fn(),
  getMediaObject: vi.fn(),
  getGif: vi.fn(),
  searchGifs: vi.fn(),
  trendingGifs: vi.fn(),
  sendDirectMessage: vi.fn(),
  revoked: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('../data/activity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ActivityModule>()),
  recordActivityMessage: mocks.recordActivityMessage,
}));
vi.mock('../data/purge.js', () => ({ purgeMessage: mocks.purgeMessage }));
vi.mock('../data/channels.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ChannelsModule>()),
  isChannelDeleted: mocks.isChannelDeleted,
}));
vi.mock('../infra/membership.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MembershipModule>()),
  checkChannelMembership: mocks.checkChannelMembership,
}));
vi.mock('../infra/mentions.js', () => ({ resolveMentions: mocks.resolveMentions }));
vi.mock('../data/messages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MessagesModule>()),
  sendMessage: mocks.sendMessage,
}));
vi.mock('../data/direct.js', async (importOriginal) => ({
  ...(await importOriginal<typeof DirectModule>()),
  sendDirectMessage: mocks.sendDirectMessage,
}));
vi.mock('../infra/media.js', () => ({
  getMediaObject: mocks.getMediaObject,
  deleteMediaObjects: vi.fn(),
  MediaUnavailableError: class extends Error {},
}));
vi.mock('../infra/giphy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof GiphyModule>()),
  getGif: mocks.getGif,
  searchGifs: mocks.searchGifs,
  trendingGifs: mocks.trendingGifs,
}));
vi.mock('../infra/revocation.js', () => ({ isTokenRevoked: mocks.revoked }));
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));

import { GiphyUnavailableError } from '../infra/giphy.js';
import { createApp } from './server.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const MESSAGE_ID = '581d3c50-bccb-11f1-8de9-0242ac120002';
const AUTHOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RECIPIENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BASE = 'http://storage.test/discordia-media';
const IMAGE = { url: `${BASE}/attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png`, name: 'foto.png' };

const GIF = {
  id: 'abc123',
  title: 'Dancing Cat GIF',
  url: 'https://media2.giphy.com/media/abc123/giphy.mp4',
  previewUrl: 'https://media2.giphy.com/media/abc123/200.mp4',
  stillUrl: 'https://media2.giphy.com/media/abc123/giphy_s.gif',
  gifUrl: 'https://media2.giphy.com/media/abc123/200.gif',
  previewGifUrl: 'https://media2.giphy.com/media/abc123/100.gif',
  width: 480,
  height: 270,
  sizeBytes: 123456,
};
const STORED_GIF = {
  kind: 'gif',
  provider: 'giphy',
  providerId: 'abc123',
  url: GIF.url,
  name: 'Dancing Cat GIF',
  contentType: 'video/mp4',
  sizeBytes: 123456,
  stillUrl: GIF.stillUrl,
  gifUrl: GIF.gifUrl,
  width: 480,
  height: 270,
};

const token = `Bearer ${jwt.sign({ sub: AUTHOR, type: 'access' }, config.jwtSecret, { expiresIn: '1h' })}`;
const app = createApp();

const sentMessage = (overrides: Record<string, unknown> = {}) => ({
  messageId: MESSAGE_ID,
  channelId: CHANNEL,
  authorId: AUTHOR,
  content: '',
  mentions: [],
  mentionedRoles: [],
  mentionsEveryone: false,
  replyTo: null,
  attachments: [STORED_GIF],
  edited: false,
  deleted: false,
  createdAt: '2026-11-22T00:00:00.000Z',
  reactionsCount: 0,
  clientMsgId: 'c-1',
  ...overrides,
});

const post = (body: Record<string, unknown>) =>
  request(app).post(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR).send(body);

const originalBase = config.mediaPublicBaseUrl;

beforeEach(() => {
  vi.resetAllMocks();
  config.mediaPublicBaseUrl = BASE;
  mocks.isChannelDeleted.mockResolvedValue(false);
  mocks.checkChannelMembership.mockResolvedValue({
    allowed: true,
    serverId: '99999999-8888-4777-8666-555555555555',
    permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
  });
  mocks.resolveMentions.mockResolvedValue({ userIds: [], roleIds: [], everyone: false });
  mocks.getGif.mockImplementation(async (id: string) => (id === GIF.id ? GIF : null));
  mocks.sendMessage.mockResolvedValue({ message: sentMessage(), wasReplayed: false });
  mocks.publishEvent.mockResolvedValue(undefined);
  mocks.revoked.mockResolvedValue(false);
});

afterEach(() => {
  config.mediaPublicBaseUrl = originalBase;
  vi.unstubAllGlobals();
});

describe('POST /channels/:channelId/messages con gif', () => {
  it('resuelve el GIF contra GIPHY, lo guarda como adjunto kind "gif" y lo publica', async () => {
    const res = await post({ clientMsgId: 'c-1', content: '', gif: { id: 'abc123' } });

    expect(res.status).toBe(201);
    expect(mocks.getGif).toHaveBeenCalledWith('abc123');
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: '', attachments: [STORED_GIF] }),
    );
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.created',
      expect.objectContaining({ attachments: [STORED_GIF] }),
    );
  });

  it('acepta texto junto con el GIF', async () => {
    const res = await post({ clientMsgId: 'c-1', content: 'jaja', gif: { id: 'abc123' } });

    expect(res.status).toBe(201);
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'jaja' }));
  });

  it('las URLs vienen de GIPHY: lo que mande el cliente además del id se ignora', async () => {
    await post({ clientMsgId: 'c-1', content: '', gif: { id: 'abc123', url: 'https://evil.test/x.mp4' } });

    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [expect.objectContaining({ url: GIF.url })] }),
    );
  });

  it('un id con forma inválida es 400 invalid_gif antes de tocar la membresía', async () => {
    const res = await post({ clientMsgId: 'c-1', content: '', gif: { id: '../../x' } });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_gif');
    expect(mocks.checkChannelMembership).not.toHaveBeenCalled();
  });

  it('GIF y archivos juntos → 400 invalid_gif', async () => {
    const res = await post({ clientMsgId: 'c-1', content: '', gif: { id: 'abc123' }, attachments: [IMAGE] });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_gif');
  });

  it('una encuesta no lleva GIF', async () => {
    const res = await post({
      clientMsgId: 'c-1',
      poll: { question: '¿Pizza?', answers: [{ text: 'Sí' }, { text: 'No' }] },
      gif: { id: 'abc123' },
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_poll');
  });

  it('un GIF que GIPHY no tiene (o supera el rating) es 400 gif_not_found, sin persistir', async () => {
    const res = await post({ clientMsgId: 'c-1', content: '', gif: { id: 'nope' } });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('gif_not_found');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('sin permiso de envío no consulta a GIPHY', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: true, permissions: ['VIEW_CHANNEL'] });

    const res = await post({ clientMsgId: 'c-1', content: '', gif: { id: 'abc123' } });

    expect(res.status).toBe(403);
    expect(mocks.getGif).not.toHaveBeenCalled();
  });

  it('GIPHY caído o sin configurar → 503', async () => {
    mocks.getGif.mockRejectedValue(new GiphyUnavailableError('gifs_unavailable', 'gifs are not configured'));

    const res = await post({ clientMsgId: 'c-1', content: '', gif: { id: 'abc123' } });

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('gifs_unavailable');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });
});

describe('POST /direct-messages con gif', () => {
  const dm = {
    conversationId: 'dddddddd-dddd-5ddd-8ddd-dddddddddddd', messageId: MESSAGE_ID, authorId: AUTHOR,
    content: '', attachments: [STORED_GIF], edited: false, deleted: false,
    createdAt: '2026-11-22T00:00:00.000Z', reactionsCount: 0, clientMsgId: 'c-1',
  };

  beforeEach(() => {
    // users: el destinatario existe.
    vi.stubGlobal('fetch', mocks.fetch);
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => [{ id: RECIPIENT }] });
    mocks.sendDirectMessage.mockResolvedValue({ message: dm, wasReplayed: false, wasCreated: true });
  });

  const send = (body: Record<string, unknown>) =>
    request(app).post('/direct-messages').set('authorization', token)
      .send({ recipientId: RECIPIENT, clientMsgId: 'c-1', ...body });

  it('manda el GIF resuelto contra GIPHY', async () => {
    const res = await send({ content: '', gif: { id: 'abc123' } });

    expect(res.status).toBe(201);
    expect(mocks.sendDirectMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: '', attachments: [STORED_GIF] }),
    );
  });

  it('GIF inexistente → 400 gif_not_found', async () => {
    const res = await send({ content: '', gif: { id: 'nope' } });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('gif_not_found');
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
  });

  it('GIF con archivos → 400 invalid_gif', async () => {
    const res = await send({ content: '', gif: { id: 'abc123' }, attachments: [IMAGE] });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_gif');
  });
});

describe('GET /gifs/search y /gifs/trending', () => {
  const page = { results: [GIF], next: 24 };

  it('busca con los parámetros por defecto', async () => {
    mocks.searchGifs.mockResolvedValue(page);

    const res = await request(app).get('/gifs/search?q=gato').set('authorization', token);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(page);
    expect(mocks.searchGifs).toHaveBeenCalledWith('gato', 24, 0);
  });

  it('pasa limit y offset', async () => {
    mocks.trendingGifs.mockResolvedValue({ results: [], next: null });

    const res = await request(app).get('/gifs/trending?limit=10&offset=20').set('authorization', token);

    expect(res.status).toBe(200);
    expect(mocks.trendingGifs).toHaveBeenCalledWith(10, 20);
  });

  it('sin token → 401', async () => {
    const res = await request(app).get('/gifs/trending');

    expect(res.status).toBe(401);
    expect(mocks.trendingGifs).not.toHaveBeenCalled();
  });

  it('token revocado → 401', async () => {
    mocks.revoked.mockResolvedValue(true);

    const res = await request(app).get('/gifs/trending').set('authorization', token);

    expect(res.status).toBe(401);
  });

  it.each([
    ['/gifs/search', 'sin q'],
    ['/gifs/search?q=', 'q vacía'],
    [`/gifs/search?q=${'a'.repeat(51)}`, 'q demasiado larga'],
    ['/gifs/search?q=a&q=b', 'q repetida'],
    ['/gifs/trending?limit=0', 'limit 0'],
    ['/gifs/trending?limit=51', 'limit > 50'],
    ['/gifs/trending?offset=-1', 'offset negativo'],
  ])('%s (%s) → 400 invalid_query', async (path) => {
    const res = await request(app).get(path).set('authorization', token);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_query');
  });

  it('GIPHY sin configurar → 503 gifs_unavailable', async () => {
    mocks.searchGifs.mockRejectedValue(new GiphyUnavailableError('gifs_unavailable', 'gifs are not configured'));

    const res = await request(app).get('/gifs/search?q=gato').set('authorization', token);

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('gifs_unavailable');
  });
});
