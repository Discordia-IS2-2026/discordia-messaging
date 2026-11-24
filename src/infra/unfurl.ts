import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';

import { config } from '../config/index.js';
import type { MessageEmbed } from '../data/embeds.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('unfurl');

const MAX_REDIRECTS = 3;
const TITLE_MAX = 256;
const DESCRIPTION_MAX = 350;
const SITE_NAME_MAX = 100;
const URL_MAX = 2048;
/** Una tarjeta cambia poco: 10 minutos. Un fallo se reintenta antes. */
const CACHE_TTL_MS = 10 * 60_000;
const FAILURE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 500;
const USER_AGENT = 'Mozilla/5.0 (compatible; DiscordiaBot/1.0; +link-previews)';

/**
 * Direcciones a las que el servicio nunca se conecta (SSRF): la red interna de
 * Docker (users, media, servers, cassandra...), loopback, link-local (metadatos
 * de la nube en 169.254.169.254), CGNAT, multicast y rangos reservados.
 */
const BLOCKED = new net.BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv6');
}

/** La dirección es pública (se puede pedir). Las IPv4 mapeadas (::ffff:a.b.c.d) se miran como IPv4. */
export const isPublicAddress = (address: string): boolean => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const ip = mapped ? mapped[1]! : address;
  const family = net.isIP(ip);
  if (family === 4) return !BLOCKED.check(ip, 'ipv4');
  if (family === 6) return !BLOCKED.check(ip, 'ipv6');
  return false;
};

/** Qué se permite pedir. Los tests la cambian para usar un servidor local. */
export interface UnfurlPolicy {
  isAllowedAddress: (address: string) => boolean;
  isAllowedPort: (port: number) => boolean;
}

const defaultPolicy: UnfurlPolicy = {
  isAllowedAddress: isPublicAddress,
  isAllowedPort: (port) => port === 80 || port === 443,
};

class UnfurlRejected extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'UnfurlRejected';
  }
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

/**
 * `lookup` para http.request: resuelve el nombre y rechaza la conexión si
 * alguna dirección es interna. Se valida la IP a la que efectivamente se
 * conecta el socket, así un DNS que cambia entre chequeo y conexión (rebinding)
 * no sirve para llegar a la red interna.
 */
const guardedLookup =
  (policy: UnfurlPolicy) =>
  (hostname: string, options: dns.LookupOptions, callback: LookupCallback): void => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error, []);
        return;
      }
      if (addresses.length === 0 || addresses.some(({ address }) => !policy.isAllowedAddress(address))) {
        callback(Object.assign(new UnfurlRejected('blocked address'), { code: 'EBLOCKED' }), []);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };

const portOf = (url: URL): number => (url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80);

/** Esquema, puerto y, si el host es una IP escrita, la IP. El resto lo valida guardedLookup. */
const assertRequestable = (url: URL, policy: UnfurlPolicy): void => {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UnfurlRejected('unsupported scheme');
  if (url.username || url.password) throw new UnfurlRejected('credentials in url');
  if (!policy.isAllowedPort(portOf(url))) throw new UnfurlRejected('blocked port');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !policy.isAllowedAddress(host)) throw new UnfurlRejected('blocked address');
};

type FetchResult =
  | { kind: 'redirect'; location: string }
  | { kind: 'html'; html: string }
  | { kind: 'image' };

const charsetOf = (contentType: string): string => /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8';

const decode = (body: Buffer, charset: string): string => {
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
};

const decompressed = (stream: Readable, encoding: string | undefined): Readable => {
  switch (encoding?.trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return stream.pipe(zlib.createGunzip());
    case 'deflate':
      return stream.pipe(zlib.createInflate());
    case 'br':
      return stream.pipe(zlib.createBrotliDecompress());
    default:
      return stream;
  }
};

/** Lee hasta `maxBytes` (ya descomprimidos): el `<head>` está al principio, alcanza. */
const readLimited = (stream: Readable, maxBytes: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => resolve(Buffer.concat(chunks, Math.min(size, maxBytes)).subarray(0, maxBytes));
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= maxBytes) {
        stream.destroy();
        done();
      }
    });
    stream.on('end', done);
    stream.on('error', (error) => (size > 0 ? done() : reject(error)));
  });

