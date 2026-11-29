import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../config/index.js';
import type * as ActivityModule from '../data/activity.js';
import type * as MediaModule from '../infra/media.js';
import type * as ChannelsModule from '../data/channels.js';
import type * as DirectModule from '../data/direct.js';
import type * as MembershipModule from '../infra/membership.js';
import type * as MessagesModule from '../data/messages.js';

const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  checkChannelMembership: vi.fn(),
  resolveMentions: vi.fn(),
  sendMessage: vi.fn(),
  deleteMessage: vi.fn(),
  publishEvent: vi.fn(),
  purgeMessage: vi.fn(),
  recordActivityMessage: vi.fn(),
  getMediaObject: vi.fn(),
  deleteMediaObjects: vi.fn(),
  sendDirectMessage: vi.fn(),
  getDirectConversation: vi.fn(),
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
  deleteMessage: mocks.deleteMessage,
}));
vi.mock('../data/direct.js', async (importOriginal) => ({
  ...(await importOriginal<typeof DirectModule>()),
  sendDirectMessage: mocks.sendDirectMessage,
  getDirectConversation: mocks.getDirectConversation,
}));
vi.mock('../infra/media.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MediaModule>()),
  getMediaObject: mocks.getMediaObject,
  deleteMediaObjects: mocks.deleteMediaObjects,
}));
vi.mock('../infra/revocation.js', () => ({ isTokenRevoked: mocks.revoked }));
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));

import { createApp } from './server.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const MESSAGE_ID = '581d3c50-bccb-11f1-8de9-0242ac120002';
const AUTHOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RECIPIENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BASE = 'http://storage.test/discordia-media';
const KEY = 'attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png';
const PDF_KEY = 'attachment/1b4e28ba-2fa1-41d2-883f-0016d3cca427.pdf';
const IMAGE = { url: `${BASE}/${KEY}`, name: 'foto.png' };
const PDF = { url: `${BASE}/${PDF_KEY}`, name: 'apunte.pdf' };
const STORED_IMAGE = { ...IMAGE, contentType: 'image/png', sizeBytes: 2048 };
const STORED_PDF = { ...PDF, contentType: 'application/pdf', sizeBytes: 4096 };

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
  attachments: [STORED_IMAGE],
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
  mocks.getMediaObject.mockImplementation(async (objectKey: string) =>
    objectKey === KEY
      ? { objectKey, sizeBytes: 2048, contentType: 'image/png' }
      : objectKey === PDF_KEY
        ? { objectKey, sizeBytes: 4096, contentType: 'application/pdf' }
        : null,
  );
  mocks.deleteMediaObjects.mockResolvedValue(undefined);
  mocks.sendMessage.mockResolvedValue({ message: sentMessage(), wasReplayed: false });
  mocks.publishEvent.mockResolvedValue(undefined);
  mocks.revoked.mockResolvedValue(false);
});

afterEach(() => {
  config.mediaPublicBaseUrl = originalBase;
  vi.unstubAllGlobals();
});

