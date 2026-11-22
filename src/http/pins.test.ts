import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PinLimitError, PinSystemMessageError, PinTargetNotFoundError } from '../data/pins.js';
import type * as ChannelsModule from '../data/channels.js';
import type * as HistoryModule from '../data/history.js';
import type * as MembershipModule from '../infra/membership.js';
import type * as MessagesModule from '../data/messages.js';
import type * as PinsModule from '../data/pins.js';

const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  checkChannelMembership: vi.fn(),
  listPins: vi.fn(),
  pinMessage: vi.fn(),
  unpinMessage: vi.fn(),
  getChannelMessagesByIds: vi.fn(),
  deleteMessage: vi.fn(),
  createSystemMessage: vi.fn(),
  publishEvent: vi.fn(),
}));

vi.mock('../data/channels.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ChannelsModule>()),
  isChannelDeleted: mocks.isChannelDeleted,
}));
vi.mock('../infra/membership.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MembershipModule>()),
  checkChannelMembership: mocks.checkChannelMembership,
}));
vi.mock('../data/pins.js', async (importOriginal) => ({
  ...(await importOriginal<typeof PinsModule>()),
  listPins: mocks.listPins,
  pinMessage: mocks.pinMessage,
  unpinMessage: mocks.unpinMessage,
}));
vi.mock('../data/history.js', async (importOriginal) => ({
  ...(await importOriginal<typeof HistoryModule>()),
  getChannelMessagesByIds: mocks.getChannelMessagesByIds,
}));
vi.mock('../data/messages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MessagesModule>()),
  deleteMessage: mocks.deleteMessage,
  createSystemMessage: mocks.createSystemMessage,
}));
vi.mock('../infra/media.js', () => ({ deleteMediaObjects: vi.fn() }));
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));

import { createApp } from './server.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const SERVER_ID = '99999999-8888-4777-8666-555555555555';
const USER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const AUTHOR = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
const MESSAGE_ID = '0b1c7e40-c6d1-11f0-8de9-0242ac120002';
const OTHER_ID = '1b1c7e40-c6d1-11f0-8de9-0242ac120002';

const app = createApp();

const message = (messageId: string, overrides: Record<string, unknown> = {}) => ({
  messageId,
  channelId: CHANNEL,
  authorId: AUTHOR,
  content: 'reglas del canal',
  mentions: [],
  edited: false,
  deleted: false,
  pinned: true,
  createdAt: '2026-11-22T00:00:00.000Z',
  reactionsCount: 0,
  ...overrides,
});

const pin = { messageId: MESSAGE_ID, pinnedBy: USER, pinnedAt: '2026-11-22T10:00:00.000Z' };

const notice = {
  ...message('2b1c7e40-c6d1-11f0-8de9-0242ac120002', { content: '', pinned: undefined }),
  authorId: USER,
  system: { type: 'pin', pinnedMessageId: MESSAGE_ID },
};

const membership = (permissions: string[], extra: Record<string, unknown> = {}) => ({
  allowed: true,
  permissions,
  blockedWords: [],
  serverId: SERVER_ID,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isChannelDeleted.mockResolvedValue(false);
  mocks.checkChannelMembership.mockResolvedValue(
    membership(['VIEW_CHANNEL', 'SEND_MESSAGES', 'PIN_MESSAGES']),
  );
  mocks.pinMessage.mockResolvedValue({ pin, created: true });
  mocks.unpinMessage.mockResolvedValue(true);
  mocks.getChannelMessagesByIds.mockResolvedValue([message(MESSAGE_ID)]);
  mocks.createSystemMessage.mockResolvedValue(notice);
});

describe('GET /channels/:channelId/pins', () => {
  it('devuelve los fijados con su mensaje y omite los borrados o inexistentes', async () => {
    mocks.checkChannelMembership.mockResolvedValue(membership(['VIEW_CHANNEL']));
    mocks.listPins.mockResolvedValue([
      pin,
      { ...pin, messageId: OTHER_ID },
      { ...pin, messageId: '2b1c7e40-c6d1-11f0-8de9-0242ac120002' },
    ]);
    mocks.getChannelMessagesByIds.mockResolvedValue([
      message(MESSAGE_ID),
      message(OTHER_ID, { deleted: true, content: '' }),
    ]);

    const res = await request(app).get(`/channels/${CHANNEL}/pins`).set('x-user-id', USER);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ channelId: CHANNEL, items: [{ ...pin, message: message(MESSAGE_ID) }] });
  });

  it('exige ser miembro del canal', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: false, permissions: [], blockedWords: [] });
    const res = await request(app).get(`/channels/${CHANNEL}/pins`).set('x-user-id', USER);
    expect(res.status).toBe(403);
    expect(mocks.listPins).not.toHaveBeenCalled();
  });

  it('404 si el canal se borró', async () => {
    mocks.isChannelDeleted.mockResolvedValue(true);
    const res = await request(app).get(`/channels/${CHANNEL}/pins`).set('x-user-id', USER);
    expect(res.status).toBe(404);
  });
});

