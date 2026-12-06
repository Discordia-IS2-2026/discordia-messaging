import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../config/index.js';
import { requirePremium } from './premium.js';
import { applyCustomEmojis, isReactionEmojiUsable } from './custom-emojis.js';

const ACTOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LOCAL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORIGIN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TOKEN = `<:party_blob:${ID}>`;
const emoji = { id: ID, serverId: ORIGIN, name: 'party_blob', animated: false };
const destination = { kind: 'channel', serverId: LOCAL } as const;
const active = () => ({ data: { active: true, validUntil: new Date(Date.now() + 60000).toISOString() } });
const original = { url: config.billingServiceUrl, timeout: config.billingTimeoutMs,
  servers: config.serversServiceUrl, skip: config.skipMembershipCheck };
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-internal-service-secret');
  config.billingServiceUrl = 'http://billing:4060';
  config.billingTimeoutMs = 2000;
  config.serversServiceUrl = 'http://servers:4020';
  config.skipMembershipCheck = false;
  request.mockReset();
});
afterEach(() => {
  config.billingServiceUrl = original.url;
  config.billingTimeoutMs = original.timeout;
  config.serversServiceUrl = original.servers;
  config.skipMembershipCheck = original.skip;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('private Billing benefits client', () => {
  it('uses the authenticated actor, internal token, bounded timeout and no redirects', async () => {
    request.mockResolvedValue(Response.json(active()));
    await requirePremium(ACTOR, request);
    expect(request).toHaveBeenCalledExactlyOnceWith('http://billing:4060/billing/me/premium/benefits', {
      headers: { accept: 'application/json', 'x-user-id': ACTOR, 'x-internal-token': 'test-internal-service-secret' },
      redirect: 'error', signal: expect.any(AbortSignal),
    });
  });
  it.each([
    { data: { active: false, validUntil: null } },
    { data: { active: true, validUntil: '2020-01-01T00:00:00.000Z' } },
  ])('rejects inactive or expired coverage: %j', async (body) => {
    request.mockResolvedValue(Response.json(body));
    await expect(requirePremium(ACTOR, request)).rejects.toMatchObject({ status: 403, code: 'premium_required' });
  });
  it.each([null, {}, { data: {} }, { data: { active: 'true', validUntil: null } },
    { data: { active: true, validUntil: null } }, { data: { active: true, validUntil: 'invalid' } },
    { data: { active: true, validUntil: '2030-02-31T00:00:00.000Z' } },
    { data: { active: false, validUntil: '2030-01-01T00:00:00Z' } },
  ])('fails closed on malformed benefits: %j', async (body) => {
    request.mockResolvedValue(Response.json(body));
    await expect(requirePremium(ACTOR, request)).rejects.toMatchObject({ status: 503 });
  });
  it.each([401, 403, 404, 429, 500, 503])('does not reinterpret HTTP %s as no Premium', async (status) => {
    request.mockResolvedValue(Response.json({}, { status }));
    await expect(requirePremium(ACTOR, request)).rejects.toMatchObject({ status: 503 });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, ''])('omits an unconfigured service token (%j) but still verifies Premium', async (token) => {
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', token);
    request.mockResolvedValueOnce(Response.json(active()));
    await requirePremium(ACTOR, request);
    expect(request.mock.calls[0]![1]?.headers).toEqual({ accept: 'application/json', 'x-user-id': ACTOR });
    request.mockResolvedValueOnce(Response.json({ data: { active: false, validUntil: null } }));
    await expect(requirePremium(ACTOR, request)).rejects.toMatchObject({ status: 403, code: 'premium_required' });
    request.mockRejectedValueOnce(new Error('Billing offline'));
    await expect(requirePremium(ACTOR, request)).rejects.toMatchObject({ status: 503 });
  });
  it('requires a Billing URL before issuing a request', async () => {
    config.billingServiceUrl = undefined;
    await expect(requirePremium(ACTOR, request)).rejects.toMatchObject({ status: 503 });
    expect(request).not.toHaveBeenCalled();
  });
  it('does not retry timeouts/network errors or failed body reads', async () => {
    for (const failure of [new Error('connection refused'), new DOMException('timeout', 'TimeoutError')]) {
      request.mockRejectedValueOnce(failure);
      await expect(requirePremium(ACTOR, request)).rejects.toMatchObject({ status: 503 });
    }
    const response = Response.json(active());
    vi.spyOn(response, 'json').mockRejectedValue(new DOMException('aborted', 'AbortError'));
    request.mockResolvedValueOnce(response);
    await expect(requirePremium(ACTOR, request)).rejects.toMatchObject({ status: 503 });
    expect(request).toHaveBeenCalledTimes(3);
  });
});

describe('conditional custom emoji authorization', () => {
  const setup = (emojis: unknown[] = [emoji], offline = false) => {
    request.mockImplementation(async (url) => {
      if (String(url).startsWith('http://servers:')) return Response.json({ emojis });
      if (offline) throw new Error('Billing offline');
      return Response.json(active());
    });
    vi.stubGlobal('fetch', request);
  };
  const billingCalls = () => request.mock.calls.filter(([url]) => String(url).startsWith('http://billing:'));

  it('does not consult dependencies for ordinary text or Unicode reactions', async () => {
    setup([], true);
    expect(await applyCustomEmojis('hola 👍 :party_blob:', ACTOR, destination)).toBe('hola 👍 :party_blob:');
    expect(await isReactionEmojiUsable('👍', ACTOR, destination)).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });
  it('keeps local emojis available with Billing offline and no token configured', async () => {
    setup([{ ...emoji, serverId: LOCAL }], true);
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', '');
    expect(await applyCustomEmojis(TOKEN, ACTOR, destination)).toBe(TOKEN);
    expect(await isReactionEmojiUsable(TOKEN, ACTOR, destination)).toBe(true);
    expect(billingCalls()).toHaveLength(0);
  });
  it.each([destination, { kind: 'direct' } as const])('checks external uses once for %j', async (target) => {
    setup();
    expect(await applyCustomEmojis(`${TOKEN} ${TOKEN}`, ACTOR, target)).toBe(`${TOKEN} ${TOKEN}`);
    expect(billingCalls()).toHaveLength(1);
    await isReactionEmojiUsable(TOKEN, ACTOR, target);
    expect(billingCalls()).toHaveLength(2);
  });
  it('fails closed for eligible external emojis when Billing is offline', async () => {
    setup([emoji], true);
    await expect(applyCustomEmojis(TOKEN, ACTOR, destination)).rejects.toMatchObject({ status: 503 });
    await expect(isReactionEmojiUsable(TOKEN, ACTOR, { kind: 'direct' })).rejects.toMatchObject({ status: 503 });
  });
  it('does not buy access to deleted emojis or an origin without membership', async () => {
    setup([], true);
    expect(await applyCustomEmojis(TOKEN, ACTOR, destination)).toBe(':party_blob:');
    expect(await isReactionEmojiUsable(TOKEN, ACTOR, destination)).toBe(false);
    expect(billingCalls()).toHaveLength(0);
  });
  it('preserves historical tokens without a lookup; extra occurrences must be authorized', async () => {
    setup([emoji], true);
    expect(await applyCustomEmojis(`edit ${TOKEN}`, ACTOR, { kind: 'direct' }, TOKEN)).toBe(`edit ${TOKEN}`);
    expect(request).not.toHaveBeenCalled();
    await expect(applyCustomEmojis(`${TOKEN} ${TOKEN}`, ACTOR, { kind: 'direct' }, TOKEN))
      .rejects.toMatchObject({ status: 503 });
  });
  it.each([[{ ...emoji, serverId: undefined }], [{ ...emoji, name: '' }], [emoji, emoji],
    [{ ...emoji, id: LOCAL }], [null],
  ].map((emojis) => ({ emojis })))('rejects malformed or unexpected Servers rows: %j', async ({ emojis }) => {
    setup(emojis);
    await expect(applyCustomEmojis(TOKEN, ACTOR, destination)).rejects.toMatchObject({ name: 'CustomEmojiLookupError' });
    expect(billingCalls()).toHaveLength(0);
  });
  it('does not treat missing destination server as local', async () => {
    setup();
    await expect(applyCustomEmojis(TOKEN, ACTOR, { kind: 'channel', serverId: undefined }))
      .rejects.toMatchObject({ name: 'CustomEmojiLookupError' });
    expect(billingCalls()).toHaveLength(0);
  });
});