const fetchOnce = (url: URL, policy: UnfurlPolicy, signal: AbortSignal, maxBytes: number): Promise<FetchResult> =>
  new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const request = lib.get(
      url,
      {
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml;q=0.9,image/*;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
        },
        lookup: guardedLookup(policy) as unknown as typeof dns.lookup,
        agent: false,
        signal,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        if (status >= 300 && status < 400 && location) {
          response.resume();
          resolve({ kind: 'redirect', location });
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new UnfurlRejected(`status ${status}`));
          return;
        }
        const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
        if (contentType.startsWith('image/')) {
          response.destroy();
          resolve({ kind: 'image' });
          return;
        }
        if (!contentType.startsWith('text/html') && !contentType.startsWith('application/xhtml+xml')) {
          response.destroy();
          reject(new UnfurlRejected('not html'));
          return;
        }
        readLimited(decompressed(response, response.headers['content-encoding']), maxBytes)
          .then((body) => resolve({ kind: 'html', html: decode(body, charsetOf(contentType)) }))
          .catch(reject);
      },
    );
    request.on('error', reject);
  });

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export const decodeEntities = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return ENTITIES[body.toLowerCase()] ?? entity;
  });

const clean = (value: string | undefined, max: number): string | undefined => {
  if (value === undefined) return undefined;
  const text = decodeEntities(value).replace(/\s+/g, ' ').trim();
  if (text.length === 0) return undefined;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

const ATTRIBUTE_RE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;

/** Las etiquetas `<meta property|name=... content=...>` del documento, la primera de cada una. */
const metaTags = (html: string): Map<string, string> => {
  const tags = new Map<string, string>();
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = new Map<string, string>();
    for (const match of tag.matchAll(ATTRIBUTE_RE)) {
      attributes.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '');
    }
    const key = (attributes.get('property') ?? attributes.get('name'))?.toLowerCase();
    const content = attributes.get('content');
    if (key && content !== undefined && !tags.has(key)) tags.set(key, content);
  }
  return tags;
};

const positiveInt = (value: string | undefined): number | undefined => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 10_000 ? parsed : undefined;
};

/** URL absoluta http(s) (relativa a la página), o undefined. */
const absoluteHttpUrl = (value: string | undefined, base: URL): string | undefined => {
  if (!value) return undefined;
  try {
    const url = new URL(decodeEntities(value.trim()), base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    const text = url.toString();
    return text.length <= URL_MAX ? text : undefined;
  } catch {
    return undefined;
  }
};

const hostLabel = (url: URL): string => url.hostname.replace(/^www\./i, '');

/**
 * Arma la tarjeta a partir del HTML: OpenGraph, después Twitter Cards, después
 * `<title>` y `<meta name="description">`. Null si no hay nada para mostrar.
 */
export const embedFromHtml = (html: string, messageUrl: string, pageUrl: URL): MessageEmbed | null => {
  const headEnd = html.search(/<\/head\s*>/i);
  const head = headEnd >= 0 ? html.slice(0, headEnd) : html;
  const tags = metaTags(head);
  const pick = (...keys: string[]) => keys.map((key) => tags.get(key)).find((value) => value?.trim());

  const title = clean(pick('og:title', 'twitter:title') ?? /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1], TITLE_MAX);
  const description = clean(pick('og:description', 'twitter:description', 'description'), DESCRIPTION_MAX);
  const imageUrl = absoluteHttpUrl(pick('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src'), pageUrl);
  if (!title && !description && !imageUrl) return null;

  const width = positiveInt(tags.get('og:image:width'));
  const height = positiveInt(tags.get('og:image:height'));
  return {
    type: 'link',
    url: messageUrl,
    siteName: clean(pick('og:site_name'), SITE_NAME_MAX) ?? hostLabel(pageUrl),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(imageUrl ? { image: { url: imageUrl, ...(width ? { width } : {}), ...(height ? { height } : {}) } } : {}),
  };
};

const cache = new Map<string, { expiresAt: number; value: MessageEmbed | null }>();

/** Para los tests. */
export const clearUnfurlCache = (): void => cache.clear();

const remember = (url: string, value: MessageEmbed | null): MessageEmbed | null => {
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(url, { expiresAt: Date.now() + (value ? CACHE_TTL_MS : FAILURE_TTL_MS), value });
  return value;
};

const resolveEmbed = async (messageUrl: string, policy: UnfurlPolicy): Promise<MessageEmbed | null> => {
  const { timeoutMs, maxBytes } = config.linkPreviews;
  const signal = AbortSignal.timeout(timeoutMs);
  let url = new URL(messageUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    // Cada salto se valida de nuevo: un redirect a http://169.254.169.254 no pasa.
    assertRequestable(url, policy);
    const result = await fetchOnce(url, policy, signal, maxBytes);
    if (result.kind === 'redirect') {
      url = new URL(result.location, url);
      continue;
    }
    if (result.kind === 'image') return { type: 'image', url: messageUrl, image: { url: url.toString() } };
    return embedFromHtml(result.html, messageUrl, url);
  }
  throw new UnfurlRejected('too many redirects');
};

/**
 * La vista previa de una URL, o null si no se puede armar (no responde, no es
 * HTML, no tiene metadatos, apunta a la red interna...). Nunca lanza: una
 * vista previa que falta no es un error del mensaje.
 */
export const unfurl = async (messageUrl: string, policy: UnfurlPolicy = defaultPolicy): Promise<MessageEmbed | null> => {
  const hit = cache.get(messageUrl);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  let host = '';
  try {
    host = new URL(messageUrl).hostname;
    return remember(messageUrl, await resolveEmbed(messageUrl, policy));
  } catch (error) {
    // Sin la URL completa: puede traer tokens o datos del mensaje.
    if (error instanceof UnfurlRejected || (error as NodeJS.ErrnoException).code === 'EBLOCKED') {
      logger.info({ host, reason: (error as Error).message }, 'link preview rejected');
    } else {
      logger.debug({ host, err: error }, 'link preview failed');
    }
    return remember(messageUrl, null);
  }
};
