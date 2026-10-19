import { beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => {
  const config = { serversServiceUrl: undefined as string | undefined };
  return { config };
});

vi.mock('../config/index.js', () => ({ config }));

import { resolveMentionedMembers } from './mentions.js';

const SERVER_ID = '99999999-8888-4777-8666-555555555555';
const USER_A = '11111111-2222-3333-4444-555555555555';
const USER_B = '66666666-7777-8888-9999-000000000000';

describe('resolveMentionedMembers', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const ok = (body: unknown) => ({ status: 200, json: async () => body }) as Response;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    config.serversServiceUrl = 'http://servers:8080';
  });

  it('devuelve la intersección que responde servers', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: [USER_A, USER_B] }));
    await expect(resolveMentionedMembers(SERVER_ID, [USER_A, USER_B])).resolves.toEqual([
      USER_A,
      USER_B,
    ]);
  });

  it('filtra ids que no son UUID válidos en la respuesta', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: [USER_A, 'no-uuid', 42, null] }));
    await expect(resolveMentionedMembers(SERVER_ID, [USER_A])).resolves.toEqual([USER_A]);
  });

  it('no llama a la red si no hay ids', async () => {
    await expect(resolveMentionedMembers(SERVER_ID, [])).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fail-soft: sin SERVERS_SERVICE_URL devuelve [] sin llamar a la red', async () => {
    config.serversServiceUrl = undefined;
    await expect(resolveMentionedMembers(SERVER_ID, [USER_A])).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['500', { status: 500, json: async () => ({}) } as Response],
    ['404', { status: 404, json: async () => ({}) } as Response],
    ['403', { status: 403, json: async () => ({}) } as Response],
  ])('fail-soft: status %s devuelve []', async (_name, response) => {
    fetchMock.mockResolvedValueOnce(response);
    await expect(resolveMentionedMembers(SERVER_ID, [USER_A])).resolves.toEqual([]);
  });

  it('fail-soft: body inválido devuelve []', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: 'nope' }));
    await expect(resolveMentionedMembers(SERVER_ID, [USER_A])).resolves.toEqual([]);

    fetchMock.mockResolvedValueOnce(ok({}));
    await expect(resolveMentionedMembers(SERVER_ID, [USER_A])).resolves.toEqual([]);
  });

  it('fail-soft: error de red devuelve []', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(resolveMentionedMembers(SERVER_ID, [USER_A])).resolves.toEqual([]);
  });

  it('encodea serverId y la lista de userIds en la URL', async () => {
    fetchMock.mockResolvedValueOnce(ok({ userIds: [] }));
    await resolveMentionedMembers('server/1', [USER_A, USER_B]);
    expect(fetchMock).toHaveBeenCalledWith(
      `http://servers:8080/internal/servers/server%2F1/mentions?userIds=${USER_A}%2C${USER_B}`,
      expect.anything(),
    );
  });
});
