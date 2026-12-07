import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../config/index.js';
import { DirectError } from '../data/direct.js';
import { InvalidCursorError } from '../data/history.js';
import type * as DirectModule from '../data/direct.js';

const mocks = vi.hoisted(() => ({
  getDirectConversation: vi.fn(), listDirectConversations: vi.fn(), sendDirectMessage: vi.fn(),
  getDirectHistory: vi.fn(), getDirectMessage: vi.fn(), editDirectMessage: vi.fn(),
  deleteDirectMessage: vi.fn(), getDirectReactions: vi.fn(), changeDirectReaction: vi.fn(),
  revoked: vi.fn(), fetch: vi.fn(), publishEvent: vi.fn(), directBlocked: vi.fn(), setBlock: vi.fn(),
  pinDirectMessage: vi.fn(), createDirectSystemMessage: vi.fn(), listDirectPins: vi.fn(), deleteDirectPin: vi.fn(),
}));
const NOT_DIRECT = vi.hoisted(() => ['revoked', 'fetch', 'publishEvent', 'directBlocked', 'setBlock', 'listDirectPins', 'deleteDirectPin']);
vi.mock('../data/direct.js', async (original) => ({
  ...await original<typeof DirectModule>(),
  ...Object.fromEntries(Object.entries(mocks).filter(([name]) => !NOT_DIRECT.includes(name))),
}));
vi.mock('../data/direct-pins.js', () => ({ listDirectPins: mocks.listDirectPins, deleteDirectPin: mocks.deleteDirectPin }));
vi.mock('../data/direct-blocks.js', () => ({ isDirectBlocked: mocks.directBlocked, setDirectBlock: mocks.setBlock }));
vi.mock('../infra/revocation.js', () => ({ isTokenRevoked: mocks.revoked }));
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));
const jobs = vi.hoisted(() => ({ scheduleDirectEmbeds: vi.fn() }));
vi.mock('../jobs/link-embeds.js', () => jobs);
import { createApp } from './server.js';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CONVERSATION = 'dddddddd-dddd-5ddd-8ddd-dddddddddddd';
const MESSAGE = '581d3c50-bccb-11f1-8de9-0242ac120002';
const base = `/direct-conversations/${CONVERSATION}`;
const messagePath = `${base}/messages/${MESSAGE}`;
const conversation = { conversationId: CONVERSATION, participantIds: [A, B], createdAt: '2026-10-01T00:00:00.000Z' };
const message = { conversationId: CONVERSATION, messageId: MESSAGE, authorId: A, content: 'hola', edited: false, deleted: false, createdAt: conversation.createdAt, reactionsCount: 0, clientMsgId: 'send-1' };
const token = (user = A, type = 'access', secret = config.jwtSecret) =>
  `Bearer ${jwt.sign({ sub: user, type }, secret, { expiresIn: '1h' })}`;
const app = createApp();

