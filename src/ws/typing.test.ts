import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import type { Socket as ClientSocket } from 'socket.io-client';
import type { Server as SocketIOServer } from 'socket.io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  checkChannelMembership: vi.fn(),
  getDirectConversation: vi.fn(),
  isDirectBlocked: vi.fn(),
  config: { skipMembershipCheck: true, serversServiceUrl: undefined, jwtSecret: 'test-secret' },
}));

vi.mock('../config/index.js', () => ({ config: mocks.config }));
vi.mock('../data/channels.js', () => ({ isChannelDeleted: async () => false }));
vi.mock('../infra/membership.js', () => ({
  requireMembership: async () => true,
  checkChannelMembership: mocks.checkChannelMembership,
}));
vi.mock('../data/direct.js', () => {
  class DirectError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
      super(message);
    }
  }
  return { DirectError, getDirectConversation: mocks.getDirectConversation };
});
vi.mock('../data/direct-blocks.js', () => ({ isDirectBlocked: mocks.isDirectBlocked }));
vi.mock('../infra/revocation.js', () => ({ isTokenRevoked: async () => false }));
vi.mock('@socket.io/redis-adapter', () => ({ createAdapter: () => undefined }));
vi.mock('../infra/redis.js', () => ({ getRedisPubClient: () => ({}), getRedisSubClient: () => ({}) }));

import { DirectError } from '../data/direct.js';
import { createSocketServer } from './server.js';

const ANA = 'aaaaaaaa-0000-4000-8000-000000000001';
const BETO = 'aaaaaaaa-0000-4000-8000-000000000002';
const CARLA = 'aaaaaaaa-0000-4000-8000-000000000003';
const CHANNEL = '11111111-2222-4333-8444-555555555555';
const OTHER_CHANNEL = '11111111-2222-4333-8444-666666666666';
const CONVERSATION = '99999999-0000-4000-8000-000000000001';

const token = (sub: string) => jwt.sign({ sub, rol: 'user', type: 'access' }, 'test-secret');

let httpServer: ReturnType<typeof createServer>;
let io: SocketIOServer;
let port: number;
const clients: ClientSocket[] = [];

const connect = async (userId: string, opts: { channelId?: string; namespace?: string } = {}) => {
  const client = ioClient(`http://localhost:${port}${opts.namespace ?? ''}`, {
    auth: { token: token(userId) },
    query: opts.channelId ? { channelId: opts.channelId } : {},
    reconnection: false,
    forceNew: true,
  });
  clients.push(client);
  await new Promise<void>((resolve, reject) => {
    client.once('connect', () => resolve());
    client.once('connect_error', reject);
  });
  return client;
};

/** Junta lo que recibe un cliente de un evento. */
const collect = (client: ClientSocket, event: string) => {
  const received: unknown[] = [];
  client.on(event, (payload) => received.push(payload));
  return received;
};

