import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { config } from '../config/index.js';
import {
  clearUnfurlCache,
  decodeEntities,
  embedFromHtml,
  isPublicAddress,
  unfurl,
  type UnfurlPolicy,
} from './unfurl.js';

describe('isPublicAddress', () => {
  it.each([
    '10.0.0.5',
    '172.18.0.3',
    '192.168.1.1',
    '127.0.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fd00::1',
    'fe80::1',
    '::ffff:10.0.0.1',
    '::ffff:127.0.0.1',
    'not-an-ip',
  ])('blocks %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['8.8.8.8', '140.82.112.3', '2606:4700::1111', '::ffff:8.8.8.8'])('allows %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe('decodeEntities', () => {
  it('decodes named and numeric entities and leaves unknown ones', () => {
    expect(decodeEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#x27; &#128512; &foo;')).toBe(
      'a & b <c> "d" \'e\' 😀 &foo;',
    );
  });
});

describe('embedFromHtml', () => {
  const page = new URL('https://www.example.com/post/1');

  it('reads OpenGraph tags, resolving the image against the page', () => {
    const html = `<html><head>
      <meta property="og:site_name" content="Example">
      <meta property="og:title" content="Hola &amp; chau">
      <meta content='Una   descripción' property='og:description'>
      <meta property="og:image" content="/img/cover.png">
      <meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
      <title>Ignored</title></head><body>x</body></html>`;
    expect(embedFromHtml(html, 'https://example.com/post/1', page)).toEqual({
      type: 'link',
      url: 'https://example.com/post/1',
      siteName: 'Example',
      title: 'Hola & chau',
      description: 'Una descripción',
      image: { url: 'https://www.example.com/img/cover.png', width: 1200, height: 630 },
    });
  });

  it('falls back to twitter tags, <title> and meta description, and the host as site name', () => {
    const html = `<head><title> Título
      de la página </title><meta name="description" content="desc">
      <meta name="twitter:image" content="https://cdn.example.com/a.jpg"></head>`;
    expect(embedFromHtml(html, 'https://example.com/', page)).toEqual({
      type: 'link',
      url: 'https://example.com/',
      siteName: 'example.com',
      title: 'Título de la página',
      description: 'desc',
      image: { url: 'https://cdn.example.com/a.jpg' },
    });
  });

  it('truncates long titles and descriptions', () => {
    const html = `<head><meta property="og:title" content="${'t'.repeat(400)}">
      <meta property="og:description" content="${'d'.repeat(1000)}"></head>`;
    const embed = embedFromHtml(html, 'https://example.com/', page)!;
    expect(embed.title).toHaveLength(256);
    expect(embed.title!.endsWith('…')).toBe(true);
    expect(embed.description).toHaveLength(350);
  });

  it('ignores non-http images and tags in the body', () => {
    const html = `<head><meta property="og:title" content="T">
      <meta property="og:image" content="javascript:alert(1)"></head>
      <body><meta property="og:description" content="from body"></body>`;
    expect(embedFromHtml(html, 'https://example.com/', page)).toEqual({
      type: 'link',
      url: 'https://example.com/',
      siteName: 'example.com',
      title: 'T',
    });
  });

  it('returns null when there is nothing to show', () => {
    expect(embedFromHtml('<html><head></head><body>hola</body></html>', 'https://a.com/', page)).toBeNull();
  });
});

describe('unfurl', () => {
  type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
  let handler: Handler;
  let hits: string[];
  let server: http.Server;
  let base: string;
  const originalConfig = { ...config.linkPreviews };
  /** El servidor de los tests está en 127.0.0.1 y en un puerto alto: se permite solo eso. */
  const local: UnfurlPolicy = {
    isAllowedAddress: (address) => address === '127.0.0.1',
    isAllowedPort: () => true,
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    hits = [];
    clearUnfurlCache();
  });

  afterEach(() => {
    Object.assign(config.linkPreviews, originalConfig);
  });

  const html = (body: string, headers: Record<string, string> = {}): Handler => (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(body);
  };

  it('builds the embed from the page and caches it', async () => {
    handler = html('<head><meta property="og:title" content="Hola"></head>');
    const url = `${base}/page`;
    const expected = { type: 'link', url, siteName: '127.0.0.1', title: 'Hola' };
    expect(await unfurl(url, local)).toEqual(expected);
    expect(await unfurl(url, local)).toEqual(expected);
    expect(hits).toEqual(['/page']);
  });

  it('sends a generic user agent', async () => {
    let userAgent: string | undefined;
    handler = (req, res) => {
      userAgent = req.headers['user-agent'];
      html('<title>x</title>')(req, res);
    };
    await unfurl(`${base}/ua`, local);
    expect(userAgent).toMatch(/DiscordiaBot/);
  });

  it('decompresses gzip responses', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync('<head><title>Comprimido</title></head>'));
    };
    expect((await unfurl(`${base}/gz`, local))?.title).toBe('Comprimido');
  });

  it('follows redirects, validating every hop', async () => {
    handler = (req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/end' });
        res.end();
      } else html('<title>Destino</title>')(req, res);
    };
    const embed = await unfurl(`${base}/start`, local);
    expect(embed).toMatchObject({ url: `${base}/start`, title: 'Destino' });
    expect(hits).toEqual(['/start', '/end']);
  });

  it('refuses a redirect to an internal address', async () => {
    handler = (_req, res) => {
      res.writeHead(301, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    };
    expect(await unfurl(`${base}/evil`, local)).toBeNull();
    expect(hits).toEqual(['/evil']);
  });

  it('gives up after too many redirects', async () => {
    handler = (req, res) => {
      res.writeHead(302, { location: `/r${hits.length}` });
      res.end();
    };
    expect(await unfurl(`${base}/r0`, local)).toBeNull();
    expect(hits).toHaveLength(4);
  });

  it('with the default policy, never connects to loopback (literal or resolved by DNS)', async () => {
    handler = html('<title>secreto</title>');
    const port = (server.address() as AddressInfo).port;
    expect(await unfurl(`${base}/a`)).toBeNull();
    const anyPort: UnfurlPolicy = { isAllowedAddress: isPublicAddress, isAllowedPort: () => true };
    expect(await unfurl(`http://localhost:${port}/b`, anyPort)).toBeNull();
    expect(hits).toEqual([]);
  });

  it('only allows ports 80 and 443 by default', async () => {
    expect(await unfurl('http://example.com:8000/')).toBeNull();
    expect(await unfurl('http://user:pw@example.com/', local)).toBeNull();
  });

  it('marks direct image urls as image embeds', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.alloc(10));
    };
    expect(await unfurl(`${base}/cat.png`, local)).toEqual({
      type: 'image',
      url: `${base}/cat.png`,
      image: { url: `${base}/cat.png` },
    });
  });

  it('returns null for non-html, errors and pages without metadata', async () => {
    handler = (req, res) => {
      if (req.url === '/json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      } else if (req.url === '/missing') {
        res.writeHead(404);
        res.end();
      } else html('<body>sin head</body>')(req, res);
    };
    expect(await unfurl(`${base}/json`, local)).toBeNull();
    expect(await unfurl(`${base}/missing`, local)).toBeNull();
    expect(await unfurl(`${base}/plain`, local)).toBeNull();
  });

  it('reads at most maxBytes of the page', async () => {
    config.linkPreviews.maxBytes = 64;
    handler = html(`<head><title>corto</title>${' '.repeat(10_000)}<meta property="og:description" content="lejos"></head>`);
    expect(await unfurl(`${base}/big`, local)).toEqual({
      type: 'link',
      url: `${base}/big`,
      siteName: '127.0.0.1',
      title: 'corto',
    });
  });

  it('times out on slow servers', async () => {
    config.linkPreviews.timeoutMs = 100;
    handler = (_req, res) => {
      setTimeout(() => html('<title>tarde</title>')(_req, res), 1000);
    };
    expect(await unfurl(`${base}/slow`, local)).toBeNull();
  });
});
