import { types } from 'cassandra-driver';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as IndexModule from './media-gallery-index.js';
import type * as SearchModule from './search.js';

const mocks = vi.hoisted(() => ({
  buckets: vi.fn(),
  candidates: vi.fn(),
  read: vi.fn(),
  channels: vi.fn(),
}));
vi.mock('./media-gallery-index.js', async (original) => ({
  ...(await original<typeof IndexModule>()),
  mediaBuckets: mocks.buckets,
  mediaCandidates: mocks.candidates,
  readMediaMessage: mocks.read,
}));
vi.mock('./search.js', async (original) => ({
  ...(await original<typeof SearchModule>()),
  accessibleSearchChannels: mocks.channels,
}));

import type { MessageAttachment } from './attachments.js';
import { listServerMedia, MediaGalleryError } from './media-gallery.js';
import type { MediaCandidate, MediaMessage } from './media-gallery-index.js';
import { SearchError } from './search.js';

const SERVER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHANNEL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const AUTHOR = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const file = (name: string, contentType = 'image/png', extra: Partial<MessageAttachment> = {}) => ({
  url: `http://media/attachment/${name}`,
  name,
  contentType,
  sizeBytes: 10,
  ...extra,
});

/** Índice falso: canal → candidatos (de cualquier mes). */
const index: MediaCandidate[] = [];
const messages = new Map<string, MediaMessage | null>();
const add = (date: string, attachments: MessageAttachment[], channelId = CHANNEL) => {
  const messageId = types.TimeUuid.fromDate(new Date(date)).toString();
  index.push({
    channelId,
    bucket: Number(date.slice(0, 7).replace('-', '')),
    messageId,
    createdAt: new Date(date).toISOString(),
  });
  messages.set(messageId, { authorId: AUTHOR, attachments });
  return messageId;
};

beforeEach(() => {
  vi.resetAllMocks();
  index.length = 0;
  messages.clear();
  mocks.channels.mockResolvedValue([CHANNEL, OTHER]);
  mocks.buckets.mockImplementation(async (channelId: string) =>
    [...new Set(index.filter((item) => item.channelId === channelId).map((item) => item.bucket))].sort(
      (a, b) => b - a,
    ),
  );
  mocks.candidates.mockImplementation(
    async (channelId: string, _kind: string, bucket: number, limit: number, before?: string) =>
      index
        .filter(
          (item) =>
            item.channelId === channelId &&
            item.bucket === bucket &&
            (!before ||
              types.TimeUuid.fromString(item.messageId).getDate() <
                types.TimeUuid.fromString(before).getDate()),
        )
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, limit),
  );
  mocks.read.mockImplementation(async (candidate: MediaCandidate) => messages.get(candidate.messageId) ?? null);
});

const input = { serverId: SERVER, kind: 'image' as const, limit: 10 };