/** Espera a que llegue al menos un evento (o 1 s). */
const arrived = async (received: unknown[]) => {
  for (let waited = 0; received.length === 0 && waited < 1000; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** Para los casos en que NO tiene que llegar nada: margen fijo y holgado. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

beforeEach(async () => {
  vi.useRealTimers();
  mocks.checkChannelMembership.mockReset();
  mocks.checkChannelMembership.mockResolvedValue({
    allowed: true,
    permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
    blockedWords: [],
  });
  mocks.getDirectConversation.mockReset();
  mocks.getDirectConversation.mockImplementation(async (_id: string, userId: string) => {
    if (![ANA, BETO].includes(userId)) throw new DirectError(403, 'forbidden', 'no');
    return { conversationId: CONVERSATION, participantIds: [ANA, BETO], createdAt: '' };
  });
  mocks.isDirectBlocked.mockReset();
  mocks.isDirectBlocked.mockResolvedValue(false);

  httpServer = createServer();
  io = createSocketServer(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  port = (httpServer.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await new Promise<void>((resolve) => io.close(() => resolve()));
});

describe('typing en canal', () => {
  it('avisa a los demás del canal, no al emisor ni a otros canales', async () => {
    const ana = await connect(ANA, { channelId: CHANNEL });
    const beto = await connect(BETO, { channelId: CHANNEL });
    const carla = await connect(CARLA, { channelId: OTHER_CHANNEL });
    const toAna = collect(ana, 'typing');
    const toBeto = collect(beto, 'typing');
    const toCarla = collect(carla, 'typing');

    ana.emit('typing.start');
    await arrived(toBeto);
    await settle();

    expect(toBeto).toEqual([{ channelId: CHANNEL, userId: ANA }]);
    expect(toAna).toEqual([]);
    expect(toCarla).toEqual([]);
  });

  it('sin SEND_MESSAGES (aislado o sin permiso) no avisa', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true,
      permissions: ['VIEW_CHANNEL'],
      blockedWords: [],
    });
    const ana = await connect(ANA, { channelId: CHANNEL });
    const beto = await connect(BETO, { channelId: CHANNEL });
    const toBeto = collect(beto, 'typing');

    ana.emit('typing.start');
    await settle();

    expect(toBeto).toEqual([]);
  });

  it('si falla el chequeo de permisos, falla cerrado', async () => {
    mocks.checkChannelMembership.mockRejectedValue(new Error('servers caído'));
    const ana = await connect(ANA, { channelId: CHANNEL });
    const beto = await connect(BETO, { channelId: CHANNEL });
    const toBeto = collect(beto, 'typing');

    ana.emit('typing.start');
    await settle();

    expect(toBeto).toEqual([]);
  });

  it('descarta avisos más seguidos que el mínimo y cachea el permiso', async () => {
    const ana = await connect(ANA, { channelId: CHANNEL });
    const beto = await connect(BETO, { channelId: CHANNEL });
    const toBeto = collect(beto, 'typing');

    ana.emit('typing.start');
    ana.emit('typing.start');
    ana.emit('typing.start');
    await arrived(toBeto);
    await settle();

    expect(toBeto).toHaveLength(1);
    expect(mocks.checkChannelMembership).toHaveBeenCalledTimes(1);
  });
});

describe('typing en MD', () => {
  it('avisa solo al otro participante', async () => {
    const ana = await connect(ANA, { namespace: '/direct' });
    const beto = await connect(BETO, { namespace: '/direct' });
    const carla = await connect(CARLA, { namespace: '/direct' });
    const toAna = collect(ana, 'dm.typing');
    const toBeto = collect(beto, 'dm.typing');
    const toCarla = collect(carla, 'dm.typing');

    ana.emit('dm.typing.start', { conversationId: CONVERSATION });
    await arrived(toBeto);
    await settle();

    expect(toBeto).toEqual([{ conversationId: CONVERSATION, userId: ANA }]);
    expect(toAna).toEqual([]);
    expect(toCarla).toEqual([]);
  });

  it('un tercero que no participa no puede avisar', async () => {
    const carla = await connect(CARLA, { namespace: '/direct' });
    const beto = await connect(BETO, { namespace: '/direct' });
    const toBeto = collect(beto, 'dm.typing');

    carla.emit('dm.typing.start', { conversationId: CONVERSATION });
    await settle();

    expect(toBeto).toEqual([]);
  });

  it.each([
    ['el destinatario bloqueó al emisor', BETO, ANA],
    ['el emisor bloqueó al destinatario', ANA, BETO],
  ])('con bloqueo (%s) no avisa', async (_case, blocker, blocked) => {
    mocks.isDirectBlocked.mockImplementation(
      async (a: string, b: string) => a === blocker && b === blocked,
    );
    const ana = await connect(ANA, { namespace: '/direct' });
    const beto = await connect(BETO, { namespace: '/direct' });
    const toBeto = collect(beto, 'dm.typing');

    ana.emit('dm.typing.start', { conversationId: CONVERSATION });
    await settle();

    expect(toBeto).toEqual([]);
  });

  it('ignora payloads inválidos', async () => {
    const ana = await connect(ANA, { namespace: '/direct' });
    const beto = await connect(BETO, { namespace: '/direct' });
    const toBeto = collect(beto, 'dm.typing');

    ana.emit('dm.typing.start', { conversationId: 'no-es-uuid' });
    ana.emit('dm.typing.start', null);
    ana.emit('dm.typing.start');
    await settle();

    expect(toBeto).toEqual([]);
    expect(mocks.getDirectConversation).not.toHaveBeenCalled();
  });
});