describe('conditional Premium authorization in DMs', () => {
  const original = { billing: config.billingServiceUrl, servers: config.serversServiceUrl, skip: config.skipMembershipCheck };
  const ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const custom = `<:party_blob:${ID}>`;
  beforeEach(() => {
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-shared-secret');
    config.billingServiceUrl = 'http://billing:4060';
    config.serversServiceUrl = 'http://servers:4020';
    config.skipMembershipCheck = false;
    mocks.editDirectMessage.mockImplementation(async (conversationId, messageId, authorId, content, authorizeContent) => ({
      ...message, content: await authorizeContent(content, message.content),
    }));
  });
  afterEach(() => {
    config.billingServiceUrl = original.billing;
    config.serversServiceUrl = original.servers;
    config.skipMembershipCheck = original.skip;
    vi.unstubAllEnvs();
  });
  const dependencies = (status: number) => {
    mocks.fetch.mockImplementation(async (url) => {
      if (String(url).startsWith('http://servers:')) {
        return Response.json({ emojis: [{ id: ID, serverId: C, name: 'party_blob', animated: false }] });
      }
      if (String(url).startsWith('http://billing:')) {
        if (status === 503) throw new Error('Billing offline');
        return Response.json({ data: status === 403 ? { active: false, validUntil: null } :
          { active: true, validUntil: new Date(Date.now() + 60000).toISOString() } });
      }
      return Response.json([{ id: B }]);
    });
  };
  it.each([403, 503])('rejects all new custom emoji operations with %s and publishes nothing', async (status) => {
    dependencies(status);
    const responses = [
      await request(app).post('/direct-messages').set('authorization', token())
        .send({ recipientId: B, clientMsgId: 'new', content: custom, 'x-user-id': C }),
      await request(app).post(`${base}/messages`).set('authorization', token())
        .send({ clientMsgId: 'new', content: custom }),
      await request(app).patch(messagePath).set('authorization', token()).send({ content: custom }),
      await request(app).put(`${messagePath}/reactions/${encodeURIComponent(custom)}`).set('authorization', token()),
    ];
    for (const response of responses) {
      expect(response.status).toBe(status);
      expect(response.body.error.code).toBe(status === 403 ? 'premium_required' : 'premium_verification_unavailable');
    }
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
    expect(mocks.changeDirectReaction).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
    for (const [, options] of mocks.fetch.mock.calls.filter(([url]) => String(url).startsWith('http://billing:'))) {
      expect(options.headers['x-user-id']).toBe(A);
    }
  });
  it('allows Premium custom sends, edits and reactions through every DM entry', async () => {
    dependencies(200);
    expect((await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, clientMsgId: 'new', content: custom })).status).toBe(201);
    expect((await request(app).post(`${base}/messages`).set('authorization', token())
      .send({ clientMsgId: 'new', content: custom })).status).toBe(201);
    expect((await request(app).patch(messagePath).set('authorization', token()).send({ content: custom })).status).toBe(200);
    expect((await request(app).put(`${messagePath}/reactions/${encodeURIComponent(custom)}`)
      .set('authorization', token())).status).toBe(201);
  });
  it('keeps normal sends/edits, Unicode reactions and custom reaction removal working with Billing offline', async () => {
    dependencies(503);
    expect((await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, clientMsgId: 'normal', content: 'hola 👍' })).status).toBe(201);
    expect((await request(app).post(`${base}/messages`).set('authorization', token())
      .send({ clientMsgId: 'normal', content: 'hola' })).status).toBe(201);
    expect((await request(app).patch(messagePath).set('authorization', token()).send({ content: 'editado' })).status).toBe(200);
    expect((await request(app).put(`${messagePath}/reactions/${encodeURIComponent('👍')}`)
      .set('authorization', token())).status).toBe(201);
    expect((await request(app).delete(`${messagePath}/reactions/${encodeURIComponent(custom)}`)
      .set('authorization', token())).status).toBe(204);
    expect(mocks.fetch.mock.calls.some(([url]) => String(url).startsWith('http://billing:'))).toBe(false);
  });
  it('preserves existing historical tokens but rejects extra uses when Premium expired', async () => {
    dependencies(403);
    mocks.editDirectMessage.mockImplementation(async (_conversationId, _messageId, _authorId, content, authorizeContent) => ({
      ...message, content: await authorizeContent(content, custom),
    }));
    const preserved = await request(app).patch(messagePath).set('authorization', token()).send({ content: `hola ${custom}` });
    expect(preserved.status).toBe(200);
    expect(preserved.body.content).toBe(`hola ${custom}`);
    expect(mocks.fetch).not.toHaveBeenCalled();
    const duplicate = await request(app).patch(messagePath).set('authorization', token()).send({ content: `${custom} ${custom}` });
    expect(duplicate.status).toBe(403);
  });
  it('does not repeat persistence on an HTTP retry after completed Premium send and expiry', async () => {
    dependencies(200);
    const send = () => request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, clientMsgId: 'same-key', content: custom });
    expect((await send()).status).toBe(201);
    dependencies(403);
    expect((await send()).status).toBe(403);
    expect(mocks.sendDirectMessage).toHaveBeenCalledTimes(1);
  });
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.revoked.mockResolvedValue(false);
  mocks.publishEvent.mockResolvedValue(undefined);
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => [{ id: B }] });
  mocks.getDirectConversation.mockResolvedValue(conversation);
  mocks.sendDirectMessage.mockResolvedValue({ conversation, message, wasReplayed: false, wasCreated: true });
  mocks.directBlocked.mockResolvedValue(false);
  mocks.setBlock.mockResolvedValue(undefined);
  mocks.getDirectMessage.mockResolvedValue(message);
  mocks.editDirectMessage.mockResolvedValue({ ...message, edited: true, content: 'editado' });
  mocks.deleteDirectMessage.mockResolvedValue({ ...message, content: '', deleted: true });
  mocks.getDirectHistory.mockResolvedValue({ items: [message], nextCursor: null, prevCursor: null });
  mocks.listDirectConversations.mockResolvedValue({ items: [conversation], nextCursor: null });
  mocks.getDirectReactions.mockResolvedValue({ conversationId: CONVERSATION, reactions: [] });
  mocks.changeDirectReaction.mockResolvedValue(true);
  mocks.listDirectPins.mockResolvedValue([]);
  mocks.deleteDirectPin.mockResolvedValue(false);
});

