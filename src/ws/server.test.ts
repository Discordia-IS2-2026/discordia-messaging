import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import type { Socket as ClientSocket } from 'socket.io-client';
import type { Server as SocketIOServer, Socket as ServerSocket } from 'socket.io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Redis real no hace falta acá: con una sola instancia de test, .to()/.in()
// se resuelven igual con el adapter en memoria que socket.io usa por
// default. socket.io hace `opts.adapter || Adapter` internamente, así que
// mockear createAdapter para que devuelva undefined alcanza para que caiga
// al default — sin tocar src/ws/server.ts ni requerir Redis corriendo.
const TEST_JWT_SECRET = 'test-secret';

const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  requireMembership: vi.fn(),
  config: {
    skipMembershipCheck: true,
    serversServiceUrl: undefined as string | undefined,
    jwtSecret: 'test-secret',
  },
}));

vi.mock('../config/index.js', () => ({ config: mocks.config }));
vi.mock('../data/channels.js', () => ({ isChannelDeleted: mocks.isChannelDeleted }));
vi.mock('../infra/membership.js', () => ({ requireMembership: mocks.requireMembership }));
vi.mock('@socket.io/redis-adapter', () => ({ createAdapter: () => undefined }));
vi.mock('../infra/redis.js', () => ({
  getRedisPubClient: () => ({}),
  getRedisSubClient: () => ({}),
}));

import { createSocketServer } from './server.js';
import { userRoom } from './rooms.js';

const USER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CHANNEL_ID = '11111111-2222-3333-4444-555555555555';

const signAccessToken = (sub: string): string =>
  jwt.sign({ sub, rol: 'user', type: 'access' }, TEST_JWT_SECRET);

const signRefreshToken = (sub: string): string =>
  jwt.sign({ sub, rol: 'user', type: 'refresh' }, TEST_JWT_SECRET);

let httpServer: ReturnType<typeof createServer>;
let io: SocketIOServer;
let port: number;
const clients: ClientSocket[] = [];

const connectClient = (opts: { auth?: object; query?: object }): ClientSocket => {
  const client = ioClient(`http://localhost:${port}`, {
    auth: opts.auth ?? {},
    query: opts.query ?? {},
    reconnection: false,
    timeout: 2000,
    forceNew: true,
  });
  clients.push(client);
  return client;
};

const waitConnect = (client: ClientSocket): Promise<void> =>
  new Promise((resolve, reject) => {
    client.once('connect', () => resolve());
    client.once('connect_error', (err: Error) => reject(err));
  });

beforeEach(async () => {
  mocks.config.skipMembershipCheck = true;
  mocks.config.serversServiceUrl = undefined;
  mocks.isChannelDeleted.mockReset();
  mocks.isChannelDeleted.mockResolvedValue(false);
  mocks.requireMembership.mockReset();
  mocks.requireMembership.mockResolvedValue(true);

  httpServer = createServer();
  io = createSocketServer(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  port = (httpServer.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.close();
  }
  await new Promise<void>((resolve) => io.close(() => resolve()));
});

describe('createSocketServer', () => {
  it('acepta la conexión y une el socket a las rooms de canal y de usuario', async () => {
    let serverSocket: ServerSocket | undefined;
    io.once('connection', (socket) => {
      serverSocket = socket;
    });

    const client = connectClient({
      auth: { token: signAccessToken(USER_ID) },
      query: { channelId: CHANNEL_ID },
    });
    await waitConnect(client);

    expect(serverSocket).toBeDefined();
    expect(serverSocket?.rooms.has(CHANNEL_ID)).toBe(true);
    expect(serverSocket?.rooms.has(userRoom(USER_ID))).toBe(true);
  });

  it('rechaza la conexión si falta el token', async () => {
    const client = connectClient({ query: { channelId: CHANNEL_ID } });
    await expect(waitConnect(client)).rejects.toThrow(
      'missing or invalid access token in handshake auth',
    );
  });

  it('rechaza la conexión si el token está firmado con un secreto distinto (falsificado)', async () => {
    const forgedToken = jwt.sign({ sub: USER_ID, rol: 'user', type: 'access' }, 'otro-secreto');
    const client = connectClient({
      auth: { token: forgedToken },
      query: { channelId: CHANNEL_ID },
    });
    await expect(waitConnect(client)).rejects.toThrow(
      'missing or invalid access token in handshake auth',
    );
  });

  it('rechaza la conexión si el token es de tipo refresh, no access', async () => {
    const client = connectClient({
      auth: { token: signRefreshToken(USER_ID) },
      query: { channelId: CHANNEL_ID },
    });
    await expect(waitConnect(client)).rejects.toThrow(
      'missing or invalid access token in handshake auth',
    );
  });

  it('rechaza la conexión si falta channelId', async () => {
    const client = connectClient({ auth: { token: signAccessToken(USER_ID) } });
    await expect(waitConnect(client)).rejects.toThrow('missing channelId in handshake query');
  });

  it('rechaza la conexión si channelId no es un uuid', async () => {
    const client = connectClient({
      auth: { token: signAccessToken(USER_ID) },
      query: { channelId: 'not-a-uuid' },
    });
    await expect(waitConnect(client)).rejects.toThrow('invalid channelId format');
  });

  it('rechaza la conexión si el canal está borrado', async () => {
    mocks.isChannelDeleted.mockResolvedValue(true);

    const client = connectClient({
      auth: { token: signAccessToken(USER_ID) },
      query: { channelId: CHANNEL_ID },
    });
    await expect(waitConnect(client)).rejects.toThrow('channel has been deleted');
  });

  it('rechaza la conexión si requireMembership devuelve false', async () => {
    mocks.config.skipMembershipCheck = false;
    mocks.requireMembership.mockResolvedValue(false);

    const client = connectClient({
      auth: { token: signAccessToken(USER_ID) },
      query: { channelId: CHANNEL_ID },
    });
    await expect(waitConnect(client)).rejects.toThrow(
      `user ${USER_ID} does not have access to channel ${CHANNEL_ID}`,
    );
  });
});
