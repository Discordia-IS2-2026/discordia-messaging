import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../config/index.js';
import type * as ChannelsModule from '../data/channels.js';
import type * as MessagesModule from '../data/messages.js';
import type * as ReactionsModule from '../data/reactions.js';

const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  checkChannelMembership: vi.fn(),
  sendMessage: vi.fn(),
  editMessage: vi.fn(),
  addReaction: vi.fn(),
  publishEvent: vi.fn(),
  recordActivityMessage: vi.fn(),
}));

vi.mock('../data/activity.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordActivityMessage: mocks.recordActivityMessage,
}));
vi.mock('../data/channels.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ChannelsModule>()),
  isChannelDeleted: mocks.isChannelDeleted,
}));
vi.mock('../infra/membership.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  checkChannelMembership: mocks.checkChannelMembership,
}));
vi.mock('../data/messages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MessagesModule>()),
  sendMessage: mocks.sendMessage,
  editMessage: mocks.editMessage,
}));
vi.mock('../data/reactions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactionsModule>()),
  addReaction: mocks.addReaction,
}));
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));

import { createApp } from './server.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const MESSAGE_ID = '22222222-3333-4444-5555-666666666666';
const AUTHOR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const ACTIVE = '0b0f7c4e-8e57-4b3c-9d8e-2a3c1d9f0a11';
const DELETED = '5d6f9a10-1b2c-4d3e-8f90-abcdefabcdef';

const app = createApp();
const fetchMock = vi.fn<typeof fetch>();
const usable = [{ id: ACTIVE, serverId: CHANNEL, name: 'party_blob', animated: false }];