describe('POST /channels/:channelId/messages con adjuntos', () => {
  it('CA1: persiste los adjuntos con tipo y tamaño reales y los publica en message.created', async () => {
    mocks.sendMessage.mockResolvedValue({
      message: sentMessage({ content: 'mirá', attachments: [STORED_IMAGE, STORED_PDF] }),
      wasReplayed: false,
    });

    const res = await post({ clientMsgId: 'c-1', content: 'mirá', attachments: [IMAGE, PDF] });

    expect(res.status).toBe(201);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'mirá', attachments: [STORED_IMAGE, STORED_PDF] }),
    );
    expect(res.body.attachments).toEqual([STORED_IMAGE, STORED_PDF]);
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.created',
      expect.objectContaining({ attachments: [STORED_IMAGE, STORED_PDF] }),
    );
  });

  it('CA1: acepta un mensaje solo con adjuntos (texto vacío)', async () => {
    const res = await post({ clientMsgId: 'c-1', content: '', attachments: [IMAGE] });

    expect(res.status).toBe(201);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: '', attachments: [STORED_IMAGE] }),
    );
  });

  it('sin adjuntos el texto vacío sigue siendo inválido', async () => {
    const res = await post({ clientMsgId: 'c-1', content: '' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_content');
  });

  it('CA2: un archivo de formato no permitido se rechaza con 422 descriptivo, sin persistir', async () => {
    mocks.getMediaObject.mockResolvedValue({ objectKey: KEY, sizeBytes: 10, contentType: 'application/x-msdownload' });

    const res = await post({ clientMsgId: 'c-1', content: 'x', attachments: [IMAGE] });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('unsupported_attachment_type');
    expect(res.body.error.message).toContain('"foto.png"');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('CA3: un archivo de más de 50 MB (el tope Premium) se rechaza con 422 descriptivo, sin persistir', async () => {
    mocks.getMediaObject.mockResolvedValue({
      objectKey: KEY, sizeBytes: 50 * 1024 * 1024 + 1, contentType: 'image/png',
    });

    const res = await post({ clientMsgId: 'c-1', content: 'x', attachments: [IMAGE] });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('attachment_too_large');
    expect(res.body.error.message).toContain('50 MB');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('rechaza una URL que no es de media antes de tocar la membresía', async () => {
    const res = await post({
      clientMsgId: 'c-1', content: 'x', attachments: [{ url: 'https://evil.test/a.png', name: 'a.png' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_attachments');
    expect(mocks.checkChannelMembership).not.toHaveBeenCalled();
  });

  it('sin permiso de envío no consulta a media (no revela si el archivo existe)', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: false, permissions: [] });

    const res = await post({ clientMsgId: 'c-1', content: 'x', attachments: [IMAGE] });

    expect(res.status).toBe(403);
    expect(mocks.getMediaObject).not.toHaveBeenCalled();
  });

  it('un archivo que nunca se subió es 400 attachment_not_found', async () => {
    const res = await post({
      clientMsgId: 'c-1',
      content: 'x',
      attachments: [{ url: `${BASE}/attachment/6fa459ea-ee8a-3ca4-894e-db77e160355e.png`, name: 'a.png' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('attachment_not_found');
  });

  it('borrar el mensaje borra los archivos de sus adjuntos en media', async () => {
    mocks.deleteMessage.mockResolvedValue({
      channelId: CHANNEL, content: '', edited: false, attachments: [STORED_IMAGE, STORED_PDF],
    });

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(204);
    expect(mocks.deleteMediaObjects).toHaveBeenCalledWith([KEY, PDF_KEY]);
  });
});

describe('POST /direct-messages con adjuntos', () => {
  const token = `Bearer ${jwt.sign({ sub: AUTHOR, type: 'access' }, config.jwtSecret, { expiresIn: '1h' })}`;
  const dm = {
    conversationId: 'dddddddd-dddd-5ddd-8ddd-dddddddddddd', messageId: MESSAGE_ID, authorId: AUTHOR,
    content: '', attachments: [STORED_IMAGE], edited: false, deleted: false,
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

  it('CA1: manda los adjuntos validados contra media', async () => {
    const res = await send({ content: '', attachments: [IMAGE] });

    expect(res.status).toBe(201);
    expect(mocks.sendDirectMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: '', attachments: [STORED_IMAGE] }),
    );
    expect(res.body.attachments).toEqual([STORED_IMAGE]);
  });

  it('CA2: formato no permitido → 422', async () => {
    mocks.getMediaObject.mockResolvedValue({ objectKey: KEY, sizeBytes: 10, contentType: 'application/x-msdownload' });

    const res = await send({ content: 'x', attachments: [IMAGE] });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('unsupported_attachment_type');
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
  });

  it('CA3: demasiado grande → 422', async () => {
    mocks.getMediaObject.mockResolvedValue({
      objectKey: KEY, sizeBytes: 51 * 1024 * 1024, contentType: 'image/png',
    });

    const res = await send({ content: 'x', attachments: [IMAGE] });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('attachment_too_large');
  });

  it('forma inválida → 400 invalid_attachments', async () => {
    const res = await send({ content: 'x', attachments: 'nope' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_attachments');
  });
});
