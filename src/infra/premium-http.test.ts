import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { config } from '../config/index.js';
import { requirePremium } from './premium.js';

const original = { url: config.billingServiceUrl, timeout: config.billingTimeoutMs };
afterEach(() => {
  config.billingServiceUrl = original.url;
  config.billingTimeoutMs = original.timeout;
  vi.unstubAllEnvs();
});

it('integrates real HTTP auth headers, response validation, redirects and deadlines including body reads', async () => {
  const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-service-secret');
  let mode = 'active';
  let expectedToken: string | undefined = 'test-service-secret';
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    expect(req.url).toBe('/billing/me/premium/benefits');
    expect(req.headers['x-user-id']).toBe(actor);
    expect(req.headers['x-internal-token']).toBe(expectedToken);
    if (mode === 'timeout') return;
    if (mode === 'redirect') { res.writeHead(302, { location: '/elsewhere' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'body-timeout') { res.flushHeaders(); res.write('{"data":'); return; }
    res.end(JSON.stringify({ data: mode === 'inactive' ? { active: false, validUntil: null } :
      { active: true, validUntil: new Date(Date.now() + 60000).toISOString() } }));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    config.billingServiceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config.billingTimeoutMs = 500;
    await requirePremium(actor);
    expectedToken = undefined;
    for (const token of [undefined, '']) {
      vi.stubEnv('INTERNAL_SERVICE_TOKEN', token);
      await requirePremium(actor);
    }
    mode = 'inactive';
    await expect(requirePremium(actor)).rejects.toMatchObject({ status: 403 });
    for (mode of ['redirect', 'timeout', 'body-timeout']) {
      await expect(requirePremium(actor)).rejects.toMatchObject({ status: 503 });
    }
    expect(calls).toBe(7); // No redirects followed or retry amplification.
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