describe('direct message RabbitMQ events', () => {
  it('delegates the durable send with the authenticated author and canonical recipient', async () => {
    expect((await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, content: 'hola', clientMsgId: 'send-1', participantIds: [C] })).status).toBe(201);
    expect(mocks.sendDirectMessage).toHaveBeenCalledWith({
      authorId: A, recipientId: B, content: 'hola', clientMsgId: 'send-1', attachments: [], forwarded: null,
    });
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
  it('does not publish duplicates for an idempotent send retry', async () => {
    mocks.sendDirectMessage.mockResolvedValue({ conversation, message, wasReplayed: true, wasCreated: false });
    expect((await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, content: 'hola', clientMsgId: 'send-1' })).status).toBe(200);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
  it('leaves partial-send event recovery to the persistent relay', async () => {
    mocks.sendDirectMessage.mockResolvedValue({ conversation, message, wasReplayed: false, wasCreated: false });
    await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, content: 'hola', clientMsgId: 'send-1' });
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
  it('uses the existing conversation recipient for dm.created, ignoring client overrides', async () => {
    await request(app).post(`${base}/messages`).set('authorization', token())
      .send({ recipientId: C, senderId: C, content: 'hola', clientMsgId: 'send-1' });
    expect(mocks.sendDirectMessage).toHaveBeenCalledWith({
      authorId: A, recipientId: B, content: 'hola', clientMsgId: 'send-1', attachments: [], forwarded: null,
    });
  });
  it.each(['/direct-messages', `${base}/messages`])('publishes nothing for a blocked send through %s', async (path) => {
    mocks.sendDirectMessage.mockRejectedValue(new DirectError(403, 'direct_message_blocked', 'cannot send direct messages to this user'));
    const response = await request(app).post(path).set('authorization', token())
      .send({ recipientId: B, content: 'hola', clientMsgId: 'send-1' });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('direct_message_blocked');
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
  it('publishes nothing when message persistence fails', async () => {
    mocks.sendDirectMessage.mockRejectedValue(new Error('Cassandra unavailable'));
    const response = await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, content: 'hola', clientMsgId: 'send-1' });
    expect(response.status).toBe(500);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
  it('publishes edit and deletion snapshots, including the soft-delete flags', async () => {
    await request(app).patch(messagePath).set('authorization', token()).send({ content: 'editado' });
    await request(app).delete(messagePath).set('authorization', token());
    expect(mocks.publishEvent).toHaveBeenNthCalledWith(1, 'dm.updated', {
      conversation, message: { ...message, content: 'editado', edited: true },
    });
    expect(mocks.publishEvent).toHaveBeenNthCalledWith(2, 'dm.deleted', {
      conversation, message: { ...message, content: '', deleted: true },
    });
    expect(mocks.publishEvent).toHaveBeenCalledTimes(2);
  });
  it('publishes a full reactions snapshot only for an actual change', async () => {
    const reactions = [{ emoji: '👍', count: 1, userIds: [B] }];
    mocks.getDirectReactions.mockResolvedValue({ conversationId: CONVERSATION, reactions });
    const path = `${messagePath}/reactions/${encodeURIComponent('👍')}`;
    await request(app).put(path).set('authorization', token(B));
    mocks.changeDirectReaction.mockResolvedValue(false);
    await request(app).put(path).set('authorization', token(B));
    expect(mocks.publishEvent).toHaveBeenCalledTimes(1);
    expect(mocks.publishEvent).toHaveBeenCalledWith('dm.reaction.added', {
      conversation, messageId: MESSAGE, userId: B, emoji: '👍', reactions,
    });
    mocks.changeDirectReaction.mockResolvedValue(true);
    mocks.getDirectReactions.mockResolvedValue({ conversationId: CONVERSATION, reactions: [] });
    await request(app).delete(path).set('authorization', token(B));
    expect(mocks.publishEvent).toHaveBeenLastCalledWith('dm.reaction.removed', {
      conversation, messageId: MESSAGE, userId: B, emoji: '👍', reactions: [],
    });
  });
  it('does not turn a persisted message into an HTTP failure if the broker is unavailable', async () => {
    mocks.publishEvent.mockRejectedValue(new Error('broker unavailable'));
    const response = await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, content: 'hola', clientMsgId: 'send-1' });
    expect(response.status).toBe(201);
    expect(response.body.messageId).toBe(MESSAGE);
  });
  it('does not publish when participation or author permissions are rejected', async () => {
    mocks.getDirectConversation.mockRejectedValue(new DirectError(403, 'forbidden', 'not a participant'));
    await request(app).patch(messagePath).set('authorization', token(C)).send({ content: 'forbidden' });
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
});

describe('authenticated direct-message blocks', () => {
  const blockPath = `/direct-messages/blocks/${B}`;
  it('stores only a block owned by the JWT identity, and supports idempotent removal', async () => {
    expect((await request(app).put(blockPath).set('authorization', token())
      .send({ blockerId: C })).status).toBe(204);
    expect(mocks.setBlock).toHaveBeenCalledWith(A, B, true);
    mocks.directBlocked.mockResolvedValue(true);
    expect((await request(app).get(blockPath).set('authorization', token())).body).toEqual({ blocked: true, canSend: false });
    expect(mocks.directBlocked).toHaveBeenCalledWith(A, B);
    expect((await request(app).delete(blockPath).set('authorization', token())).status).toBe(204);
    expect(mocks.setBlock).toHaveBeenLastCalledWith(A, B, false);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
  it.each([
    [false, false, true],
    [true, false, false],
    [false, true, false],
    [true, true, false],
  ])('reports own block %s and send availability when recipient block is %s', async (ownBlock, recipientBlock, canSend) => {
    mocks.directBlocked.mockImplementation(async (blockerId: string) => blockerId === A ? ownBlock : recipientBlock);
    expect((await request(app).get(blockPath).set('authorization', token())).body).toEqual({ blocked: ownBlock, canSend });
    expect(mocks.directBlocked).toHaveBeenCalledWith(A, B);
    expect(mocks.directBlocked).toHaveBeenCalledWith(B, A);
  });
  it.each(['get', 'put', 'delete'] as const)('rejects unauthenticated %s requests', async (method) => {
    expect((await request(app)[method](blockPath)).status).toBe(401);
    expect(mocks.setBlock).not.toHaveBeenCalled();
    expect(mocks.directBlocked).not.toHaveBeenCalled();
  });
  it.each([A, 'invalid'])('rejects self-blocking and malformed IDs (%s)', async (id) => {
    expect((await request(app).put(`/direct-messages/blocks/${id}`).set('authorization', token())).status).toBe(400);
    expect(mocks.setBlock).not.toHaveBeenCalled();
  });
  it('does not block an unknown user', async () => {
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => [] });
    expect((await request(app).put(blockPath).set('authorization', token())).status).toBe(404);
    expect(mocks.setBlock).not.toHaveBeenCalled();
  });
});

describe('direct REST authentication and privacy', () => {
  it.each([undefined, 'Bearer garbage', token(A, 'refresh'), token(A, 'access', 'wrong-secret')])(
    'rejects missing or invalid access tokens (%s)', async (authorization) => {
      const req = request(app).get('/direct-conversations').set('x-user-id', A);
      if (authorization) req.set('authorization', authorization);
      expect((await req).status).toBe(401);
      expect(mocks.listDirectConversations).not.toHaveBeenCalled();
    },
  );
  it('rejects a revoked token', async () => {
    mocks.revoked.mockResolvedValue(true);
    expect((await request(app).get(base).set('authorization', token())).status).toBe(401);
  });
  it('takes the author from the JWT and validates the recipient in Users', async () => {
    const res = await request(app).post('/direct-messages').set('authorization', token())
      .set('x-user-id', C).send({ recipientId: B, authorId: C, content: 'hola', clientMsgId: 'send-1' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual(message);
    expect(mocks.sendDirectMessage).toHaveBeenCalledWith({
      authorId: A, recipientId: B, content: 'hola', clientMsgId: 'send-1', attachments: [], forwarded: null,
    });
    expect(String(mocks.fetch.mock.calls[0]![0])).toBe(`${config.usersServiceUrl}/users?ids=${B}`);
  });
  it.each([
    ['get', '/messages'], ['get', ''], ['post', '/messages'], ['get', `/messages/${MESSAGE}`],
    ['patch', `/messages/${MESSAGE}`], ['delete', `/messages/${MESSAGE}`],
    ['get', `/messages/${MESSAGE}/reactions`], ['put', `/messages/${MESSAGE}/reactions/ok`],
    ['delete', `/messages/${MESSAGE}/reactions/ok`],
  ] as const)('rejects a third participant on %s %s before any message access', async (method, suffix) => {
    mocks.getDirectConversation.mockRejectedValue(new DirectError(403, 'forbidden', 'not a participant'));
    const res = await request(app)[method](`${base}${suffix}`).set('authorization', token(C))
      .send({ content: 'hola', clientMsgId: 'send-1' });
    expect(res.status).toBe(403);
    for (const name of ['sendDirectMessage', 'getDirectHistory', 'getDirectMessage', 'editDirectMessage',
      'deleteDirectMessage', 'getDirectReactions', 'changeDirectReaction'] as const) {
      expect(mocks[name]).not.toHaveBeenCalled();
    }
  });
});

describe('sending and querying direct conversations', () => {
  it.each([
    [{ recipientId: A, content: 'hola', clientMsgId: '1' }, 'invalid_recipient'],
    [{ recipientId: 'invalid', content: 'hola', clientMsgId: '1' }, 'invalid_recipient'],
    [{ recipientId: B, content: '', clientMsgId: '1' }, 'invalid_content'],
    [{ recipientId: B, content: 'x'.repeat(2001), clientMsgId: '1' }, 'invalid_content'],
    [{ recipientId: B, content: 'hola' }, 'invalid_client_msg_id'],
  ])('rejects invalid sending input', async (body, code) => {
    const res = await request(app).post('/direct-messages').set('authorization', token()).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(code);
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
  });
  it('returns 404 without persisting if the recipient does not exist', async () => {
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => [] });
    const res = await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, content: 'hola', clientMsgId: '1' });
    expect(res.status).toBe(404);
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
  });
  it('returns 503 without persisting when Users is unavailable', async () => {
    mocks.fetch.mockRejectedValue(new Error('offline'));
    const res = await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, content: 'hola', clientMsgId: '1' });
    expect(res.status).toBe(503);
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
  });
  it('returns 200 for a retry and ignores a body recipient on an existing conversation', async () => {
    mocks.sendDirectMessage.mockResolvedValue({ conversation, message, wasReplayed: true });
    const res = await request(app).post(`${base}/messages`).set('authorization', token())
      .send({ recipientId: C, content: 'hola', clientMsgId: '1' });
    expect(res.status).toBe(200);
    expect(mocks.sendDirectMessage.mock.calls[0]![0].recipientId).toBe(B);
  });
  it('lists only the authenticated user inbox and returns conversation metadata', async () => {
    const res = await request(app).get(`/direct-conversations?limit=10&cursor=${CONVERSATION}`)
      .set('authorization', token()).set('x-user-id', C);
    expect(res.status).toBe(200);
    expect(mocks.listDirectConversations).toHaveBeenCalledWith(A, 10, CONVERSATION);
    expect((await request(app).get(base).set('authorization', token())).body).toEqual(conversation);
  });
  it('returns paginated history and a single message', async () => {
    expect((await request(app).get(`${base}/messages?direction=after&cursor=${MESSAGE}&limit=2`)
      .set('authorization', token())).status).toBe(200);
    expect(mocks.getDirectHistory).toHaveBeenCalledWith({ conversation, direction: 'after', cursor: MESSAGE, limit: 2 });
    expect((await request(app).get(messagePath).set('authorization', token())).body).toEqual(message);
  });
  it.each(['limit=0', 'limit=101', 'limit=1abc', 'direction=sideways', 'cursor=a&cursor=b'])('validates history query %s', async (query) => {
    expect((await request(app).get(`${base}/messages?${query}`).set('authorization', token())).status).toBe(400);
  });
  it('maps missing conversations and bad cursors to the contract errors', async () => {
    mocks.getDirectHistory.mockRejectedValueOnce(new InvalidCursorError('bad cursor'));
    expect((await request(app).get(`${base}/messages?cursor=bad`).set('authorization', token())).status).toBe(400);
    mocks.getDirectConversation.mockRejectedValueOnce(new DirectError(404, 'not_found', 'missing'));
    expect((await request(app).get(base).set('authorization', token())).status).toBe(404);
  });
});

