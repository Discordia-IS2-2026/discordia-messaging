import { beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => {
  const config = {
    skipMembershipCheck: false as boolean,
    serversServiceUrl: undefined as string | undefined,
  };
  return { config };
});

vi.mock('../config/index.js', () => ({ config }));

import {
  checkChannelMembership,
  requireMembership,
  MembershipCheckError,
  timedOutUntilBlockingSend,
} from './membership.js';

const SERVER_ID = '99999999-8888-4777-8666-555555555555';

describe('requireMembership', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('saltea la verificación con SKIP_MEMBERSHIP_CHECK=true sin llamar a la red', async () => {
    config.skipMembershipCheck = true;
    await expect(requireMembership('user-a', 'ch-1')).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    config.skipMembershipCheck = false;
  });

  it('falla cerrado si falta SERVERS_SERVICE_URL', async () => {
    config.serversServiceUrl = undefined;
    await expect(requireMembership('user-a', 'ch-1')).rejects.toBeInstanceOf(MembershipCheckError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('devuelve true con 200 {allowed:true}', async () => {
    config.serversServiceUrl = 'http://servers:8080';
    fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ allowed: true, permissions: [] }) } as Response);
    await expect(requireMembership('user-a', 'ch-1')).resolves.toBe(true);
  });

  it('authenticates membership lookups when the service token is configured', async () => {
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-shared-secret');
    try {
      config.serversServiceUrl = 'http://servers:8080';
      fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ allowed: true, permissions: [] }) } as Response);
      expect(await requireMembership('user-a', 'ch-1')).toBe(true);
      expect(fetchMock.mock.calls[0]![1]).toMatchObject({
        headers: { 'x-internal-token': 'test-shared-secret' }, redirect: 'error',
      });
    } finally { vi.unstubAllEnvs(); }
  });

  it('devuelve false con 200 {allowed:false}', async () => {
    config.serversServiceUrl = 'http://servers:8080';
    fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ allowed: false, permissions: [] }) } as Response);
    await expect(requireMembership('user-a', 'ch-1')).resolves.toBe(false);
  });

  it('devuelve false con 403', async () => {
    config.serversServiceUrl = 'http://servers:8080';
    fetchMock.mockResolvedValueOnce({ status: 403, json: async () => ({}) } as Response);
    await expect(requireMembership('user-a', 'ch-1')).resolves.toBe(false);
  });

  it('falla cerrado con una respuesta inesperada (500)', async () => {
    config.serversServiceUrl = 'http://servers:8080';
    fetchMock.mockResolvedValueOnce({ status: 500, json: async () => ({}) } as Response);
    await expect(requireMembership('user-a', 'ch-1')).rejects.toBeInstanceOf(MembershipCheckError);
  });

  it('falla cerrado ante un error de red', async () => {
    config.serversServiceUrl = 'http://servers:8080';
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(requireMembership('user-a', 'ch-1')).rejects.toBeInstanceOf(MembershipCheckError);
  });

  it('encodea userId y channelId en la URL de check-membership', async () => {
    config.serversServiceUrl = 'http://servers:8080';
    fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ allowed: true, permissions: [] }) } as Response);
    await requireMembership('user a/b', 'ch 1?x');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://servers:8080/internal/channels/ch%201%3Fx/membership?userId=user%20a%2Fb',
      expect.anything(),
    );
  });
});