describe('listServerMedia', () => {
  it('mezcla los canales del más nuevo al más viejo, entre meses', async () => {
    const old = add('2026-10-05T10:00:00Z', [file('vieja.png')]);
    const recent = add('2026-11-20T10:00:00Z', [file('nueva.png')], OTHER);
    const middle = add('2026-11-02T10:00:00Z', [file('medio.png')]);

    const page = await listServerMedia(input, USER);

    expect(page.items.map((item) => item.messageId)).toEqual([recent, middle, old]);
    expect(page.items[0]).toEqual({
      messageId: recent,
      channelId: OTHER,
      authorId: AUTHOR,
      createdAt: '2026-11-20T10:00:00.000Z',
      attachment: file('nueva.png'),
    });
    expect(page.nextCursor).toBeNull();
    expect(mocks.channels).toHaveBeenCalledWith(SERVER, USER);
  });

  it('devuelve solo los adjuntos de la pestaña pedida, sin GIFs', async () => {
    add('2026-11-20T10:00:00Z', [
      file('foto.png'),
      file('clip.mp4', 'video/mp4'),
      file('tp.pdf', 'application/pdf'),
      file('gif', 'video/mp4', { kind: 'gif' }),
    ]);

    const names = async (kind: 'image' | 'video' | 'file') =>
      (await listServerMedia({ ...input, kind }, USER)).items.map((item) => item.attachment.name);

    expect(await names('image')).toEqual(['foto.png']);
    expect(await names('video')).toEqual(['clip.mp4']);
    expect(await names('file')).toEqual(['tp.pdf']);
  });

  it('saltea los mensajes eliminados y los canales a los que se perdió acceso', async () => {
    const deleted = add('2026-11-20T10:00:00Z', [file('borrada.png')]);
    messages.set(deleted, null);
    add('2026-11-19T10:00:00Z', [file('otro-canal.png')], OTHER);
    const kept = add('2026-11-18T10:00:00Z', [file('queda.png')]);
    // La segunda consulta de acceso (la revalidación) ya no incluye OTHER.
    mocks.channels.mockResolvedValueOnce([CHANNEL, OTHER]).mockResolvedValueOnce([CHANNEL]);

    const page = await listServerMedia(input, USER);

    expect(page.items.map((item) => item.messageId)).toEqual([kept]);
  });

  it('pagina con el cursor sin cortar un mensaje a la mitad', async () => {
    const first = add('2026-11-20T10:00:00Z', Array.from({ length: 6 }, (_, i) => file(`a${i}.png`)));
    const second = add('2026-11-19T10:00:00Z', Array.from({ length: 6 }, (_, i) => file(`b${i}.png`)));
    const third = add('2026-10-19T10:00:00Z', [file('c.png')], OTHER);

    const page1 = await listServerMedia(input, USER);
    // 6 + 6 > 10: el segundo mensaje pasa entero a la página siguiente.
    expect(page1.items.map((item) => item.attachment.name)).toEqual(
      Array.from({ length: 6 }, (_, i) => `a${i}.png`),
    );
    expect(new Set(page1.items.map((item) => item.messageId))).toEqual(new Set([first]));
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = await listServerMedia({ ...input, cursor: page1.nextCursor! }, USER);
    expect(page2.items.map((item) => item.messageId)).toEqual([
      ...Array(6).fill(second),
      third,
    ]);
    expect(page2.nextCursor).toBeNull();
  });

  it('corta en el límite exacto y avisa que hay más', async () => {
    for (let day = 20; day > 8; day -= 1) {
      add(`2026-11-${String(day).padStart(2, '0')}T10:00:00Z`, [file(`d${day}.png`)]);
    }

    const page1 = await listServerMedia(input, USER);
    expect(page1.items).toHaveLength(10);
    const page2 = await listServerMedia({ ...input, cursor: page1.nextCursor! }, USER);
    expect(page2.items.map((item) => item.attachment.name)).toEqual(['d10.png', 'd9.png']);
    expect(page2.nextCursor).toBeNull();
  });

  it('rechaza un cursor adulterado o de otra pestaña', async () => {
    for (let day = 20; day > 8; day -= 1) {
      add(`2026-11-${String(day).padStart(2, '0')}T10:00:00Z`, [file(`d${day}.png`)]);
    }
    const { nextCursor } = await listServerMedia(input, USER);

    await expect(listServerMedia({ ...input, cursor: `${nextCursor}x` }, USER)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_cursor',
    });
    await expect(
      listServerMedia({ ...input, kind: 'video', cursor: nextCursor! }, USER),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_cursor' });
    await expect(listServerMedia(input, OTHER)).resolves.toBeTruthy();
    await expect(listServerMedia({ ...input, cursor: nextCursor! }, OTHER)).rejects.toBeInstanceOf(
      MediaGalleryError,
    );
  });

  it('traduce los errores de acceso: 403 se mantiene, lo demás es 503', async () => {
    mocks.channels.mockRejectedValueOnce(new SearchError(403, 'forbidden', 'server is not accessible'));
    await expect(listServerMedia(input, USER)).rejects.toMatchObject({ status: 403, code: 'forbidden' });

    mocks.channels.mockRejectedValueOnce(new SearchError(503, 'search_unavailable', 'down'));
    await expect(listServerMedia(input, USER)).rejects.toMatchObject({
      status: 503,
      code: 'media_gallery_unavailable',
    });
  });

  it('con más de 50 mensajes en un mes sigue pidiendo a cada canal, en orden', async () => {
    const ids: string[] = [];
    for (let minute = 0; minute < 70; minute += 1) {
      const date = new Date(Date.UTC(2026, 10, 20, 10, 59 - Math.floor(minute / 2), minute % 2));
      ids.push(add(date.toISOString(), [file(`m${minute}.png`)], minute % 2 ? OTHER : CHANNEL));
    }
    const sorted = [...index].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map((c) => c.messageId);

    const page = await listServerMedia({ ...input, limit: 100 }, USER);

    expect(page.items.map((item) => item.messageId)).toEqual(sorted);
    expect(page.items).toHaveLength(70);
    expect(page.nextCursor).toBeNull();
  });

  it('un servidor sin adjuntos devuelve una página vacía', async () => {
    await expect(listServerMedia(input, USER)).resolves.toEqual({ items: [], nextCursor: null });
    expect(mocks.candidates).not.toHaveBeenCalled();
  });
});