describe('editing, deleting and reacting to direct messages', () => {
  it('edits an authored message and soft-deletes it', async () => {
    const res = await request(app).patch(messagePath).set('authorization', token()).send({ content: 'editado' });
    expect(res.status).toBe(200);
    expect(res.body.edited).toBe(true);
    expect(mocks.editDirectMessage).toHaveBeenCalledWith(CONVERSATION, MESSAGE, A, 'editado', expect.any(Function));
    expect((await request(app).delete(messagePath).set('authorization', token())).status).toBe(204);
    expect(mocks.deleteDirectMessage).toHaveBeenCalledWith(CONVERSATION, MESSAGE, A);
  });
  it.each(['patch', 'delete'] as const)('rejects %s by the other participant', async (method) => {
    mocks.editDirectMessage.mockRejectedValue(new DirectError(403, 'forbidden', 'author only'));
    mocks.deleteDirectMessage.mockRejectedValue(new DirectError(403, 'forbidden', 'author only'));
    expect((await request(app)[method](messagePath).set('authorization', token(B))
      .send({ content: 'editado' })).status).toBe(403);
  });
  it('returns 404 for a message in another conversation', async () => {
    mocks.editDirectMessage.mockRejectedValue(new DirectError(404, 'not_found', 'wrong conversation'));
    expect((await request(app).patch(messagePath).set('authorization', token())
      .send({ content: 'editado' })).status).toBe(404);
  });
  it('adds, lists and removes reactions idempotently', async () => {
    const path = `${messagePath}/reactions/${encodeURIComponent('👍')}`;
    expect((await request(app).put(path).set('authorization', token(B))).status).toBe(201);
    expect(mocks.changeDirectReaction).toHaveBeenCalledWith(CONVERSATION, MESSAGE, B, '👍', true);
    mocks.changeDirectReaction.mockResolvedValue(false);
    expect((await request(app).put(path).set('authorization', token(B))).status).toBe(200);
    expect((await request(app).get(`${messagePath}/reactions`).set('authorization', token())).status).toBe(200);
    expect((await request(app).delete(path).set('authorization', token(B))).status).toBe(204);
  });
  it('validates ids and edited content before touching message data', async () => {
    expect((await request(app).get('/direct-conversations/bad').set('authorization', token())).status).toBe(400);
    expect((await request(app).get(`${base}/messages/bad`).set('authorization', token())).status).toBe(400);
    expect((await request(app).patch(messagePath).set('authorization', token()).send({ content: '' })).status).toBe(400);
    expect(mocks.getDirectMessage).not.toHaveBeenCalled();
    expect(mocks.editDirectMessage).not.toHaveBeenCalled();
  });
});

