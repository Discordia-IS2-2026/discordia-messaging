import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../config/index.js';
import type * as ActivityModule from '../data/activity.js';
import type * as ChannelsModule from '../data/channels.js';
import type * as DirectModule from '../data/direct.js';
import type * as ForwardModule from '../data/forward.js';
import type * as MembershipModule from '../infra/membership.js';
import type * as MessagesModule from '../data/messages.js';

const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  checkChannelMembership: vi.fn(),
  resolveMentions: vi.fn(),
  sendMessage: vi.fn(),
  editMessage: vi.fn(),
  publishEvent: vi.fn(),
  purgeMessage: vi.fn(),
  recordActivityMessage: vi.fn(),
  loadForwardSource: vi.fn(),
  copyForwardAttachments: vi.fn(),
  discardForwardCopies: vi.fn(),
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
  editMessage: mocks.editMessage,
}));
vi.mock('../data/direct.js', async (importOriginal) => ({
  ...(await importOriginal<typeof DirectModule>()),
  sendDirectMessage: mocks.sendDirectMessage,
}));
vi.mock('../data/forward.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ForwardModule>()),
  loadForwardSource: mocks.loadForwardSource,
  copyForwardAttachments: mocks.copyForwardAttachments,
  discardForwardCopies: mocks.discardForwardCopies,
}));
vi.mock('../infra/revocation.js', () => ({ isTokenRevoked: mocks.revoked }));
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));

import { ForwardError } from '../data/forward.js';
import { ForwardedNotEditableError } from '../data/messages.js';
import { createApp } from './server.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const SOURCE_CHANNEL = '22222222-3333-4444-5555-666666666666';
const CONVERSATION = '33333333-4444-5555-6666-777777777777';
const SERVER = '99999999-8888-4777-8666-555555555555';
const MESSAGE_ID = '581d3c50-bccb-11f1-8de9-0242ac120002';
const SOURCE_ID = '481d3c50-bccb-11f1-8de9-0242ac120002';
const AUTHOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RECIPIENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BASE = 'http://storage.test/discordia-media';
const ORIGINAL_FILE = {
  url: `${BASE}/attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png`,
  name: 'foto.png', contentType: 'image/png', sizeBytes: 10,
};
const COPIED_FILE = { ...ORIGINAL_FILE, url: `${BASE}/attachment/1e2d3c4b-5a69-4788-9a0b-c1d2e3f4a5b6.png` };
const SOURCE = {
  serverId: SERVER, serverName: 'Discordia', channelId: SOURCE_CHANNEL, channelName: 'general', messageId: SOURCE_ID,
};

const token = `Bearer ${jwt.sign({ sub: AUTHOR, type: 'access' }, config.jwtSecret, { expiresIn: '1h' })}`;
const app = createApp();

const snapshot = (overrides: Record<string, unknown> = {}) => ({
  content: 'hola <@cccccccc-cccc-4ccc-8ccc-cccccccccccc>',
  attachments: [ORIGINAL_FILE],
  forwarded: { source: SOURCE },
  ...overrides,
});

const sentMessage = (overrides: Record<string, unknown> = {}) => ({
  messageId: MESSAGE_ID,
  channelId: CHANNEL,
  authorId: AUTHOR,
  content: snapshot().content,
  mentions: [],
  mentionedRoles: [],
  mentionsEveryone: false,
  replyTo: null,
  attachments: [COPIED_FILE],
  forwarded: { source: SOURCE },
  edited: false,
  deleted: false,
  createdAt: '2026-11-22T00:00:00.000Z',
  reactionsCount: 0,
  clientMsgId: 'c-1',
  ...overrides,
});

const forwardFromChannel = { messageId: SOURCE_ID, channelId: SOURCE_CHANNEL, showSource: true };

const post = (body: Record<string, unknown>) =>
  request(app).post(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR).send(body);

const originalBase = config.mediaPublicBaseUrl;