describe('custom emojis in channel messages and reactions', () => {
  const originalUrl = config.serversServiceUrl;
  const originalSkip = config.skipMembershipCheck;

  beforeEach(() => {
    vi.clearAllMocks();
    config.serversServiceUrl = 'http://servers:4020';
    config.skipMembershipCheck = false;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      const ids = url.searchParams.get('ids')!.split(',');
      return Response.json({ emojis: usable.filter((emoji) => ids.includes(emoji.id)) });
    });
    vi.stubGlobal('fetch', fetchMock);
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true,
      permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      blockedWords: [],
      serverId: CHANNEL,
    });
    mocks.sendMessage.mockImplementation(async (input: { content: string }) => ({
      message: { messageId: MESSAGE_ID, channelId: CHANNEL, authorId: AUTHOR, content: input.content },
      wasReplayed: false,
    }));
    mocks.addReaction.mockResolvedValue({
      channelId: CHANNEL, messageId: MESSAGE_ID, emoji: 'x', userId: AUTHOR, added: true,
    });
  });

  afterEach(() => {
    config.serversServiceUrl = originalUrl;
    config.skipMembershipCheck = originalSkip;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('CA1: guarda un emoji disponible y deja como texto uno eliminado (CA3)', async () => {
    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'c1', content: `gg <:party_blob:${ACTIVE}> <:viejo:${DELETED}>` });

    expect(res.status).toBe(201);
    expect(mocks.sendMessage.mock.calls[0]![0].content).toBe(`gg <:party_blob:${ACTIVE}> :viejo:`);
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.pathname).toBe('/internal/emojis');
    expect(url.searchParams.get('userId')).toBe(AUTHOR);
  });

  it('no llama a servers si el mensaje no tiene emojis personalizados', async () => {
    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'c2', content: 'hola :party_blob: 👍' });
    expect(res.status).toBe(201);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('editar también pasa por la validación', async () => {
    mocks.editMessage.mockImplementation(async (input) => {
      const content = await input.authorizeContent(input.newContent, 'viejo');
      return { messageId: MESSAGE_ID, channelId: CHANNEL, authorId: AUTHOR, content };
    });
    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: `<:viejo:${DELETED}>` });
    expect(res.status).toBe(200);
    expect(res.body.content).toBe(':viejo:');
  });

  it('reacciona con un emoji disponible; uno eliminado o con otro nombre da 422 unknown_emoji', async () => {
    const put = (emoji: string) =>
      request(app)
        .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(emoji)}`)
        .set('x-user-id', AUTHOR);

    expect((await put(`<:party_blob:${ACTIVE}>`)).status).toBe(201);
    for (const emoji of [`<:viejo:${DELETED}>`, `<:otro_nombre:${ACTIVE}>`, `<a:party_blob:${ACTIVE}>`]) {
      const res = await put(emoji);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('unknown_emoji');
    }
    expect(mocks.addReaction).toHaveBeenCalledTimes(1);
    // Un emoji Unicode no consulta a servers.
    fetchMock.mockClear();
    expect((await put('👍')).status).toBe(201);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('si servers no responde, 503 y no se guarda nada', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const send = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'c3', content: `<:party_blob:${ACTIVE}>` });
    expect(send.status).toBe(503);
    expect(send.body.error.code).toBe('emoji_lookup_unavailable');
    const react = await request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(`<:party_blob:${ACTIVE}>`)}`)
      .set('x-user-id', AUTHOR);
    expect(react.status).toBe(503);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalled();
  });

  it.each([403, 503])('protege envío, edición y reacción externa con respuesta %s de autorización', async (status) => {
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-internal-secret');
    const oldBilling = config.billingServiceUrl;
    config.billingServiceUrl = 'http://billing:4060';
    try {
      fetchMock.mockImplementation(async (url) => {
        if (String(url).startsWith('http://servers:')) {
          return Response.json({ emojis: [{ ...usable[0], serverId: AUTHOR }] });
        }
        if (status === 503) throw new Error('Billing offline');
        return Response.json({ data: { active: false, validUntil: null } });
      });
      mocks.editMessage.mockImplementation(async (input) => {
        await input.authorizeContent(input.newContent, 'sin emojis');
      });
      const token = `<:party_blob:${ACTIVE}>`;
      const responses = [
        await request(app).post(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR)
          .send({ clientMsgId: 'external', content: token }),
        await request(app).patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`).set('x-user-id', AUTHOR)
          .send({ content: token }),
        await request(app).put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(token)}`)
          .set('x-user-id', AUTHOR),
      ];
      for (const response of responses) {
        expect(response.status).toBe(status);
        expect(response.body.error.code).toBe(status === 403 ? 'premium_required' : 'premium_verification_unavailable');
      }
      expect(mocks.sendMessage).not.toHaveBeenCalled();
      expect(mocks.addReaction).not.toHaveBeenCalled();
      expect(mocks.publishEvent).not.toHaveBeenCalled();
    } finally { config.billingServiceUrl = oldBilling; }
  });

  it('editar conserva emojis históricos eliminados sin consultar dependencias', async () => {
    const token = `<:viejo:${DELETED}>`;
    mocks.editMessage.mockImplementation(async (input) => ({
      messageId: MESSAGE_ID, channelId: CHANNEL, authorId: AUTHOR,
      content: await input.authorizeContent(input.newContent, token),
    }));
    fetchMock.mockRejectedValue(new Error('all dependencies offline'));
    const response = await request(app).patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR).send({ content: `corregido ${token}` });
    expect(response.status).toBe(200);
    expect(response.body.content).toBe(`corregido ${token}`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a completed send retry reauthorizes without duplicating writes when Billing later fails', async () => {
    const oldBilling = config.billingServiceUrl;
    config.billingServiceUrl = 'http://billing:4060';
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-secret');
    let offline = false;
    try {
      fetchMock.mockImplementation(async (url) => {
        if (String(url).startsWith('http://servers:')) return Response.json({ emojis: [{ ...usable[0], serverId: AUTHOR }] });
        if (offline) throw new Error('Billing offline');
        return Response.json({ data: { active: true, validUntil: new Date(Date.now() + 60000).toISOString() } });
      });
      const send = () => request(app).post(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR)
        .send({ clientMsgId: 'same-key', content: `<:party_blob:${ACTIVE}>` });
      expect((await send()).status).toBe(201);
      const publications = mocks.publishEvent.mock.calls.length;
      offline = true;
      expect((await send()).status).toBe(503);
      expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
      expect(mocks.publishEvent).toHaveBeenCalledTimes(publications);
    } finally { config.billingServiceUrl = oldBilling; }
  });
});