describe('aislamiento temporal en un servidor', () => {
  it('no afecta a los DMs: no consultan servers y no devuelven member_timed_out', async () => {
    // Si algo consultara el check de canales, servers respondería "aislado".
    mocks.fetch.mockImplementation(async (url: string) =>
      String(url).includes('/internal/channels/')
        ? {
            ok: true,
            status: 200,
            json: async () => ({
              allowed: true,
              permissions: ['VIEW_CHANNEL'],
              timedOutUntil: '2026-11-14T12:10:00.000Z',
            }),
          }
        : { ok: true, json: async () => [{ id: B }] },
    );
    const responses = [
      await request(app).post('/direct-messages').set('authorization', token())
        .send({ recipientId: B, content: 'hola', clientMsgId: 'send-1' }),
      await request(app).post(`${base}/messages`).set('authorization', token())
        .send({ content: 'hola', clientMsgId: 'send-2' }),
      await request(app).patch(messagePath).set('authorization', token()).send({ content: 'editado' }),
      await request(app).put(`${messagePath}/reactions/${encodeURIComponent('👍')}`)
        .set('authorization', token()),
      await request(app).delete(messagePath).set('authorization', token()),
    ];
    for (const response of responses) {
      expect(response.status).toBeLessThan(300);
      expect(response.body?.error?.code).not.toBe('member_timed_out');
    }
    expect(mocks.fetch.mock.calls.some(([url]) => String(url).includes('/internal/channels/')))
      .toBe(false);
  });
});