beforeEach(() => {
  vi.resetAllMocks();
  config.mediaPublicBaseUrl = BASE;
  mocks.isChannelDeleted.mockResolvedValue(false);
  mocks.checkChannelMembership.mockResolvedValue({
    allowed: true,
    serverId: SERVER,
    permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
    blockedWords: [],
  });
  mocks.resolveMentions.mockResolvedValue({ userIds: [], roleIds: [], everyone: false });
  mocks.loadForwardSource.mockResolvedValue(snapshot());
  mocks.copyForwardAttachments.mockImplementation(async (original: ReturnType<typeof snapshot>) => ({
    ...original, attachments: [COPIED_FILE],
  }));
  mocks.sendMessage.mockResolvedValue({ message: sentMessage(), wasReplayed: false });
  mocks.publishEvent.mockResolvedValue(undefined);
  mocks.revoked.mockResolvedValue(false);
});

afterEach(() => {
  config.mediaPublicBaseUrl = originalBase;
  vi.unstubAllGlobals();
});

describe('POST /channels/:channelId/messages con forward', () => {
  it('manda la copia del original con la marca de reenvío y la publica', async () => {
    const res = await post({ clientMsgId: 'c-1', forward: forwardFromChannel });

    expect(res.status).toBe(201);
    expect(res.body.forwarded).toEqual({ source: SOURCE });
    expect(mocks.loadForwardSource).toHaveBeenCalledWith(
      { messageId: SOURCE_ID, channelId: SOURCE_CHANNEL, showSource: true },
      AUTHOR,
    );
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: snapshot().content,
        attachments: [COPIED_FILE],
        forwarded: { source: SOURCE },
        replyTo: null,
        poll: null,
      }),
    );
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.created',
      expect.objectContaining({ forwarded: { source: SOURCE }, attachments: [COPIED_FILE] }),
    );
    expect(mocks.discardForwardCopies).not.toHaveBeenCalled();
  });

  it('no vuelve a mencionar a nadie: las menciones del original quedan como texto', async () => {
    await post({ clientMsgId: 'c-1', forward: forwardFromChannel });

    expect(mocks.resolveMentions).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ mentions: [], mentionedRoles: [], mentionsEveryone: false }),
    );
  });

  it('el destino se valida antes de leer el original', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, serverId: SERVER, permissions: ['VIEW_CHANNEL'], blockedWords: [],
    });

    const res = await post({ clientMsgId: 'c-1', forward: forwardFromChannel });

    expect(res.status).toBe(403);
    expect(mocks.loadForwardSource).not.toHaveBeenCalled();
    expect(mocks.copyForwardAttachments).not.toHaveBeenCalled();
  });

  it('el filtro de palabras del servidor destino aplica al texto reenviado (sin copiar archivos)', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, serverId: SERVER, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'], blockedWords: ['hola'],
    });

    const res = await post({ clientMsgId: 'c-1', forward: forwardFromChannel });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('blocked_words');
    expect(mocks.copyForwardAttachments).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('original inaccesible → el error del reenvío tal cual', async () => {
    mocks.loadForwardSource.mockRejectedValue(
      new ForwardError(404, 'forward_source_not_found', 'not found'),
    );

    const res = await post({ clientMsgId: 'c-1', forward: forwardFromChannel });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('forward_source_not_found');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('un reintento ya procesado descarta las copias nuevas', async () => {
    mocks.sendMessage.mockResolvedValue({ message: sentMessage(), wasReplayed: true });

    const res = await post({ clientMsgId: 'c-1', forward: forwardFromChannel });

    expect(res.status).toBe(200);
    expect(mocks.discardForwardCopies).toHaveBeenCalledWith([COPIED_FILE]);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('si falla el envío, borra las copias', async () => {
    mocks.sendMessage.mockRejectedValue(new Error('cassandra down'));

    const res = await post({ clientMsgId: 'c-1', forward: forwardFromChannel });

    expect(res.status).toBe(500);
    expect(mocks.discardForwardCopies).toHaveBeenCalledWith([COPIED_FILE]);
  });

  it.each([
    ['texto propio', { content: 'hola' }],
    ['respuesta', { replyToMessageId: SOURCE_ID }],
    ['gif', { gif: { id: 'abc' } }],
  ])('un reenvío con %s → 400 invalid_forward', async (_label, extra) => {
    const res = await post({ clientMsgId: 'c-1', forward: forwardFromChannel, ...extra });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_forward');
    expect(mocks.checkChannelMembership).not.toHaveBeenCalled();
  });

  it('forward mal formado → 400 invalid_forward', async () => {
    const res = await post({ clientMsgId: 'c-1', forward: { messageId: SOURCE_ID } });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_forward');
  });
});

describe('PATCH de un mensaje reenviado', () => {
  it('no se edita: 400 forwarded_message_not_editable', async () => {
    mocks.editMessage.mockRejectedValue(new ForwardedNotEditableError());

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'otro' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('forwarded_message_not_editable');
  });
});

describe('authorization of forwarded custom emojis', () => {
  const original = { billing: config.billingServiceUrl, servers: config.serversServiceUrl, skip: config.skipMembershipCheck };
  const ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const custom = `<:party_blob:${ID}>`;
  beforeEach(() => {
    config.billingServiceUrl = 'http://billing:4060';
    config.serversServiceUrl = 'http://servers:4020';
    config.skipMembershipCheck = false;
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-shared-secret');
    mocks.loadForwardSource.mockResolvedValue(snapshot({ content: custom }));
    mocks.sendDirectMessage.mockResolvedValue({
      message: { ...sentMessage(), conversationId: CONVERSATION }, wasReplayed: false,
    });
    vi.stubGlobal('fetch', mocks.fetch);
  });
  afterEach(() => {
    config.billingServiceUrl = original.billing;
    config.serversServiceUrl = original.servers;
    config.skipMembershipCheck = original.skip;
    vi.unstubAllEnvs();
  });
  it.each([
    { direct: false, fromDirect: false }, { direct: false, fromDirect: true },
    { direct: true, fromDirect: false }, { direct: true, fromDirect: true },
  ])('validates a new copy before any attachment side effect: %j', async ({ direct, fromDirect }) => {
    const forward = fromDirect ? { messageId: SOURCE_ID, conversationId: CONVERSATION } : forwardFromChannel;
    for (const status of [403, 503, 200]) {
      mocks.copyForwardAttachments.mockClear();
      mocks.sendMessage.mockClear();
      mocks.sendDirectMessage.mockClear();
      mocks.publishEvent.mockClear();
      mocks.fetch.mockImplementation(async (url) => {
        if (String(url).startsWith('http://servers:')) {
          return Response.json({ emojis: [{ id: ID, serverId: SOURCE_CHANNEL, name: 'party_blob', animated: false }] });
        }
        if (String(url).startsWith('http://billing:')) {
          if (status === 503) throw new Error('Billing offline');
          return Response.json({ data: status === 403 ? { active: false, validUntil: null } :
            { active: true, validUntil: new Date(Date.now() + 60000).toISOString() } });
        }
        return Response.json([{ id: RECIPIENT }]);
      });
      const response = direct
        ? await request(app).post('/direct-messages').set('authorization', token)
          .send({ recipientId: RECIPIENT, clientMsgId: 'forward-custom', forward })
        : await post({ clientMsgId: 'forward-custom', forward });
      expect(response.status).toBe(status === 200 ? 201 : status);
      if (status !== 200) {
        expect(mocks.copyForwardAttachments).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
        expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
        expect(mocks.publishEvent).not.toHaveBeenCalled();
      } else expect(mocks.copyForwardAttachments).toHaveBeenCalledTimes(1);
    }
  });
  it('normalizes unavailable forwarded emojis, without consulting Billing', async () => {
    mocks.fetch.mockResolvedValue(Response.json({ emojis: [] }));
    expect((await post({ clientMsgId: 'forward-deleted', forward: forwardFromChannel })).status).toBe(201);
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: ':party_blob:' }));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
  it('does not consult Billing when forwarding an emoji back to its origin', async () => {
    mocks.fetch.mockResolvedValue(Response.json({ emojis: [{ id: ID, serverId: SERVER, name: 'party_blob', animated: false }] }));
    expect((await post({ clientMsgId: 'forward-local', forward: forwardFromChannel })).status).toBe(201);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('POST /direct-messages con forward', () => {
  const dm = (overrides: Record<string, unknown> = {}) => ({
    conversationId: 'dddddddd-dddd-5ddd-8ddd-dddddddddddd', messageId: MESSAGE_ID, authorId: AUTHOR,
    content: 'secreto', attachments: [COPIED_FILE], forwarded: { source: null }, edited: false, deleted: false,
    createdAt: '2026-11-22T00:00:00.000Z', reactionsCount: 0, clientMsgId: 'c-1', ...overrides,
  });

  beforeEach(() => {
    // users: el destinatario existe.
    vi.stubGlobal('fetch', mocks.fetch);
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => [{ id: RECIPIENT }] });
    mocks.sendDirectMessage.mockResolvedValue({ message: dm(), wasReplayed: false, wasCreated: true });
  });

  const send = (body: Record<string, unknown>) =>
    request(app).post('/direct-messages').set('authorization', token)
      .send({ recipientId: RECIPIENT, clientMsgId: 'c-1', ...body });

  it('reenvía un mensaje de otro chat privado, sin origen', async () => {
    mocks.loadForwardSource.mockResolvedValue(snapshot({ content: 'secreto', forwarded: { source: null } }));

    const res = await send({ forward: { messageId: SOURCE_ID, conversationId: CONVERSATION, showSource: true } });

    expect(res.status).toBe(201);
    expect(res.body.forwarded).toEqual({ source: null });
    expect(mocks.loadForwardSource).toHaveBeenCalledWith(
      { messageId: SOURCE_ID, conversationId: CONVERSATION, showSource: true },
      AUTHOR,
    );
    expect(mocks.sendDirectMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'secreto', attachments: [COPIED_FILE], forwarded: { source: null } }),
    );
  });

  it('reenvía un mensaje de un canal a un chat privado, con origen', async () => {
    const res = await send({ forward: forwardFromChannel });

    expect(res.status).toBe(201);
    expect(mocks.sendDirectMessage).toHaveBeenCalledWith(
      expect.objectContaining({ forwarded: { source: SOURCE } }),
    );
    expect(mocks.discardForwardCopies).toHaveBeenCalledWith([]);
  });

  it('un reintento usa los adjuntos guardados y descarta las copias nuevas', async () => {
    mocks.sendDirectMessage.mockResolvedValue({
      message: dm({ attachments: [ORIGINAL_FILE] }), wasReplayed: true, wasCreated: false,
    });

    const res = await send({ forward: forwardFromChannel });

    expect(res.status).toBe(200);
    expect(mocks.discardForwardCopies).toHaveBeenCalledWith([COPIED_FILE]);
  });

  it('bloqueado: el error del envío y las copias se borran', async () => {
    const { DirectError } = await import('../data/direct.js');
    mocks.sendDirectMessage.mockRejectedValue(
      new DirectError(403, 'direct_message_blocked', 'cannot send direct messages to this user'),
    );

    const res = await send({ forward: forwardFromChannel });

    expect(res.status).toBe(403);
    expect(mocks.discardForwardCopies).toHaveBeenCalledWith([COPIED_FILE]);
  });

  it('original inaccesible → 404 forward_source_not_found', async () => {
    mocks.loadForwardSource.mockRejectedValue(
      new ForwardError(404, 'forward_source_not_found', 'not found'),
    );

    const res = await send({ forward: forwardFromChannel });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('forward_source_not_found');
  });

  it('con texto propio → 400 invalid_forward', async () => {
    const res = await send({ content: 'hola', forward: forwardFromChannel });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_forward');
    expect(mocks.loadForwardSource).not.toHaveBeenCalled();
  });
});
