import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenMessageActionError, MessageDeletedError } from '../data/messages.js';
import type * as ActivityModule from '../data/activity.js';
import type * as ChannelsModule from '../data/channels.js';
import type * as MembershipModule from '../infra/membership.js';
import type * as MessagesModule from '../data/messages.js';

const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  checkChannelMembership: vi.fn(),
  resolveMentions: vi.fn(),
  sendMessage: vi.fn(),
  setMessageComponents: vi.fn(),
  getMessageComponents: vi.fn(),
  publishEvent: vi.fn(),
  purgeMessage: vi.fn(),
  recordActivityMessage: vi.fn(),
  scheduleChannelEmbeds: vi.fn(),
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
  setMessageComponents: mocks.setMessageComponents,
  getMessageComponents: mocks.getMessageComponents,
}));
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));
vi.mock('../jobs/link-embeds.js', () => ({ scheduleChannelEmbeds: mocks.scheduleChannelEmbeds }));

import { createApp } from './server.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const SERVER_ID = '99999999-8888-4777-8666-555555555555';
const BOT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const USER = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
const MESSAGE_ID = '0b1c7e40-c6d1-11f0-8de9-0242ac120002';

const app = createApp();

const BUTTONS = [
  { type: 'button', id: 'music:toggle', label: 'Pausar o reanudar', emoji: '⏯️' },
  { type: 'button', id: 'music:skip', label: 'Saltar', emoji: '⏭️' },
];

const sentMessage = {
  messageId: MESSAGE_ID,
  channelId: CHANNEL,
  authorId: BOT,
  content: '▶ Ahora suena: Canción',
  mentions: [],
  mentionedRoles: [],
  mentionsEveryone: false,
  replyTo: null,
  attachments: [],
  components: BUTTONS,
  edited: false,
  deleted: false,
  createdAt: '2026-11-25T00:00:00.000Z',
  reactionsCount: 0,
  clientMsgId: 'c1',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isChannelDeleted.mockResolvedValue(false);
  mocks.checkChannelMembership.mockResolvedValue({
    allowed: true,
    permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
    serverId: SERVER_ID,
  });
  mocks.sendMessage.mockResolvedValue({ message: sentMessage, wasReplayed: false });
  mocks.getMessageComponents.mockResolvedValue({
    authorId: BOT,
    content: sentMessage.content,
    edited: false,
    components: BUTTONS,
  });
});

describe('POST /channels/:channelId/messages con components', () => {
  const send = (body: Record<string, unknown>, bot = true) => {
    const req = request(app).post(`/channels/${CHANNEL}/messages`).set('x-user-id', BOT);
    if (bot) req.set('x-user-bot', 'true');
    return req.send({ clientMsgId: 'c1', content: sentMessage.content, ...body });
  };

  it('un bot manda botones: se guardan y viajan en message.created', async () => {
    const res = await send({ components: BUTTONS });

    expect(res.status).toBe(201);
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ components: BUTTONS }));
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.created',
      expect.objectContaining({ components: BUTTONS }),
    );
  });

  it('una cuenta común no puede poner botones (403)', async () => {
    const res = await send({ components: BUTTONS }, false);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('components_bot_only');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('valida forma, cantidad e ids repetidos (400)', async () => {
    for (const components of [
      'no',
      [{ type: 'select', id: 'a', label: 'x' }],
      [{ type: 'button', id: 'con espacio', label: 'x' }],
      [{ type: 'button', id: 'a', label: '' }],
      [BUTTONS[0], BUTTONS[0]],
      Array.from({ length: 6 }, (_, i) => ({ type: 'button', id: `b${i}`, label: 'x' })),
    ]) {
      const res = await send({ components });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_components');
    }
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('sin components, el envío no cambia', async () => {
    const res = await send({}, false);
    expect(res.status).toBe(201);
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
  });
});

describe('PUT /channels/:channelId/messages/:messageId/components', () => {
  const put = (components: unknown, bot = true) => {
    const req = request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/components`)
      .set('x-user-id', BOT);
    if (bot) req.set('x-user-bot', 'true');
    return req.send({ components });
  };

  it('saca los botones y lo avisa por message.updated (sin marcarlo editado)', async () => {
    mocks.setMessageComponents.mockResolvedValue({
      authorId: BOT,
      content: sentMessage.content,
      edited: false,
      components: [],
    });

    const res = await put([]);

    expect(res.status).toBe(200);
    expect(res.body.components).toEqual([]);
    expect(mocks.setMessageComponents).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      authorId: BOT,
      components: [],
    });
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.updated',
      expect.objectContaining({ messageId: MESSAGE_ID, edited: false, components: [], serverId: SERVER_ID }),
    );
  });

  it('solo bots, solo el autor y no sobre mensajes borrados', async () => {
    expect((await put([], false)).status).toBe(403);

    mocks.setMessageComponents.mockRejectedValueOnce(new ForbiddenMessageActionError('no es tuyo'));
    expect((await put([])).status).toBe(403);

    mocks.setMessageComponents.mockRejectedValueOnce(new MessageDeletedError());
    expect((await put([])).status).toBe(404);

    mocks.setMessageComponents.mockResolvedValueOnce(null);
    expect((await put([])).status).toBe(404);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
});

describe('POST /channels/:channelId/messages/:messageId/interactions', () => {
  const press = (componentId: unknown) =>
    request(app)
      .post(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/interactions`)
      .set('x-user-id', USER)
      .send({ componentId });

  it('publica message.interaction para el bot autor y responde 202', async () => {
    const res = await press('music:skip');

    expect(res.status).toBe(202);
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.interaction',
      expect.objectContaining({
        channelId: CHANNEL,
        messageId: MESSAGE_ID,
        messageAuthorId: BOT,
        componentId: 'music:skip',
        userId: USER,
        serverId: SERVER_ID,
      }),
    );
  });

  it('un botón que el mensaje no tiene (o ya se sacó) es 404', async () => {
    expect((await press('music:loop')).status).toBe(404);
    mocks.getMessageComponents.mockResolvedValueOnce(null);
    expect((await press('music:skip')).status).toBe(404);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('sin ver el canal (403), aislado (403) o sin componentId (400)', async () => {
    mocks.checkChannelMembership.mockResolvedValueOnce({ allowed: false, permissions: [] });
    expect((await press('music:skip')).status).toBe(403);

    mocks.checkChannelMembership.mockResolvedValueOnce({
      allowed: true,
      permissions: ['VIEW_CHANNEL'],
      serverId: SERVER_ID,
      timedOutUntil: '2999-01-01T00:00:00.000Z',
    });
    const timedOut = await press('music:skip');
    expect(timedOut.status).toBe(403);

    expect((await press('')).status).toBe(400);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
});
