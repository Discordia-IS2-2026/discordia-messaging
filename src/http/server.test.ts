import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../config/index.js';

import { ForbiddenMessageActionError } from '../data/messages.js';
import { InvalidCursorError } from '../data/history.js';
import { MembershipCheckError } from '../infra/membership.js';
import type * as ActivityModule from '../data/activity.js';
import type * as ChannelsModule from '../data/channels.js';
import type * as HistoryModule from '../data/history.js';
import type * as MembershipModule from '../infra/membership.js';
import type * as MessagesModule from '../data/messages.js';
import type * as ReactionsModule from '../data/reactions.js';
import type * as RepliesModule from '../data/replies.js';

const MESSAGE_ID = '22222222-3333-4444-5555-666666666666';

const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  requireMembership: vi.fn(),
  checkChannelMembership: vi.fn(),
  resolveMentions: vi.fn(),
  getMessages: vi.fn(),
  getMessagesAround: vi.fn(),
  sendMessage: vi.fn(),
  editMessage: vi.fn(),
  deleteMessage: vi.fn(),
  getMessageForReport: vi.fn(),
  addReaction: vi.fn(),
  getReactions: vi.fn(),
  removeReaction: vi.fn(),
  publishEvent: vi.fn(),
  purgeMessage: vi.fn(),
  recordActivityMessage: vi.fn(),
  resolveReplyTarget: vi.fn(),
}));

vi.mock('../data/activity.js', async (importOriginal) => ({
  ...await importOriginal<typeof ActivityModule>(),
  recordActivityMessage: mocks.recordActivityMessage,
}));

vi.mock('../data/purge.js', () => ({ purgeMessage: mocks.purgeMessage }));

vi.mock('../data/channels.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ChannelsModule>();
  return { ...actual, isChannelDeleted: mocks.isChannelDeleted };
});

vi.mock('../data/history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HistoryModule>();
  return { ...actual, getMessages: mocks.getMessages, getMessagesAround: mocks.getMessagesAround };
});

vi.mock('../infra/membership.js', async (importOriginal) => {
  const actual = await importOriginal<typeof MembershipModule>();
  return {
    ...actual,
    requireMembership: mocks.requireMembership,
    checkChannelMembership: mocks.checkChannelMembership,
  };
});

vi.mock('../infra/mentions.js', () => ({
  resolveMentions: mocks.resolveMentions,
}));

vi.mock('../data/messages.js', async (importOriginal) => {
  const actual = await importOriginal<typeof MessagesModule>();
  return {
    ...actual,
    sendMessage: mocks.sendMessage,
    editMessage: mocks.editMessage,
    deleteMessage: mocks.deleteMessage,
    getMessageForReport: mocks.getMessageForReport,
  };
});

vi.mock('../data/reactions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactionsModule>();
  return {
    ...actual,
    addReaction: mocks.addReaction,
    getReactions: mocks.getReactions,
    removeReaction: mocks.removeReaction,
  };
});

vi.mock('../data/replies.js', async (importOriginal) => ({
  ...await importOriginal<typeof RepliesModule>(),
  resolveReplyTarget: mocks.resolveReplyTarget,
}));

const jobs = vi.hoisted(() => ({ scheduleChannelEmbeds: vi.fn() }));
vi.mock('../jobs/link-embeds.js', () => jobs);
vi.mock('../infra/rabbitmq.js', () => ({
  publishEvent: mocks.publishEvent,
}));

import { createApp } from './server.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const SERVER_ID = '99999999-8888-4777-8666-555555555555';
const MENTIONED = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
const ROLE = 'dddddddd-eeee-ffff-0000-111111111111';

/** Payload (2º argumento) de la única llamada a publishEvent. */
const publishedPayload = (): Record<string, unknown> => {
  expect(mocks.publishEvent).toHaveBeenCalledTimes(1);
  return mocks.publishEvent.mock.calls[0]![1] as Record<string, unknown>;
};
const AUTHOR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const app = createApp();