describe('direct pinned messages', () => {
  const pin = { messageId: MESSAGE, pinnedBy: B, pinnedAt: '2026-10-02T00:00:00.000Z' };
  const notice = { ...message, messageId: '681d3c50-bccb-11f1-8de9-0242ac120002', authorId: B, content: '',
    clientMsgId: undefined, system: { type: 'pin', pinnedMessageId: MESSAGE } };
  const pinPath = `${base}/pins/${MESSAGE}`;

  it('lists pins with their messages, skipping deleted or missing ones', async () => {
    const gone = '781d3c50-bccb-11f1-8de9-0242ac120002';
    const removed = '881d3c50-bccb-11f1-8de9-0242ac120002';
    mocks.listDirectPins.mockResolvedValue([pin, { ...pin, messageId: gone }, { ...pin, messageId: removed }]);
    mocks.getDirectMessage.mockImplementation(async (_conversationId: string, messageId: string) => {
      if (messageId === gone) throw new DirectError(404, 'not_found', 'message not found');
      return messageId === removed ? { ...message, messageId, deleted: true } : { ...message, pinned: true };
    });
    const response = await request(app).get(`${base}/pins`).set('authorization', token(B));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ conversationId: CONVERSATION, items: [{ ...pin, message: { ...message, pinned: true } }] });
  });

  it('pins the other participant message, leaves a notice and publishes dm.pinned', async () => {
    mocks.pinDirectMessage.mockResolvedValue({ pin, created: true });
    mocks.createDirectSystemMessage.mockResolvedValue(notice);
    const response = await request(app).put(pinPath).set('authorization', token(B));
    expect(response.status).toBe(201);
    expect(mocks.pinDirectMessage).toHaveBeenCalledWith(conversation, MESSAGE, B);
    expect(mocks.createDirectSystemMessage).toHaveBeenCalledWith(CONVERSATION, B, { type: 'pin', pinnedMessageId: MESSAGE });
    expect(response.body).toMatchObject({ conversationId: CONVERSATION, ...pin, systemMessage: { system: notice.system } });
    expect(mocks.publishEvent).toHaveBeenCalledWith('dm.pinned', expect.objectContaining({
      conversation, messageId: MESSAGE, userId: B, pinnedAt: pin.pinnedAt,
    }));
  });

  it('an existing pin answers 200 without a new notice or event', async () => {
    mocks.pinDirectMessage.mockResolvedValue({ pin, created: false });
    expect((await request(app).put(pinPath).set('authorization', token())).status).toBe(200);
    expect(mocks.createDirectSystemMessage).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('maps pin errors and only lets participants in', async () => {
    mocks.pinDirectMessage.mockRejectedValue(new DirectError(409, 'pin_limit_reached', 'too many'));
    expect((await request(app).put(pinPath).set('authorization', token())).body.error.code).toBe('pin_limit_reached');
    expect((await request(app).put(`${base}/pins/bad`).set('authorization', token())).status).toBe(400);
    mocks.getDirectConversation.mockRejectedValue(new DirectError(403, 'forbidden', 'only participants'));
    expect((await request(app).get(`${base}/pins`).set('authorization', token(C))).status).toBe(403);
  });

  it('unpins and publishes dm.unpinned only when it was pinned', async () => {
    mocks.deleteDirectPin.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await request(app).delete(pinPath).set('authorization', token())).status).toBe(204);
    expect((await request(app).delete(pinPath).set('authorization', token())).status).toBe(204);
    expect(mocks.publishEvent).toHaveBeenCalledTimes(1);
    expect(mocks.publishEvent).toHaveBeenCalledWith('dm.unpinned', { conversation, messageId: MESSAGE, userId: A });
  });

  it('deleting a pinned message also unpins it', async () => {
    mocks.deleteDirectPin.mockResolvedValue(true);
    expect((await request(app).delete(messagePath).set('authorization', token())).status).toBe(204);
    expect(mocks.publishEvent).toHaveBeenCalledWith('dm.unpinned', { conversation, messageId: MESSAGE, userId: A });
  });
});

describe('direct message link previews', () => {
  it('schedules the previews after a new send and after an edit, not on a retry', async () => {
    await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, content: 'https://a.com', clientMsgId: 'send-1' });
    expect(jobs.scheduleDirectEmbeds).toHaveBeenCalledWith(message);

    jobs.scheduleDirectEmbeds.mockClear();
    mocks.sendDirectMessage.mockResolvedValue({ conversation, message, wasReplayed: true, wasCreated: false });
    await request(app).post('/direct-messages').set('authorization', token())
      .send({ recipientId: B, content: 'https://a.com', clientMsgId: 'send-1' });
    expect(jobs.scheduleDirectEmbeds).not.toHaveBeenCalled();

    await request(app).patch(messagePath).set('authorization', token()).send({ content: 'editado' });
    expect(jobs.scheduleDirectEmbeds).toHaveBeenCalledWith({ ...message, content: 'editado', edited: true });
  });
});
