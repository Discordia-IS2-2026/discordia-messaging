import { beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => {
  const config = {
    skipMembershipCheck: false as boolean,
    serversServiceUrl: undefined as string | undefined,
  };
  return { config };
});

vi.mock('../config/index.js', () => ({ config }));

import { requireMembership, MembershipCheckError } from './membership.js';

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
    fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ allowed: true }) } as Response);
    await expect(requireMembership('user-a', 'ch-1')).resolves.toBe(true);
  });

  it('devuelve false con 200 {allowed:false}', async () => {
    config.serversServiceUrl = 'http://servers:8080';
    fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ allowed: false }) } as Response);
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
    fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ allowed: true }) } as Response);
    await requireMembership('user a/b', 'ch 1?x');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://servers:8080/internal/channels/ch%201%3Fx/membership?userId=user%20a%2Fb',
      expect.anything(),
    );
  });
});