describe('channel authorization through the real Servers adapter', () => {
  const originalUrl = config.serversServiceUrl;
  const originalSkip = config.skipMembershipCheck;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(async () => {
    vi.clearAllMocks();
    config.serversServiceUrl = 'http://servers:4020';
    config.skipMembershipCheck = false;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    const actual = await vi.importActual<typeof MembershipModule>('../infra/membership.js');
    mocks.checkChannelMembership.mockImplementation(actual.checkChannelMembership);
    mocks.requireMembership.mockImplementation(actual.requireMembership);
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.sendMessage.mockResolvedValue({ message: createdMessage, wasReplayed: false });
    mocks.getMessages.mockResolvedValue({ items: [], nextCursor: null, prevCursor: null });
  });

  afterEach(() => {
    config.serversServiceUrl = originalUrl;
    config.skipMembershipCheck = originalSkip;
    vi.unstubAllGlobals();
    mocks.checkChannelMembership.mockReset();
    mocks.requireMembership.mockReset();
  });

  const reply = (body: unknown) => {
    fetchMock.mockResolvedValue({ status: 200, json: async () => body } as Response);
  };
  const post = () => request(app).post(`/channels/${CHANNEL}/messages`)
    .set('x-user-id', AUTHOR).send({ clientMsgId: 'client-1', content: 'hola' });

  it.each([
    [true, true], [true, false], [false, true], [false, false],
  ])('VIEW_CHANNEL=%s SEND_MESSAGES=%s: history and publication', async (view, send) => {
    reply({ allowed: view, serverId: SERVER_ID, channelType: 'TEXT', permissions: [
      ...(view ? ['VIEW_CHANNEL'] : []), ...(send ? ['SEND_MESSAGES'] : []),
    ] });
    const history = await request(app).get(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR);
    expect(history.status).toBe(view ? 200 : 403);
    expect(mocks.getMessages).toHaveBeenCalledTimes(view ? 1 : 0);
    const result = await post();
    expect(result.status).toBe(view && send ? 201 : 403);
    expect(mocks.sendMessage).toHaveBeenCalledTimes(view && send ? 1 : 0);
    expect(mocks.publishEvent).toHaveBeenCalledTimes(view && send ? 1 : 0);
    expect(mocks.resolveMentions).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('applies the blockedWords returned by check-membership on every send (CA2)', async () => {
    const base = { allowed: true, serverId: SERVER_ID, channelType: 'TEXT',
      permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'] };
    reply({ ...base, blockedWords: ['hola'] });
    const blocked = await post();
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.words).toEqual(['hola']);
    expect(mocks.sendMessage).not.toHaveBeenCalled();

    // El moderador la quitó: el siguiente envío ya no la ve.
    reply({ ...base, blockedWords: [] });
    expect((await post()).status).toBe(201);
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    { allowed: true },
    { allowed: true, permissions: null },
    { allowed: true, permissions: 'SEND_MESSAGES' },
    { allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES', 1] },
    { allowed: true, permissions: ['SEND_MESSAGES'] },
    { allowed: true, permissions: ['ADMINISTRATOR'] },
  ])('does not infer sending authority from malformed/incomplete permissions: %j', async (body) => {
    reply(body);
    expect((await post()).status).toBe(403);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('uses the expanded effective permissions returned for owner/administrator', async () => {
    reply({ allowed: true, permissions: ['ADMINISTRATOR', 'VIEW_CHANNEL', 'SEND_MESSAGES'] });
    expect((await post()).status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['network', 'timeout', '500', 'malformed', '403'])(
    'fails closed without publication on Servers failure: %s', async (failure) => {
      if (failure === 'network' || failure === 'timeout') {
        fetchMock.mockRejectedValue(failure === 'timeout'
          ? new DOMException('timed out', 'TimeoutError') : new Error('ECONNREFUSED'));
      } else if (failure === 'malformed') {
        reply(null);
      } else {
        fetchMock.mockResolvedValue({ status: Number(failure) } as Response);
      }
      expect((await post()).status).toBe(failure === '403' ? 403 : 500);
      expect(mocks.sendMessage).not.toHaveBeenCalled();
      expect(mocks.publishEvent).not.toHaveBeenCalled();
    },
  );
});

describe('GET /channels/:channelId/messages', () => {
  beforeEach(() => {
    mocks.getMessages.mockReset();
    mocks.getMessagesAround.mockReset();
    mocks.sendMessage.mockReset();
    mocks.editMessage.mockReset();
    mocks.deleteMessage.mockReset();
    mocks.publishEvent.mockReset();
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.requireMembership.mockReset();
    mocks.requireMembership.mockResolvedValue(true);
  });

  it('loads the requested message window only for channel members', async () => {
    const page = { items: [{ messageId: MESSAGE_ID }], nextCursor: null, prevCursor: null };
    mocks.getMessagesAround.mockResolvedValue(page);
    const url = `/channels/${CHANNEL}/messages?around=${MESSAGE_ID}`;
    expect((await request(app).get(url).set('x-user-id', AUTHOR)).body).toEqual(page);
    expect(mocks.getMessagesAround).toHaveBeenCalledWith(CHANNEL, MESSAGE_ID);
    expect(mocks.getMessages).not.toHaveBeenCalled();

    mocks.requireMembership.mockResolvedValue(false);
    expect((await request(app).get(url).set('x-user-id', AUTHOR)).status).toBe(403);
    expect(mocks.getMessagesAround).toHaveBeenCalledTimes(1);
  });

  it('returns 404 when the requested message no longer exists', async () => {
    mocks.getMessagesAround.mockResolvedValue(null);
    const response = await request(app)
      .get(`/channels/${CHANNEL}/messages?around=${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);
    expect(response.status).toBe(404);
  });

  it('rejects invalid target ids and conflicting history cursors', async () => {
    const base = `/channels/${CHANNEL}/messages`;
    expect((await request(app).get(`${base}?around=`).set('x-user-id', AUTHOR)).status).toBe(400);
    expect((await request(app).get(`${base}?around=${MESSAGE_ID}&cursor=${MESSAGE_ID}`).set('x-user-id', AUTHOR)).status).toBe(400);
    mocks.getMessagesAround.mockRejectedValue(new InvalidCursorError('invalid cursor'));
    expect((await request(app).get(`${base}?around=bad`).set('x-user-id', AUTHOR)).status).toBe(400);
  });

  it('devuelve 200 con la página del historial', async () => {
    const page = { items: [], nextCursor: null, prevCursor: null };
    mocks.getMessages.mockResolvedValue(page);

    const res = await request(app).get(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(page);
    expect(mocks.getMessages).toHaveBeenCalledWith({
      channelId: CHANNEL,
      cursor: null,
      direction: 'before',
      limit: 50,
    });
  });

  it.each([['channelId que no es uuid', 'not-a-uuid']])(
    'rechaza con 400: %s',
    async (_name, channelId) => {
      const res = await request(app)
        .get(`/channels/${channelId ?? CHANNEL}/messages`)
        .set('x-user-id', AUTHOR);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_channel_id');
      expect(mocks.getMessages).not.toHaveBeenCalled();
    },
  );

  it('rechaza limit fuera de rango con 400', async () => {
    for (const limit of ['0', '101', 'abc']) {
      const res = await request(app)
        .get(`/channels/${CHANNEL}/messages?limit=${limit}`)
        .set('x-user-id', AUTHOR);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_limit');
    }
  });

  it('rechaza direction inválida con 400', async () => {
    const res = await request(app)
      .get(`/channels/${CHANNEL}/messages?direction=sideways`)
      .set('x-user-id', AUTHOR);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_direction');
  });

  it('pasando el header faltante devuelve missing_author', async () => {
    const res = await request(app).get(`/channels/${CHANNEL}/messages`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('missing_author');
  });

  it('devuelve 404 channel_deleted si el canal está borrado', async () => {
    mocks.isChannelDeleted.mockResolvedValue(true);

    const res = await request(app).get(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('channel_deleted');
    expect(mocks.requireMembership).not.toHaveBeenCalled();
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('devuelve 403 si el usuario no es miembro', async () => {
    mocks.requireMembership.mockResolvedValue(false);

    const res = await request(app).get(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('mapea un cursor inválido a 400 invalid_cursor', async () => {
    mocks.getMessages.mockRejectedValue(new InvalidCursorError('invalid cursor'));

    const res = await request(app)
      .get(`/channels/${CHANNEL}/messages?cursor=bogus`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_cursor');
  });

  it('falla cerrado con 500 ante un error de membresía', async () => {
    mocks.requireMembership.mockRejectedValue(
      new MembershipCheckError('SERVERS_SERVICE_URL is not configured'),
    );

    const res = await request(app).get(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
  });

  it('falla con 500 ante un error inesperado del historial', async () => {
    mocks.getMessages.mockRejectedValue(new Error('boom'));

    const res = await request(app).get(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
  });
});

const createdMessage = {
  messageId: MESSAGE_ID,
  channelId: CHANNEL,
  authorId: AUTHOR,
  content: 'hola',
  mentions: [] as string[],
  mentionedRoles: [] as string[],
  mentionsEveryone: false,
  edited: false,
  deleted: false,
  createdAt: '2026-09-15T00:00:00.000Z',
  reactionsCount: 0,
  clientMsgId: 'client-1',
};

const messageWith = (mentions: string[]) => ({ ...createdMessage, mentions });

describe('POST /channels/:channelId/messages', () => {
  beforeEach(() => {
    mocks.sendMessage.mockReset();
    mocks.publishEvent.mockReset();
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.checkChannelMembership.mockReset();
    mocks.checkChannelMembership.mockResolvedValue({ allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'] });
    mocks.requireMembership.mockReset();
    mocks.resolveMentions.mockReset();
    mocks.resolveMentions.mockResolvedValue({ userIds: [], roleIds: [], everyone: false });
  });

  it('crea el mensaje y publica message.created', async () => {
    mocks.sendMessage.mockResolvedValue({
      message: createdMessage,
      wasReplayed: false,
    });

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(createdMessage);
    expect(mocks.publishEvent).toHaveBeenCalledWith('message.created', {
      channelId: CHANNEL,
      bucket: expect.any(Number),
      messageId: MESSAGE_ID,
      authorId: AUTHOR,
      content: 'hola',
      mentions: [],
      mentionedRoles: [],
      mentionsEveryone: false,
      replyTo: null,
      poll: null,
      attachments: [],
      edited: false,
      deleted: false,
      createdAt: createdMessage.createdAt,
      clientMsgId: 'client-1',
    });
  });

  it('incluye serverId en message.created cuando check-membership lo devuelve', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
    });
    mocks.sendMessage.mockResolvedValue({
      message: createdMessage,
      wasReplayed: false,
    });

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(createdMessage);
    expect(publishedPayload()).toMatchObject({
      channelId: CHANNEL,
      serverId: SERVER_ID,
    });
    expect(mocks.checkChannelMembership).toHaveBeenCalledTimes(1);
    expect(mocks.checkChannelMembership).toHaveBeenCalledWith(AUTHOR, CHANNEL);
    expect(mocks.requireMembership).not.toHaveBeenCalled();
    expect(mocks.recordActivityMessage).toHaveBeenCalledWith(SERVER_ID, MESSAGE_ID, AUTHOR);
  });

  it('publica message.created sin el campo serverId cuando no viene', async () => {
    mocks.sendMessage.mockResolvedValue({
      message: createdMessage,
      wasReplayed: false,
    });

    await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });

    expect('serverId' in publishedPayload()).toBe(false);
  });

  it('en un hilo, message.created suma parentChannelId; fuera de un hilo no lo trae', async () => {
    const PARENT = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
    mocks.sendMessage.mockResolvedValue({ message: createdMessage, wasReplayed: false });
    const send = () =>
      request(app)
        .post(`/channels/${CHANNEL}/messages`)
        .set('x-user-id', AUTHOR)
        .send({ clientMsgId: 'client-1', content: 'hola' });
    const membership = { allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'], serverId: SERVER_ID };

    mocks.checkChannelMembership.mockResolvedValue({ ...membership, parentChannelId: PARENT });
    expect((await send()).status).toBe(201);
    const inThread = publishedPayload();
    expect(inThread.parentChannelId).toBe(PARENT);

    mocks.publishEvent.mockClear();
    mocks.checkChannelMembership.mockResolvedValue(membership);
    expect((await send()).status).toBe(201);
    const outside = publishedPayload();
    expect('parentChannelId' in outside).toBe(false);
    // Es el único campo que cambia.
    expect({ ...inThread, parentChannelId: undefined }).toEqual(outside);
  });

  it('resuelve las menciones de usuario del content contra servers y las publica', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
    });
    mocks.resolveMentions.mockResolvedValue({
      userIds: [MENTIONED],
      roleIds: [],
      everyone: false,
    });
    mocks.sendMessage.mockResolvedValue({
      message: messageWith([MENTIONED]),
      wasReplayed: false,
    });

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: `hola <@${MENTIONED}>` });

    expect(res.status).toBe(201);
    expect(mocks.resolveMentions).toHaveBeenCalledWith(SERVER_ID, AUTHOR, {
      userIds: [MENTIONED],
      roleIds: [],
      everyone: false,
    });
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ mentions: [MENTIONED], mentionedRoles: [] }),
    );
    expect(publishedPayload()).toMatchObject({
      mentions: [MENTIONED],
      mentionedRoles: [],
    });
  });

  it('resuelve las menciones a roles y publica los miembros expandidos', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
    });
    mocks.resolveMentions.mockResolvedValue({
      userIds: [MENTIONED],
      roleIds: [ROLE],
      everyone: false,
    });
    mocks.sendMessage.mockResolvedValue({
      message: {
        ...createdMessage,
        mentions: [MENTIONED],
        mentionedRoles: [ROLE],
      },
      wasReplayed: false,
    });

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: `hola <@&${ROLE}>` });

    expect(res.status).toBe(201);
    expect(mocks.resolveMentions).toHaveBeenCalledWith(SERVER_ID, AUTHOR, {
      userIds: [],
      roleIds: [ROLE],
      everyone: false,
    });
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        mentions: [MENTIONED],
        mentionedRoles: [ROLE],
      }),
    );
    expect(publishedPayload()).toMatchObject({
      mentions: [MENTIONED],
      mentionedRoles: [ROLE],
    });
  });

  it('resuelve usuarios y roles juntos en una sola llamada', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
    });
    mocks.resolveMentions.mockResolvedValue({
      userIds: [MENTIONED],
      roleIds: [ROLE],
      everyone: false,
    });
    mocks.sendMessage.mockResolvedValue({
      message: {
        ...createdMessage,
        mentions: [MENTIONED],
        mentionedRoles: [ROLE],
      },
      wasReplayed: false,
    });

    await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({
        clientMsgId: 'client-1',
        content: `<@${MENTIONED}> <@&${ROLE}>`,
      });

    expect(mocks.resolveMentions).toHaveBeenCalledTimes(1);
    expect(mocks.resolveMentions).toHaveBeenCalledWith(SERVER_ID, AUTHOR, {
      userIds: [MENTIONED],
      roleIds: [ROLE],
      everyone: false,
    });
  });

  it('descarta las menciones que servers no confirma', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
    });
    mocks.resolveMentions.mockResolvedValue({ userIds: [], roleIds: [], everyone: false });
    mocks.sendMessage.mockResolvedValue({
      message: createdMessage,
      wasReplayed: false,
    });

    await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({
        clientMsgId: 'client-1',
        content: `<@${MENTIONED}> <@&${ROLE}>`,
      });

    expect(mocks.resolveMentions).toHaveBeenCalledWith(SERVER_ID, AUTHOR, {
      userIds: [MENTIONED],
      roleIds: [ROLE],
      everyone: false,
    });
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ mentions: [], mentionedRoles: [] }),
    );
    expect(publishedPayload()).toMatchObject({
      mentions: [],
      mentionedRoles: [],
    });
  });

  it('sin serverId no valida menciones (usuarios ni roles) y las deja vacías', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'] });
    mocks.sendMessage.mockResolvedValue({
      message: createdMessage,
      wasReplayed: false,
    });

    await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({
        clientMsgId: 'client-1',
        content: `<@${MENTIONED}> <@&${ROLE}>`,
      });

    expect(mocks.resolveMentions).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ mentions: [], mentionedRoles: [] }),
    );
    expect(publishedPayload()).toMatchObject({
      mentions: [],
      mentionedRoles: [],
    });
  });

  it('no llama a servers sin menciones ni con solo auto-mención', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
    });
    mocks.sendMessage.mockResolvedValue({
      message: createdMessage,
      wasReplayed: false,
    });

    await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola mundo' });

    await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-2', content: `<@${AUTHOR}>` });

    expect(mocks.resolveMentions).not.toHaveBeenCalled();
  });

  it('resuelve @everyone, persiste el flag y publica todos los miembros (CA3)', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
    });
    mocks.resolveMentions.mockResolvedValue({
      userIds: [MENTIONED],
      roleIds: [],
      everyone: true,
    });
    mocks.sendMessage.mockResolvedValue({
      message: { ...createdMessage, mentions: [MENTIONED], mentionsEveryone: true },
      wasReplayed: false,
    });

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola @everyone' });

    expect(res.status).toBe(201);
    expect(mocks.resolveMentions).toHaveBeenCalledWith(SERVER_ID, AUTHOR, {
      userIds: [],
      roleIds: [],
      everyone: true,
    });
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        mentions: [MENTIONED],
        mentionedRoles: [],
        mentionsEveryone: true,
      }),
    );
    expect(publishedPayload()).toMatchObject({
      mentions: [MENTIONED],
      mentionedRoles: [],
      mentionsEveryone: true,
    });
  });

  it('deja @everyone como texto si servers no lo acepta', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
    });
    mocks.resolveMentions.mockResolvedValue({
      userIds: [],
      roleIds: [],
      everyone: false,
    });
    mocks.sendMessage.mockResolvedValue({
      message: createdMessage,
      wasReplayed: false,
    });

    await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola @everyone' });

    expect(mocks.resolveMentions).toHaveBeenCalledWith(SERVER_ID, AUTHOR, {
      userIds: [],
      roleIds: [],
      everyone: true,
    });
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ mentionsEveryone: false }),
    );
  });

  it('no publica evento al reenviar (dedupe)', async () => {
    mocks.sendMessage.mockResolvedValue({
      message: createdMessage,
      wasReplayed: true,
    });

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(createdMessage);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('devuelve 201 aunque falle la publicación del evento', async () => {
    mocks.sendMessage.mockResolvedValue({
      message: createdMessage,
      wasReplayed: false,
    });
    mocks.publishEvent.mockRejectedValue(new Error('rabbit down'));

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });

    expect(res.status).toBe(201);
  });

  it.each([
    ['header faltante', true, { clientMsgId: 'client-1', content: 'hola' }, 'missing_author'],
    ['clientMsgId faltante', false, { content: 'hola' }, 'invalid_client_msg_id'],
    ['clientMsgId vacío', false, { clientMsgId: '', content: 'hola' }, 'invalid_client_msg_id'],
    ['content inválido', false, { clientMsgId: 'client-1', content: '' }, 'invalid_content'],
    [
      'content > 2000',
      false,
      { clientMsgId: 'client-1', content: 'a'.repeat(2001) },
      'invalid_content',
    ],
  ])('rechaza con 400: %s', async (_name, omitHeader, body, code) => {
    const req = request(app).post(`/channels/${CHANNEL}/messages`);
    if (!omitHeader) req.set('x-user-id', AUTHOR);
    const res = await req.send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(code);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it.each([['channelId que no es uuid', 'not-a-uuid']])(
    'rechaza con 400: %s',
    async (_name, channelId) => {
      const res = await request(app)
        .post(`/channels/${channelId}/messages`)
        .set('x-user-id', AUTHOR)
        .send({ clientMsgId: 'client-1', content: 'hola' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_channel_id');
      expect(mocks.sendMessage).not.toHaveBeenCalled();
    },
  );

  it('rechaza con 422 blocked_words un mensaje con palabras prohibidas (CA1)', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'], serverId: SERVER_ID,
      blockedWords: ['troll', 'camión'],
    });
    mocks.recordActivityMessage.mockClear();

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: `Sos un TROLL con camion <@${AUTHOR}>` });

    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      error: {
        code: 'blocked_words',
        message: 'message contains words blocked in this server',
        words: ['troll', 'camión'],
      },
    });
    expect(mocks.resolveMentions).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.recordActivityMessage).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('envía normal si ninguna palabra prohibida aparece completa', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'], blockedWords: ['troll'],
    });
    mocks.sendMessage.mockResolvedValue({ message: createdMessage, wasReplayed: false });

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'trolling no es la palabra' });

    expect(res.status).toBe(201);
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('sin permiso de enviar responde 403 antes de mirar las palabras', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL'], blockedWords: ['troll'],
    });

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'troll' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it('devuelve 404 channel_deleted si el canal está borrado', async () => {
    mocks.isChannelDeleted.mockResolvedValue(true);

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('channel_deleted');
    expect(mocks.checkChannelMembership).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('rechaza con 403 si el usuario no es miembro del canal', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: false, permissions: [] });

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('falla con 500 ante un error inesperado de sendMessage', async () => {
    mocks.sendMessage.mockRejectedValue(new Error('boom'));

    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
  });
});

describe('PATCH /channels/:channelId/messages/:messageId', () => {
  beforeEach(() => {
    mocks.editMessage.mockReset();
    mocks.publishEvent.mockReset();
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.checkChannelMembership.mockReset();
    mocks.checkChannelMembership.mockResolvedValue({ allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'] });
    mocks.requireMembership.mockReset();
  });

  it('edita y publica message.updated', async () => {
    const updated = {
      messageId: MESSAGE_ID,
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'nuevo',
      edited: true,
      deleted: false,
      createdAt: createdMessage.createdAt,
      reactionsCount: 2,
    };
    mocks.editMessage.mockResolvedValue(updated);

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(updated);
    expect(mocks.publishEvent).toHaveBeenCalledWith('message.updated', {
      channelId: CHANNEL,
      bucket: expect.any(Number),
      messageId: MESSAGE_ID,
      authorId: AUTHOR,
      content: 'nuevo',
      edited: true,
      deleted: false,
      createdAt: updated.createdAt,
    });
  });

  it.each([
    ['con serverId', { allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'], serverId: SERVER_ID }, SERVER_ID],
    ['sin serverId', { allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'] }, undefined],
  ])('message.updated %s según check-membership', async (_name, membership, serverId) => {
    mocks.checkChannelMembership.mockResolvedValue(membership);
    mocks.editMessage.mockResolvedValue({
      messageId: MESSAGE_ID,
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'nuevo',
      edited: true,
      deleted: false,
      createdAt: createdMessage.createdAt,
      reactionsCount: 0,
    });

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });

    expect(res.status).toBe(200);
    const payload = publishedPayload();
    expect('serverId' in payload).toBe(serverId !== undefined);
    expect(payload.serverId).toBe(serverId);
    expect(mocks.requireMembership).not.toHaveBeenCalled();
  });

  it('devuelve 200 aunque falle la publicación del evento', async () => {
    const updated = {
      messageId: MESSAGE_ID,
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'nuevo',
      edited: true,
      deleted: false,
      createdAt: createdMessage.createdAt,
      reactionsCount: 2,
    };
    mocks.editMessage.mockResolvedValue(updated);
    mocks.publishEvent.mockRejectedValue(new Error('rabbit down'));

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });

    expect(res.status).toBe(200);
  });

  it.each([
    ['channelId que no es uuid', 'not-a-uuid', MESSAGE_ID, 'invalid_channel_id'],
    ['messageId que no es uuid', CHANNEL, 'not-a-uuid', 'invalid_message_id'],
  ])('rechaza con 400: %s', async (_name, channelId, messageId, code) => {
    const res = await request(app)
      .patch(`/channels/${channelId}/messages/${messageId}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(code);
    expect(mocks.editMessage).not.toHaveBeenCalled();
  });

  // La capa de datos devuelve null en los dos casos, sin escribir: que el mensaje quede
  // igual se verifica en message-channel.test.ts y en data/messages.test.ts.
  it('devuelve 404 si el mensaje no existe o pertenece a otro canal', async () => {
    mocks.editMessage.mockResolvedValue(null);

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    // El canal autorizado viaja a la capa de datos, que lo compara antes de escribir.
    expect(mocks.editMessage).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      authorId: AUTHOR,
      newContent: 'nuevo',
      authorizeContent: expect.any(Function),
    });
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('devuelve 404 channel_deleted si el canal está borrado', async () => {
    mocks.isChannelDeleted.mockResolvedValue(true);

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('channel_deleted');
    expect(mocks.checkChannelMembership).not.toHaveBeenCalled();
    expect(mocks.editMessage).not.toHaveBeenCalled();
  });

  it('rechaza con 403 si el usuario no es miembro del canal', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: false, permissions: [] });

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    expect(mocks.editMessage).not.toHaveBeenCalled();
  });

  it('rechaza con 422 una edición que agrega una palabra prohibida', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'], blockedWords: ['spoiler'],
    });

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'ahora con SPOILER.' });

    expect(res.status).toBe(422);
    expect(res.body.error).toEqual({
      code: 'blocked_words',
      message: 'message contains words blocked in this server',
      words: ['spoiler'],
    });
    expect(mocks.editMessage).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('mapea el autor incorrecto a 403', async () => {
    mocks.editMessage.mockRejectedValue(
      new ForbiddenMessageActionError(`authorId ${AUTHOR} is not the author`),
    );

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it('falla con 500 ante un error inesperado de editMessage', async () => {
    mocks.editMessage.mockRejectedValue(new Error('boom'));

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
  });
});

describe('DELETE /channels/:channelId/messages/:messageId', () => {
  beforeEach(() => {
    mocks.deleteMessage.mockReset();
    mocks.publishEvent.mockReset();
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.checkChannelMembership.mockReset();
    mocks.checkChannelMembership.mockResolvedValue({ allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'] });
    mocks.requireMembership.mockReset();
  });

  it('hace soft delete y publica message.deleted sin el texto borrado', async () => {
    mocks.deleteMessage.mockResolvedValue({
      channelId: CHANNEL,
      authorId: AUTHOR,
      deletedBy: AUTHOR,
      edited: false,
      attachments: [],
    });

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(204);
    expect(mocks.publishEvent).toHaveBeenCalledWith('message.deleted', {
      channelId: CHANNEL,
      bucket: expect.any(Number),
      messageId: MESSAGE_ID,
      authorId: AUTHOR,
      deletedBy: AUTHOR,
      byModerator: false,
      content: '',
      edited: false,
      deleted: true,
      createdAt: expect.any(String),
    });
  });

  it.each([
    ['con serverId', { allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'], serverId: SERVER_ID }, SERVER_ID],
    ['sin serverId', { allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'] }, undefined],
  ])('message.deleted %s según check-membership', async (_name, membership, serverId) => {
    mocks.checkChannelMembership.mockResolvedValue(membership);
    mocks.deleteMessage.mockResolvedValue({
      channelId: CHANNEL,
      authorId: AUTHOR,
      deletedBy: AUTHOR,
      edited: false,
      attachments: [],
    });

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(204);
    const payload = publishedPayload();
    expect('serverId' in payload).toBe(serverId !== undefined);
    expect(payload.serverId).toBe(serverId);
    expect(mocks.requireMembership).not.toHaveBeenCalled();
  });

  it('devuelve 204 aunque falle la publicación del evento', async () => {
    mocks.deleteMessage.mockResolvedValue({
      channelId: CHANNEL,
      authorId: AUTHOR,
      deletedBy: AUTHOR,
      edited: false,
      attachments: [],
    });
    mocks.publishEvent.mockRejectedValue(new Error('rabbit down'));

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(204);
  });

  it.each([
    ['channelId que no es uuid', 'not-a-uuid', MESSAGE_ID, 'invalid_channel_id'],
    ['messageId que no es uuid', CHANNEL, 'not-a-uuid', 'invalid_message_id'],
  ])('rechaza con 400: %s', async (_name, channelId, messageId, code) => {
    const res = await request(app)
      .delete(`/channels/${channelId}/messages/${messageId}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(code);
    expect(mocks.deleteMessage).not.toHaveBeenCalled();
  });

  it('devuelve 404 si el mensaje no existe', async () => {
    mocks.deleteMessage.mockResolvedValue(null);

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(404);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('devuelve 404 channel_deleted si el canal está borrado', async () => {
    mocks.isChannelDeleted.mockResolvedValue(true);

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('channel_deleted');
    expect(mocks.checkChannelMembership).not.toHaveBeenCalled();
    expect(mocks.deleteMessage).not.toHaveBeenCalled();
  });

  it('rechaza con 403 si el usuario no es miembro del canal', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: false, permissions: [] });

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    expect(mocks.deleteMessage).not.toHaveBeenCalled();
  });

  it('mapea el autor incorrecto a 403', async () => {
    mocks.deleteMessage.mockRejectedValue(
      new ForbiddenMessageActionError(`authorId ${AUTHOR} is not the author`),
    );

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it('falla con 500 ante un error inesperado de deleteMessage', async () => {
    mocks.deleteMessage.mockRejectedValue(new Error('boom'));

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
  });
});

describe('PUT /channels/:channelId/messages/:messageId/reactions/:emoji', () => {
  const EMOJI = '👍';

  beforeEach(() => {
    mocks.addReaction.mockReset();
    mocks.publishEvent.mockReset();
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.checkChannelMembership.mockReset();
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true,
      permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
    });
  });

  it('añade la reacción y publica reaction.added con 201', async () => {
    mocks.addReaction.mockResolvedValue({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      emoji: EMOJI,
      userId: AUTHOR,
      added: true,
    });

    const res = await request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(201);
    expect(mocks.addReaction).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: AUTHOR,
      emoji: EMOJI,
    });
    expect(mocks.publishEvent).toHaveBeenCalledWith('reaction.added', {
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: AUTHOR,
      emoji: EMOJI,
    });
  });

  it('no publica evento si la reacción ya existía (200 idempotente)', async () => {
    mocks.addReaction.mockResolvedValue({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      emoji: EMOJI,
      userId: AUTHOR,
      added: false,
    });

    const res = await request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(200);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('devuelve 404 si el mensaje no existe o pertenece a otro canal', async () => {
    mocks.addReaction.mockResolvedValue(null);

    const res = await request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('devuelve 404 channel_deleted si el canal está borrado', async () => {
    mocks.isChannelDeleted.mockResolvedValue(true);

    const res = await request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('channel_deleted');
    expect(mocks.checkChannelMembership).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalled();
  });

  it.each([
    ['sin header de autor', 'missing_author', '', EMOJI],
    ['emoji inválido', 'invalid_emoji', AUTHOR, 'x'.repeat(81)],
  ])('rechaza con 400: %s', async (_name, code, userId, emoji) => {
    const res = await request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(emoji)}`)
      .set('x-user-id', userId);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(code);
    expect(mocks.addReaction).not.toHaveBeenCalled();
  });

  it('rechaza con 403 si el usuario no es miembro del canal', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: false, permissions: [] });

    const res = await request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    expect(mocks.addReaction).not.toHaveBeenCalled();
  });

  it('falla con 500 ante un error inesperado de addReaction', async () => {
    mocks.addReaction.mockRejectedValue(new Error('boom'));

    const res = await request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
  });
});

describe('DELETE /channels/:channelId/messages/:messageId/reactions/:emoji', () => {
  const EMOJI = '👍';

  beforeEach(() => {
    mocks.removeReaction.mockReset();
    mocks.publishEvent.mockReset();
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.requireMembership.mockReset();
    mocks.requireMembership.mockResolvedValue(true);
  });

  it('elimina la reacción y publica reaction.removed con 204', async () => {
    mocks.removeReaction.mockResolvedValue({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      emoji: EMOJI,
      userId: AUTHOR,
      removed: true,
    });

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(204);
    expect(mocks.removeReaction).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: AUTHOR,
      emoji: EMOJI,
    });
    expect(mocks.publishEvent).toHaveBeenCalledWith('reaction.removed', {
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: AUTHOR,
      emoji: EMOJI,
    });
  });

  it('no publica evento si la reacción no existía (204 idempotente)', async () => {
    mocks.removeReaction.mockResolvedValue({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      emoji: EMOJI,
      userId: AUTHOR,
      removed: false,
    });

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(204);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('devuelve 404 si el mensaje no existe o pertenece a otro canal', async () => {
    mocks.removeReaction.mockResolvedValue(null);

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('devuelve 404 channel_deleted si el canal está borrado', async () => {
    mocks.isChannelDeleted.mockResolvedValue(true);

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('channel_deleted');
    expect(mocks.requireMembership).not.toHaveBeenCalled();
    expect(mocks.removeReaction).not.toHaveBeenCalled();
  });

  it('rechaza con 403 si el usuario no es miembro del canal', async () => {
    mocks.requireMembership.mockResolvedValue(false);

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    expect(mocks.removeReaction).not.toHaveBeenCalled();
  });

  it('falla con 500 ante un error inesperado de removeReaction', async () => {
    mocks.removeReaction.mockRejectedValue(new Error('boom'));

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
  });
});

describe('GET /messages/:messageId/reactions', () => {
  beforeEach(() => {
    mocks.getReactions.mockReset();
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.requireMembership.mockReset();
    mocks.requireMembership.mockResolvedValue(true);
  });

  it('devuelve 200 con las reacciones agrupadas por emoji', async () => {
    mocks.getReactions.mockResolvedValue({
      channelId: CHANNEL,
      reactions: [
        {
          emoji: '👍',
          count: 2,
          userIds: [AUTHOR, 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'],
        },
        { emoji: '❤️', count: 1, userIds: [AUTHOR] },
      ],
    });

    const res = await request(app)
      .get(`/messages/${MESSAGE_ID}/reactions`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      channelId: CHANNEL,
      reactions: [
        {
          emoji: '👍',
          count: 2,
          userIds: [AUTHOR, 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'],
        },
        { emoji: '❤️', count: 1, userIds: [AUTHOR] },
      ],
    });
    expect(mocks.getReactions).toHaveBeenCalledWith(MESSAGE_ID);
  });

  it('devuelve 200 con lista vacía si no hay reacciones', async () => {
    mocks.getReactions.mockResolvedValue({ channelId: CHANNEL, reactions: [] });

    const res = await request(app)
      .get(`/messages/${MESSAGE_ID}/reactions`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(200);
    expect(res.body.reactions).toEqual([]);
  });

  it('rechaza con 403 si el usuario no es miembro del canal', async () => {
    mocks.getReactions.mockResolvedValue({ channelId: CHANNEL, reactions: [] });
    mocks.requireMembership.mockResolvedValue(false);

    const res = await request(app)
      .get(`/messages/${MESSAGE_ID}/reactions`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it('devuelve 404 si el mensaje no existe o está eliminado', async () => {
    mocks.getReactions.mockResolvedValue(null);

    const res = await request(app)
      .get(`/messages/${MESSAGE_ID}/reactions`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('devuelve 404 channel_deleted si el canal del mensaje está borrado', async () => {
    mocks.getReactions.mockResolvedValue({ channelId: CHANNEL, reactions: [] });
    mocks.isChannelDeleted.mockResolvedValue(true);

    const res = await request(app)
      .get(`/messages/${MESSAGE_ID}/reactions`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('channel_deleted');
    expect(mocks.requireMembership).not.toHaveBeenCalled();
  });

  it('rechaza con 400 si falta el header de autor', async () => {
    const res = await request(app).get(`/messages/${MESSAGE_ID}/reactions`);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('missing_author');
    expect(mocks.getReactions).not.toHaveBeenCalled();
  });

  it('falla con 500 ante un error inesperado de getReactions', async () => {
    mocks.getReactions.mockRejectedValue(new Error('boom'));

    const res = await request(app)
      .get(`/messages/${MESSAGE_ID}/reactions`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
  });
});
// El canal se borra (channel.deleted lo marca y lo purga) MIENTRAS corre el request:
// el chequeo inicial dio "no borrado", pero después de escribir ya está marcado.
describe('escrituras que compiten con el borrado del canal', () => {
  const EMOJI = '👍';
  const raceAfterFirstCheck = () =>
    mocks.isChannelDeleted.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

  beforeEach(() => {
    for (const mock of [
      mocks.sendMessage,
      mocks.editMessage,
      mocks.deleteMessage,
      mocks.addReaction,
      mocks.publishEvent,
      mocks.purgeMessage,
      mocks.isChannelDeleted,
    ])
      mock.mockReset();
    mocks.purgeMessage.mockResolvedValue(undefined);
    mocks.checkChannelMembership.mockResolvedValue({ allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'] });
    mocks.requireMembership.mockResolvedValue(true);
    raceAfterFirstCheck();
  });

  const expectDiscarded = (res: request.Response) => {
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('channel_deleted');
    expect(mocks.purgeMessage).toHaveBeenCalledWith(CHANNEL, expect.any(Number), MESSAGE_ID);
    // Nada sale a RabbitMQ: los demás servicios no se enteran de un mensaje que ya no existe.
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  };

  it('POST: el mensaje recién escrito se purga y responde 404', async () => {
    mocks.sendMessage.mockResolvedValue({ message: createdMessage, wasReplayed: false });
    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });
    expectDiscarded(res);
  });

  it('PATCH: una edición (UPDATE que en Cassandra crea la fila) se purga', async () => {
    mocks.editMessage.mockResolvedValue({ ...createdMessage, content: 'nuevo', edited: true });
    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'nuevo' });
    expectDiscarded(res);
  });

  it('DELETE: el soft delete (también un UPDATE) se purga', async () => {
    mocks.deleteMessage.mockResolvedValue({ channelId: CHANNEL, authorId: AUTHOR, deletedBy: AUTHOR, edited: false, attachments: [] });
    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);
    expectDiscarded(res);
  });

  it('PUT reacción: se purga el mensaje con sus reacciones', async () => {
    mocks.addReaction.mockResolvedValue({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      emoji: EMOJI,
      userId: AUTHOR,
      added: true,
    });
    const res = await request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`)
      .set('x-user-id', AUTHOR);
    expectDiscarded(res);
  });

  it('sin carrera no se purga nada', async () => {
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.sendMessage.mockResolvedValue({ message: createdMessage, wasReplayed: false });
    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });
    expect(res.status).toBe(201);
    expect(mocks.purgeMessage).not.toHaveBeenCalled();
  });
});

describe('GET /internal/messages/:messageId', () => {
  const message = {
    messageId: MESSAGE_ID,
    channelId: CHANNEL,
    authorId: AUTHOR,
    content: 'hola',
    attachments: [],
    createdAt: '2026-09-01T00:00:00.000Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.INTERNAL_SERVICE_TOKEN;
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.getMessageForReport.mockResolvedValue(message);
  });

  afterEach(() => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
  });

  it('devuelve el mensaje sin chequear membresía (lo decide servers)', async () => {
    const res = await request(app).get(`/internal/messages/${MESSAGE_ID}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(message);
    expect(mocks.getMessageForReport).toHaveBeenCalledWith(MESSAGE_ID);
    expect(mocks.requireMembership).not.toHaveBeenCalled();
  });

  it('responde 404 si no existe, está borrado o su canal fue borrado', async () => {
    mocks.getMessageForReport.mockResolvedValueOnce(null);
    expect((await request(app).get(`/internal/messages/${MESSAGE_ID}`)).status).toBe(404);

    mocks.isChannelDeleted.mockResolvedValueOnce(true);
    expect((await request(app).get(`/internal/messages/${MESSAGE_ID}`)).status).toBe(404);
  });

  it('rechaza un messageId que no es uuid', async () => {
    const res = await request(app).get('/internal/messages/nope');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_message_id');
  });

  it('exige x-internal-token cuando INTERNAL_SERVICE_TOKEN está definido', async () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'secreto';
    expect((await request(app).get(`/internal/messages/${MESSAGE_ID}`)).status).toBe(401);
    const res = await request(app)
      .get(`/internal/messages/${MESSAGE_ID}`)
      .set('x-internal-token', 'secreto');
    expect(res.status).toBe(200);
  });

  it('responde 500 ante un error de Cassandra', async () => {
    mocks.getMessageForReport.mockRejectedValueOnce(new Error('cassandra down'));
    expect((await request(app).get(`/internal/messages/${MESSAGE_ID}`)).status).toBe(500);
  });
});

describe('aislamiento temporal (member timeout) con el adaptador real de Servers', () => {
  const originalUrl = config.serversServiceUrl;
  const originalSkip = config.skipMembershipCheck;
  const fetchMock = vi.fn<typeof fetch>();
  const UNTIL = '2026-11-14T12:10:00.000Z';
  const EMOJI = '👍';
  const reactionPath = `/channels/${CHANNEL}/messages/${MESSAGE_ID}/reactions/${encodeURIComponent(EMOJI)}`;
  const messagePath = `/channels/${CHANNEL}/messages/${MESSAGE_ID}`;
  const storedMessage = {
    channelId: CHANNEL,
    messageId: MESSAGE_ID,
    authorId: AUTHOR,
    content: 'hola',
    edited: false,
    deleted: false,
    createdAt: '2026-11-14T12:00:00.000Z',
  };
  /** Lo que devuelve servers (paso 1) mientras el aislamiento está vigente. */
  const timedOut = {
    allowed: true,
    serverId: SERVER_ID,
    channelType: 'TEXT',
    permissions: ['CONNECT_VOICE', 'VIEW_CHANNEL'],
    timedOutUntil: UNTIL,
  };
  const notTimedOut = {
    allowed: true,
    serverId: SERVER_ID,
    channelType: 'TEXT',
    permissions: ['CONNECT_VOICE', 'MENTION_ROLES', 'SEND_MESSAGES', 'VIEW_CHANNEL'],
  };
  const reply = (body: unknown) => {
    fetchMock.mockResolvedValue({ status: 200, json: async () => body } as Response);
  };
  const create = () =>
    request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola' });
  const edit = () =>
    request(app).patch(messagePath).set('x-user-id', AUTHOR).send({ content: 'editado' });
  const remove = () => request(app).delete(messagePath).set('x-user-id', AUTHOR);
  const react = () => request(app).put(reactionPath).set('x-user-id', AUTHOR);
  const unreact = () => request(app).delete(reactionPath).set('x-user-id', AUTHOR);
  const expectTimedOut = (res: request.Response) => {
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: {
        code: 'member_timed_out',
        message: `member is timed out until ${UNTIL}`,
        until: UNTIL,
      },
    });
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    config.serversServiceUrl = 'http://servers:4020';
    config.skipMembershipCheck = false;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    const actual = await vi.importActual<typeof MembershipModule>('../infra/membership.js');
    mocks.checkChannelMembership.mockImplementation(actual.checkChannelMembership);
    mocks.requireMembership.mockImplementation(actual.requireMembership);
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.sendMessage.mockResolvedValue({ message: storedMessage, wasReplayed: false });
    mocks.editMessage.mockResolvedValue({ ...storedMessage, content: 'editado', edited: true });
    mocks.deleteMessage.mockResolvedValue({ channelId: CHANNEL, authorId: AUTHOR, deletedBy: AUTHOR, edited: false, attachments: [] });
    mocks.addReaction.mockResolvedValue({ added: true });
    mocks.removeReaction.mockResolvedValue({ removed: true });
    mocks.publishEvent.mockResolvedValue(undefined);
    mocks.recordActivityMessage.mockResolvedValue(undefined);
  });

  afterEach(() => {
    config.serversServiceUrl = originalUrl;
    config.skipMembershipCheck = originalSkip;
    vi.unstubAllGlobals();
    mocks.checkChannelMembership.mockReset();
    mocks.requireMembership.mockReset();
  });

  it('aislado: crear, editar y reaccionar responden 403 member_timed_out con until', async () => {
    reply(timedOut);
    expectTimedOut(await create());
    expectTimedOut(await edit());
    expectTimedOut(await react());
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.editMessage).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('aislado: borrar su mensaje y quitar su reacción siguen permitidos', async () => {
    reply(timedOut);
    expect((await remove()).status).toBe(204);
    expect(mocks.deleteMessage).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: AUTHOR,
      canManageMessages: false,
    });
    expect((await unreact()).status).toBe(204);
    expect(mocks.removeReaction).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: AUTHOR,
      emoji: EMOJI,
    });
  });

  it('aislado: puede seguir leyendo el historial', async () => {
    reply(timedOut);
    mocks.getMessages.mockResolvedValue({ items: [], nextCursor: null, prevCursor: null });
    expect(
      (await request(app).get(`/channels/${CHANNEL}/messages`).set('x-user-id', AUTHOR)).status,
    ).toBe(200);
  });

  it('sin aislamiento (timedOutUntil ausente) todo funciona como antes', async () => {
    reply(notTimedOut);
    expect((await create()).status).toBe(201);
    expect((await edit()).status).toBe(200);
    expect((await react()).status).toBe(201);
    expect((await remove()).status).toBe(204);
    expect((await unreact()).status).toBe(204);
  });

  it('sin SEND_MESSAGES por otro motivo mantiene los resultados de siempre', async () => {
    // Por ejemplo, un override de canal que niega SEND_MESSAGES (canal de anuncios).
    reply({ ...notTimedOut, permissions: ['CONNECT_VOICE', 'VIEW_CHANNEL'] });
    const created = await create();
    expect(created.status).toBe(403);
    expect(created.body.error.code).toBe('forbidden');
    expect(created.body.error.until).toBeUndefined();
    // Editar y reaccionar nunca exigieron SEND_MESSAGES: no cambian.
    expect((await edit()).status).toBe(200);
    expect((await react()).status).toBe(201);
  });

  it('sin acceso al canal responde el forbidden de siempre aunque venga timedOutUntil', async () => {
    reply({ ...timedOut, allowed: false, permissions: ['CONNECT_VOICE'] });
    for (const res of [await create(), await edit(), await react()]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
  });

  it('ignora un timedOutUntil inválido o con SEND_MESSAGES presente', async () => {
    reply({ ...timedOut, timedOutUntil: 'mañana' });
    const invalid = await create();
    expect(invalid.status).toBe(403);
    expect(invalid.body.error.code).toBe('forbidden');

    reply({ ...notTimedOut, timedOutUntil: UNTIL });
    expect((await create()).status).toBe(201);
  });

  it('CA2/CA3: al vencer o levantarse, servers deja de informarlo y vuelve a enviar sin caché', async () => {
    reply(timedOut);
    expectTimedOut(await create());
    reply(notTimedOut);
    expect((await create()).status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('POST /channels/:channelId/messages respondiendo un mensaje', () => {
  const REPLIED_ID = '0b1c7e40-c6d1-11f0-8de9-0242ac120002';
  const replyTo = {
    messageId: REPLIED_ID,
    authorId: MENTIONED,
    content: 'el original',
    mentions: [] as string[],
    deleted: false,
  };

  beforeEach(async () => {
    const { InvalidReplyTargetError } = await vi.importActual<typeof RepliesModule>(
      '../data/replies.js',
    );
    mocks.sendMessage.mockReset();
    mocks.publishEvent.mockReset();
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.checkChannelMembership.mockReset();
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true,
      permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
    });
    mocks.resolveMentions.mockReset();
    mocks.resolveMentions.mockImplementation(
      async (_server: string, _author: string, input: { userIds: string[] }) => ({
        userIds: input.userIds,
        roleIds: [],
        everyone: false,
      }),
    );
    mocks.resolveReplyTarget.mockReset();
    mocks.resolveReplyTarget.mockImplementation(async (_channel: string, id: string) => {
      if (id !== REPLIED_ID) throw new InvalidReplyTargetError('nope');
      return replyTo;
    });
    mocks.sendMessage.mockImplementation(
      async (input: { mentions: string[]; replyTo: unknown }) => ({
        message: { ...createdMessage, mentions: input.mentions, replyTo: input.replyTo },
        wasReplayed: false,
      }),
    );
  });

  const post = (body: Record<string, unknown>) =>
    request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'hola', ...body });

  it('guarda la cita, menciona al autor del original y la publica en message.created', async () => {
    const res = await post({ replyToMessageId: REPLIED_ID });

    expect(res.status).toBe(201);
    expect(mocks.resolveReplyTarget).toHaveBeenCalledWith(CHANNEL, REPLIED_ID);
    expect(mocks.resolveMentions).toHaveBeenCalledWith(SERVER_ID, AUTHOR, {
      userIds: [MENTIONED],
      roleIds: [],
      everyone: false,
    });
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ replyTo, mentions: [MENTIONED] }),
    );
    expect(res.body.replyTo).toEqual(replyTo);
    expect(publishedPayload()).toMatchObject({ replyTo, mentions: [MENTIONED] });
  });

  it('con mentionReplied=false responde sin mencionar al autor', async () => {
    const res = await post({ replyToMessageId: REPLIED_ID, mentionReplied: false });

    expect(res.status).toBe(201);
    expect(mocks.resolveMentions).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ replyTo, mentions: [] }),
    );
  });

  it('responderse a uno mismo no se auto-menciona', async () => {
    mocks.resolveReplyTarget.mockResolvedValue({ ...replyTo, authorId: AUTHOR });

    const res = await post({ replyToMessageId: REPLIED_ID });

    expect(res.status).toBe(201);
    expect(mocks.resolveMentions).not.toHaveBeenCalled();
  });

  it('no duplica la mención si el texto ya menciona al autor', async () => {
    const res = await post({ replyToMessageId: REPLIED_ID, content: `ey <@${MENTIONED}>` });

    expect(res.status).toBe(201);
    expect(mocks.resolveMentions).toHaveBeenCalledWith(
      SERVER_ID,
      AUTHOR,
      expect.objectContaining({ userIds: [MENTIONED] }),
    );
  });

  it.each([
    ['no es un id de mensaje', 'no-es-un-id'],
    ['es un uuid que no es timeuuid', '11111111-2222-4333-8444-555555555555'],
    ['no es un string', 42],
  ])('rechaza con 400 un replyToMessageId que %s', async (_case, value) => {
    const res = await post({ replyToMessageId: value });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_reply_to');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('rechaza con 400 un mensaje de otro canal, borrado o inexistente', async () => {
    const res = await post({ replyToMessageId: '0b1c7e41-c6d1-11f0-8de9-0242ac120002' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_reply_to');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('rechaza un mentionReplied que no es booleano', async () => {
    const res = await post({ replyToMessageId: REPLIED_ID, mentionReplied: 'si' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_mention_replied');
  });

  it('sin permiso en el canal responde 403 sin revelar si el mensaje existe', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: false, permissions: [] });

    const res = await post({ replyToMessageId: REPLIED_ID });

    expect(res.status).toBe(403);
    expect(mocks.resolveReplyTarget).not.toHaveBeenCalled();
  });

  it('replyToMessageId null equivale a un mensaje normal', async () => {
    const res = await post({ replyToMessageId: null });

    expect(res.status).toBe(201);
    expect(mocks.resolveReplyTarget).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ replyTo: null }));
  });
});

describe('vista previa de links', () => {
  beforeEach(() => {
    jobs.scheduleChannelEmbeds.mockReset();
    mocks.publishEvent.mockReset();
    mocks.isChannelDeleted.mockReset();
    mocks.isChannelDeleted.mockResolvedValue(false);
    mocks.checkChannelMembership.mockReset();
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'], serverId: SERVER_ID,
    });
    mocks.resolveMentions.mockReset();
    mocks.resolveMentions.mockResolvedValue({ userIds: [], roleIds: [], everyone: false });
  });

  it('el envío las agenda sin esperarlas, y un reintento no', async () => {
    jobs.scheduleChannelEmbeds.mockReturnValue(new Promise(() => {}));
    mocks.sendMessage.mockResolvedValue({ message: createdMessage, wasReplayed: false });
    const res = await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'https://a.com' });
    expect(res.status).toBe(201);
    expect(jobs.scheduleChannelEmbeds).toHaveBeenCalledWith(createdMessage, SERVER_ID);

    jobs.scheduleChannelEmbeds.mockClear();
    mocks.sendMessage.mockResolvedValue({ message: createdMessage, wasReplayed: true });
    await request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-1', content: 'https://a.com' });
    expect(jobs.scheduleChannelEmbeds).not.toHaveBeenCalled();
  });

  it('la edición las recalcula', async () => {
    const updated = { ...createdMessage, content: 'https://b.com', edited: true };
    mocks.editMessage.mockResolvedValue(updated);
    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'https://b.com' });
    expect(res.status).toBe(200);
    expect(jobs.scheduleChannelEmbeds).toHaveBeenCalledWith(updated, SERVER_ID);
  });
});