describe('checkChannelMembership', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const ok = (body: unknown) => ({ status: 200, json: async () => body }) as Response;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    config.skipMembershipCheck = false;
    config.serversServiceUrl = 'http://servers:8080';
  });

  it('devuelve el serverId cuando servers lo manda como UUID', async () => {
    fetchMock.mockResolvedValueOnce(ok({ allowed: true, permissions: [], serverId: SERVER_ID }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: [], blockedWords: [],
      serverId: SERVER_ID,
    });
  });

  it('conserva y normaliza permisos efectivos sin inferir autoridad de allowed', async () => {
    fetchMock.mockResolvedValueOnce(ok({
      allowed: false,
      permissions: ['SEND_MESSAGES', 'SEND_MESSAGES'],
    }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: false, permissions: ['SEND_MESSAGES'], blockedWords: [],
    });
  });

  it.each([undefined, null, 'SEND_MESSAGES', ['VIEW_CHANNEL', 'SEND_MESSAGES', 42]])(
    'no concede permisos con un array ausente o malformado: %j', async (permissions) => {
      fetchMock.mockResolvedValueOnce(ok({ allowed: true, permissions }));
      await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
        allowed: true, permissions: [], blockedWords: [],
      });
    },
  );

  it.each([null, [], {}, { allowed: 'true', permissions: ['SEND_MESSAGES'] }])(
    'rechaza una respuesta de membresía inválida: %j', async (body) => {
      fetchMock.mockResolvedValueOnce(ok(body));
      await expect(checkChannelMembership('user-a', 'ch-1')).rejects.toBeInstanceOf(MembershipCheckError);
    },
  );

  it('usa el timeout existente y falla cerrado al vencer', async () => {
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);
    try {
      fetchMock.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
      await expect(checkChannelMembership('user-a', 'ch-1')).rejects.toBeInstanceOf(MembershipCheckError);
      expect(timeout).toHaveBeenCalledWith(5000);
      expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal }));
    } finally {
      timeout.mockRestore();
    }
  });

  it('acepta un serverId en mayúsculas (cualquier UUID con guiones)', async () => {
    fetchMock.mockResolvedValueOnce(ok({ allowed: true, permissions: [], serverId: SERVER_ID.toUpperCase() }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: [], blockedWords: [],
      serverId: SERVER_ID.toUpperCase(),
    });
  });

  it('también lo devuelve cuando no está permitido', async () => {
    fetchMock.mockResolvedValueOnce(ok({ allowed: false, permissions: [], serverId: SERVER_ID }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: false, permissions: [], blockedWords: [],
      serverId: SERVER_ID,
    });
  });

  it('sin serverId (servers sin actualizar) funciona igual que antes, sin el campo', async () => {
    fetchMock.mockResolvedValueOnce(ok({ allowed: true, permissions: [] }));
    const result = await checkChannelMembership('user-a', 'ch-1');
    expect(result).toStrictEqual({ allowed: true, permissions: [], blockedWords: [] });
    expect('serverId' in result).toBe(false);
  });

  it.each([
    ['no es un UUID', 'server-1'],
    ['es un número', 42],
    ['es null', null],
    ['es un string vacío', ''],
    ['tiene espacios alrededor', ` ${SERVER_ID} `],
  ])('ignora un serverId inválido: %s', async (_name, serverId) => {
    fetchMock.mockResolvedValueOnce(ok({ allowed: true, permissions: [], serverId }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: [], blockedWords: [],
    });
  });

  it('con 403 devuelve allowed=false sin serverId', async () => {
    fetchMock.mockResolvedValueOnce({ status: 403, json: async () => ({ serverId: SERVER_ID }) } as Response);
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: false, permissions: [], blockedWords: [],
    });
  });

  it('con SKIP_MEMBERSHIP_CHECK=true deja pasar sin serverId y sin llamar a la red', async () => {
    config.skipMembershipCheck = true;
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES', 'PIN_MESSAGES', 'MANAGE_MESSAGES'], blockedWords: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
    config.skipMembershipCheck = false;
  });

  it('mantiene el fail-closed: sin URL, 500 o error de red → MembershipCheckError', async () => {
    config.serversServiceUrl = undefined;
    await expect(checkChannelMembership('user-a', 'ch-1')).rejects.toBeInstanceOf(
      MembershipCheckError,
    );

    config.serversServiceUrl = 'http://servers:8080';
    fetchMock.mockResolvedValueOnce({ status: 500, json: async () => ({}) } as Response);
    await expect(checkChannelMembership('user-a', 'ch-1')).rejects.toBeInstanceOf(
      MembershipCheckError,
    );

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(checkChannelMembership('user-a', 'ch-1')).rejects.toBeInstanceOf(
      MembershipCheckError,
    );
  });

  it('devuelve las palabras prohibidas del servidor que manda servers', async () => {
    fetchMock.mockResolvedValueOnce(ok({
      allowed: true, permissions: ['VIEW_CHANNEL'], serverId: SERVER_ID,
      blockedWords: ['troll', 'camión'],
    }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: ['VIEW_CHANNEL'], serverId: SERVER_ID,
      blockedWords: ['troll', 'camión'],
    });
  });

  it.each([undefined, null, 'troll', { troll: true }])(
    'una lista ausente o malformada no filtra nada: %j', async (blockedWords) => {
      fetchMock.mockResolvedValueOnce(ok({ allowed: true, permissions: [], blockedWords }));
      await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
        allowed: true, permissions: [], blockedWords: [],
      });
    },
  );

  it('devuelve los nombres del servidor y del canal (para reenviar mostrando el origen)', async () => {
    fetchMock.mockResolvedValueOnce(ok({
      allowed: true, permissions: ['VIEW_CHANNEL'], serverId: SERVER_ID,
      serverName: ' Discordia ', channelName: 'general',
    }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: ['VIEW_CHANNEL'], serverId: SERVER_ID, blockedWords: [],
      serverName: 'Discordia', channelName: 'general',
    });
  });

  it('devuelve el canal padre de un hilo; ignora uno que no es UUID', async () => {
    const PARENT = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
    fetchMock.mockResolvedValueOnce(ok({
      allowed: true, permissions: ['VIEW_CHANNEL'], serverId: SERVER_ID, channelType: 'THREAD',
      parentChannelId: PARENT,
    }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: ['VIEW_CHANNEL'], serverId: SERVER_ID, blockedWords: [],
      parentChannelId: PARENT,
    });
    fetchMock.mockResolvedValueOnce(ok({ allowed: true, permissions: [], parentChannelId: PARENT }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: [], blockedWords: [], parentChannelId: PARENT,
    });
    fetchMock.mockResolvedValueOnce(ok({
      allowed: true, permissions: [], serverId: SERVER_ID, parentChannelId: 'general',
    }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: [], serverId: SERVER_ID, blockedWords: [],
    });
  });

  it('ignora nombres vacíos o que no son strings, y los de un canal no permitido', async () => {
    fetchMock.mockResolvedValueOnce(ok({
      allowed: true, permissions: [], serverId: SERVER_ID, serverName: '  ', channelName: 3,
    }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: [], serverId: SERVER_ID, blockedWords: [],
    });
    fetchMock.mockResolvedValueOnce(ok({
      allowed: false, permissions: [], serverId: SERVER_ID, serverName: 'Discordia', channelName: 'general',
    }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: false, permissions: [], serverId: SERVER_ID, blockedWords: [],
    });
  });

  it('descarta entradas que no son strings o están vacías', async () => {
    fetchMock.mockResolvedValueOnce(ok({ allowed: true, permissions: [], blockedWords: ['troll', '', 3, null] }));
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toStrictEqual({
      allowed: true, permissions: [], blockedWords: ['troll'],
    });
  });

  it('requireMembership sigue devolviendo solo el boolean aunque venga serverId', async () => {
    fetchMock.mockResolvedValueOnce(ok({ allowed: true, permissions: [], serverId: SERVER_ID }));
    await expect(requireMembership('user-a', 'ch-1')).resolves.toBe(true);
    fetchMock.mockResolvedValueOnce(ok({ allowed: false, permissions: [], serverId: SERVER_ID }));
    await expect(requireMembership('user-a', 'ch-1')).resolves.toBe(false);
  });
});

