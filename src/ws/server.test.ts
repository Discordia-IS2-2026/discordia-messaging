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
  redisGet: vi.fn(),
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
// "Está escribiendo…" tiene sus propios tests (typing.test.ts).
vi.mock('./typing.js', () => ({ registerChannelTyping: () => {}, registerDirectTyping: () => {} }));
vi.mock('../infra/redis.js', () => ({
  getRedisPubClient: () => ({ get: mocks.redisGet }),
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

const connectClient = (opts: { auth?: object; query?: object; namespace?: string }): ClientSocket => {
  const client = ioClient(`http://localhost:${port}${opts.namespace ?? ''}`, {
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
  mocks.redisGet.mockReset();
  mocks.redisGet.mockResolvedValue(null);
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
  it('authenticates a private inbox without channel membership and joins only its own user room', async () => {
    mocks.config.skipMembershipCheck = false;
    mocks.requireMembership.mockResolvedValue(false);
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    let socket: ServerSocket | undefined;
    io.of('/direct').once('connection', (connected) => { socket = connected; });
    await waitConnect(connectClient({ namespace: '/direct', auth: { token: signAccessToken(USER_ID), userId: other }, query: { userId: other, conversationId: CHANNEL_ID } }));
    expect(socket?.rooms.has(userRoom(USER_ID))).toBe(true);
    expect(socket?.rooms.has(userRoom(other))).toBe(false);
    expect(socket?.rooms.has(CHANNEL_ID)).toBe(false);
    expect(mocks.requireMembership).not.toHaveBeenCalled();
    expect(mocks.isChannelDeleted).not.toHaveBeenCalled();
  });
  it.each([
    undefined, 'invalid', signRefreshToken(USER_ID),
    jwt.sign({ sub: 'not-a-user-id', type: 'access' }, TEST_JWT_SECRET),
    jwt.sign({ sub: USER_ID, type: 'access' }, 'forged-secret'),
    jwt.sign({ sub: USER_ID, type: 'access' }, TEST_JWT_SECRET, { expiresIn: -1 }),
  ])('rejects an invalid private inbox identity (%s)', async (token) => {
    await expect(waitConnect(connectClient({ namespace: '/direct', auth: { token } }))).rejects.toThrow();
  });
  it('rejects a revoked access token on the direct namespace too', async () => {
    mocks.redisGet.mockResolvedValue(String(Math.floor(Date.now() / 1000) + 30));
    await expect(waitConnect(connectClient({ namespace: '/direct', auth: { token: signAccessToken(USER_ID) } }))).rejects.toThrow('access token has been revoked');
  });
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

  describe('revocación por reset de contraseña (password_revoked:{user_id} en Redis)', () => {
    const signAccessTokenAt = (sub: string, iat: number): string =>
      jwt.sign({ sub, rol: 'user', type: 'access', iat }, TEST_JWT_SECRET);

    it('rechaza un token emitido antes de la marca de revocación', async () => {
      const iat = Math.floor(Date.now() / 1000) - 60;
      mocks.redisGet.mockResolvedValue(String(iat + 30));

      const client = connectClient({
        auth: { token: signAccessTokenAt(USER_ID, iat) },
        query: { channelId: CHANNEL_ID },
      });

      await expect(waitConnect(client)).rejects.toThrow('access token has been revoked');
      expect(mocks.redisGet).toHaveBeenCalledWith(`password_revoked:${USER_ID}`);
    });

    it('acepta un token emitido después de la marca (login nuevo tras el reset)', async () => {
      const iat = Math.floor(Date.now() / 1000);
      mocks.redisGet.mockResolvedValue(String(iat - 30));

      const client = connectClient({
        auth: { token: signAccessTokenAt(USER_ID, iat) },
        query: { channelId: CHANNEL_ID },
      });

      await expect(waitConnect(client)).resolves.toBeUndefined();
    });

    it('deja conectar (fail-open) si Redis falla al chequear la revocación', async () => {
      mocks.redisGet.mockRejectedValue(new Error('redis caído'));

      const client = connectClient({
        auth: { token: signAccessToken(USER_ID) },
        query: { channelId: CHANNEL_ID },
      });

      await expect(waitConnect(client)).resolves.toBeUndefined();
    });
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
