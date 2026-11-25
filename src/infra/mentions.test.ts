import { beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => {
  const config = { serversServiceUrl: undefined as string | undefined };
  return { config };
});

vi.mock('../config/index.js', () => ({ config }));

import { resolveMentions } from './mentions.js';

const SERVER_ID = '99999999-8888-4777-8666-555555555555';
const USER_A = '11111111-2222-3333-4444-555555555555';
const USER_B = '66666666-7777-8888-9999-000000000000';
const ROLE_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const ROLE_B = 'bbbbbbbb-2222-4222-8222-222222222222';

const empty = { userIds: [], roleIds: [], everyone: false };

const usersOnly = (userIds: string[]) => ({ userIds, roleIds: [], everyone: false });

describe('resolveMentions', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const ok = (body: unknown) => ({ status: 200, json: async () => body }) as Response;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    config.serversServiceUrl = 'http://servers:8080';
  });

  it('devuelve los usuarios y roles que valida servers', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: [USER_A, USER_B], roleIds: [ROLE_A] }));
    await expect(
      resolveMentions(SERVER_ID, USER_A, {
        userIds: [USER_B],
        roleIds: [ROLE_A],
      }),
    ).resolves.toEqual({ userIds: [USER_A, USER_B], roleIds: [ROLE_A], everyone: false });
  });

  it('filtra ids que no son UUID válidos en la respuesta', async () => {
    fetchMock.mockResolvedValueOnce(
      ok({ userIds: [USER_A, 'no-uuid', 42, null], roleIds: [ROLE_A, 'nope'] }),
    );
    await expect(
      resolveMentions(SERVER_ID, USER_A, {
        userIds: [USER_A],
        roleIds: [ROLE_A],
      }),
    ).resolves.toEqual({ userIds: [USER_A], roleIds: [ROLE_A], everyone: false });
  });

  it('descarta roles que no se pidieron', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: [USER_A], roleIds: [ROLE_A, ROLE_B] }));
    await expect(
      resolveMentions(SERVER_ID, USER_A, {
        userIds: [USER_A],
        roleIds: [ROLE_B],
      }),
    ).resolves.toEqual({ userIds: [USER_A], roleIds: [ROLE_B], everyone: false });
  });

  it('no llama a la red si no hay candidatos', async () => {
    await expect(resolveMentions(SERVER_ID, USER_A, empty)).resolves.toEqual(empty);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fail-soft: sin SERVERS_SERVICE_URL no llama a la red', async () => {
    config.serversServiceUrl = undefined;
    await expect(
      resolveMentions(SERVER_ID, USER_A, { userIds: [USER_A], roleIds: [] }),
    ).resolves.toEqual(empty);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['500', { status: 500, json: async () => ({}) } as Response],
    ['404', { status: 404, json: async () => ({}) } as Response],
    ['403', { status: 403, json: async () => ({}) } as Response],
  ])('fail-soft: status %s devuelve listas vacías', async (_name, response) => {
    fetchMock.mockResolvedValueOnce(response);
    await expect(
      resolveMentions(SERVER_ID, USER_A, { userIds: [USER_A], roleIds: [] }),
    ).resolves.toEqual(empty);
  });

  it('fail-soft: body inválido devuelve listas vacías', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: 'nope' }));
    await expect(
      resolveMentions(SERVER_ID, USER_A, { userIds: [USER_A], roleIds: [] }),
    ).resolves.toEqual(empty);

    fetchMock.mockResolvedValueOnce(ok({}));
    await expect(
      resolveMentions(SERVER_ID, USER_A, { userIds: [USER_A], roleIds: [] }),
    ).resolves.toEqual(empty);
  });

  it('fail-soft: error de red devuelve listas vacías', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(
      resolveMentions(SERVER_ID, USER_A, { userIds: [USER_A], roleIds: [] }),
    ).resolves.toEqual(empty);
  });

  it('encodea serverId, userIds y roleIds, y manda el autor en x-user-id', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: [], roleIds: [] }));
    await resolveMentions('server/1', USER_A, {
      userIds: [USER_A, USER_B],
      roleIds: [ROLE_A],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `http://servers:8080/internal/servers/server%2F1/mentions?userIds=${USER_A}%2C${USER_B}&roleIds=${ROLE_A}`,
      expect.objectContaining({ headers: { 'x-user-id': USER_A } }),
    );
  });

  it('manda x-internal-token si INTERNAL_SERVICE_TOKEN está definido', async () => {
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'secreto');
    fetchMock.mockResolvedValueOnce(ok({ userIds: [], roleIds: [] }));
    await resolveMentions(SERVER_ID, USER_A, { userIds: [USER_A], roleIds: [] });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: { 'x-user-id': USER_A, 'x-internal-token': 'secreto' } }),
    );
    vi.unstubAllEnvs();
  });

  it('omite userIds cuando solo hay roles', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: [USER_A], roleIds: [ROLE_A] }));
    await resolveMentions(SERVER_ID, USER_A, {
      userIds: [],
      roleIds: [ROLE_A],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `http://servers:8080/internal/servers/${SERVER_ID}/mentions?roleIds=${ROLE_A}`,
      expect.anything(),
    );
  });

  it('manda everyone=true y acepta la confirmación de servers (CA3)', async () => {
    fetchMock.mockResolvedValueOnce(
      ok({ userIds: [USER_A, USER_B], roleIds: [], everyone: true }),
    );
    await expect(
      resolveMentions(SERVER_ID, USER_A, {
        userIds: [],
        roleIds: [],
        everyone: true,
      }),
    ).resolves.toEqual({ userIds: [USER_A, USER_B], roleIds: [], everyone: true });
    expect(fetchMock).toHaveBeenCalledWith(
      `http://servers:8080/internal/servers/${SERVER_ID}/mentions?everyone=true`,
      expect.objectContaining({ headers: { 'x-user-id': USER_A } }),
    );
  });

  it('no acepta everyone si servers no lo confirma o no se pidió', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: [USER_A], roleIds: [], everyone: true }));
    await expect(
      resolveMentions(SERVER_ID, USER_A, { userIds: [USER_A], roleIds: [] }),
    ).resolves.toEqual({ userIds: [USER_A], roleIds: [], everyone: false });

    fetchMock.mockResolvedValueOnce(ok({ userIds: [], roleIds: [], everyone: false }));
    await expect(
      resolveMentions(SERVER_ID, USER_A, { userIds: [], roleIds: [], everyone: true }),
    ).resolves.toEqual({ userIds: [], roleIds: [], everyone: false });
  });

  it('no manda x-user-id si no hay autor', async () => {
    fetchMock.mockResolvedValueOnce(ok(usersOnly([USER_A])));
    await resolveMentions(SERVER_ID, undefined, {
      userIds: [USER_A],
      roleIds: [],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.not.objectContaining({ headers: expect.anything() }),
    );
  });
});