describe('aislamiento temporal (timedOutUntil)', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const UNTIL = '2026-11-14T12:10:00.000Z';

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    config.skipMembershipCheck = false;
    config.serversServiceUrl = 'http://servers:8080';
  });

  const reply = (body: unknown) =>
    fetchMock.mockResolvedValueOnce({ status: 200, json: async () => body } as Response);

  it('lo devuelve cuando servers lo informa, con o sin serverId', async () => {
    reply({ allowed: true, serverId: SERVER_ID, permissions: ['VIEW_CHANNEL'], timedOutUntil: UNTIL });
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toEqual({
      allowed: true,
      permissions: ['VIEW_CHANNEL'],
      blockedWords: [],
      serverId: SERVER_ID,
      timedOutUntil: UNTIL,
    });
    reply({ allowed: true, permissions: ['VIEW_CHANNEL'], timedOutUntil: UNTIL });
    await expect(checkChannelMembership('user-a', 'ch-1')).resolves.toEqual({
      allowed: true,
      permissions: ['VIEW_CHANNEL'],
      blockedWords: [],
      timedOutUntil: UNTIL,
    });
  });

  it.each([undefined, null, 42, '', 'mañana'])('descarta un valor ausente o inválido: %j', async (value) => {
    reply({ allowed: true, permissions: ['VIEW_CHANNEL'], timedOutUntil: value });
    const result = await checkChannelMembership('user-a', 'ch-1');
    expect('timedOutUntil' in result).toBe(false);
  });

  it('timedOutUntilBlockingSend solo lo devuelve si falta SEND_MESSAGES en un canal accesible', () => {
    expect(
      timedOutUntilBlockingSend({ allowed: true, permissions: ['VIEW_CHANNEL'], blockedWords: [], timedOutUntil: UNTIL }),
    ).toBe(UNTIL);
    expect(
      timedOutUntilBlockingSend({
        allowed: true,
        permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
        blockedWords: [],
        timedOutUntil: UNTIL,
      }),
    ).toBeUndefined();
    expect(
      timedOutUntilBlockingSend({ allowed: false, permissions: [], blockedWords: [], timedOutUntil: UNTIL }),
    ).toBeUndefined();
    expect(timedOutUntilBlockingSend({ allowed: true, permissions: ['VIEW_CHANNEL'], blockedWords: [] })).toBeUndefined();
  });
});