describe('PUT /channels/:channelId/pins/:messageId', () => {
  const put = (messageId = MESSAGE_ID) =>
    request(app).put(`/channels/${CHANNEL}/pins/${messageId}`).set('x-user-id', USER);

  it('fija el mensaje de otro autor y publica message.pinned con el mensaje', async () => {
    const res = await put(MESSAGE_ID.toUpperCase());

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      channelId: CHANNEL,
      ...pin,
      message: message(MESSAGE_ID),
      systemMessage: notice,
    });
    expect(mocks.createSystemMessage).toHaveBeenCalledWith({
      channelId: CHANNEL,
      authorId: USER,
      system: { type: 'pin', pinnedMessageId: MESSAGE_ID },
    });
    expect(mocks.pinMessage).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER,
    });
    expect(mocks.publishEvent).toHaveBeenCalledWith('message.pinned', {
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER,
      pinnedAt: pin.pinnedAt,
      message: message(MESSAGE_ID),
      systemMessage: notice,
      serverId: SERVER_ID,
    });
  });

  it('si el aviso no se pudo crear, el fijado igual se confirma y se publica', async () => {
    mocks.createSystemMessage.mockRejectedValue(new Error('cassandra caída'));
    const res = await put();
    expect(res.status).toBe(201);
    expect(res.body.systemMessage).toBeNull();
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.pinned',
      expect.objectContaining({ systemMessage: null }),
    );
  });

  it('un aviso del sistema no se fija', async () => {
    mocks.pinMessage.mockRejectedValueOnce(new PinSystemMessageError());
    const res = await put();
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('system_message_not_pinnable');
  });

  it('ya fijado: 200 sin evento ni aviso nuevo', async () => {
    mocks.pinMessage.mockResolvedValue({ pin, created: false });
    const res = await put();
    expect(res.status).toBe(200);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
    expect(mocks.createSystemMessage).not.toHaveBeenCalled();
  });

  it('sin PIN_MESSAGES: 403 missing_permission', async () => {
    mocks.checkChannelMembership.mockResolvedValue(membership(['VIEW_CHANNEL', 'SEND_MESSAGES']));
    const res = await put();
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('missing_permission');
    expect(mocks.pinMessage).not.toHaveBeenCalled();
  });

  it('aislado: 403 member_timed_out con el fin del aislamiento', async () => {
    const until = '2026-11-22T12:00:00.000Z';
    mocks.checkChannelMembership.mockResolvedValue(
      membership(['VIEW_CHANNEL'], { timedOutUntil: until }),
    );
    const res = await put();
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'member_timed_out', until });
  });

  it('mapea mensaje inexistente a 404 y el tope a 409', async () => {
    mocks.pinMessage.mockRejectedValueOnce(new PinTargetNotFoundError());
    expect((await put()).status).toBe(404);
    mocks.pinMessage.mockRejectedValueOnce(new PinLimitError());
    const res = await put();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('pin_limit_reached');
  });

  it('rechaza un messageId que no es timeuuid', async () => {
    const res = await put('no-es-un-id');
    expect(res.status).toBe(400);
  });

  it('si el canal se borró en el medio, deshace el fijado', async () => {
    mocks.isChannelDeleted.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const res = await put();
    expect(res.status).toBe(404);
    expect(mocks.unpinMessage).toHaveBeenCalledWith(CHANNEL, MESSAGE_ID);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
});

describe('DELETE /channels/:channelId/pins/:messageId', () => {
  const del = () =>
    request(app).delete(`/channels/${CHANNEL}/pins/${MESSAGE_ID}`).set('x-user-id', USER);

  it('desfija y publica message.unpinned', async () => {
    const res = await del();
    expect(res.status).toBe(204);
    expect(mocks.publishEvent).toHaveBeenCalledWith('message.unpinned', {
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER,
      serverId: SERVER_ID,
    });
  });

  it('si no estaba fijado responde 204 sin evento', async () => {
    mocks.unpinMessage.mockResolvedValue(false);
    expect((await del()).status).toBe(204);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('también exige PIN_MESSAGES', async () => {
    mocks.checkChannelMembership.mockResolvedValue(membership(['VIEW_CHANNEL', 'SEND_MESSAGES']));
    expect((await del()).status).toBe(403);
    expect(mocks.unpinMessage).not.toHaveBeenCalled();
  });
});

describe('DELETE /channels/:channelId/messages/:messageId', () => {
  it('borrar un mensaje fijado lo desfija y avisa', async () => {
    mocks.deleteMessage.mockResolvedValue({
      channelId: CHANNEL,
      content: 'reglas del canal',
      edited: false,
      attachments: [],
    });

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(204);
    expect(mocks.unpinMessage).toHaveBeenCalledWith(CHANNEL, MESSAGE_ID);
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.unpinned',
      expect.objectContaining({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: AUTHOR }),
    );
  });
});
