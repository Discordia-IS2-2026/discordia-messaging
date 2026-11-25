import { types } from 'cassandra-driver';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../infra/cassandra.js', () => ({ getCassandraClient: () => mocks }));

import type { MessageAttachment } from './attachments.js';
import {
  indexMessageMedia,
  isMediaKind,
  mediaCandidates,
  mediaKindFor,
  mediaKindsOf,
  purgeChannelMedia,
  readMediaMessage,
  unindexMessageMedia,
} from './media-gallery-index.js';

const CHANNEL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const id = types.TimeUuid.fromDate(new Date('2026-01-31T23:59:59Z')).toString();
const file = (contentType: string, extra: Partial<MessageAttachment> = {}): MessageAttachment => ({
  url: `http://media/attachment/${contentType.replace('/', '-')}`,
  name: 'archivo',
  contentType,
  sizeBytes: 10,
  ...extra,
});
const IMAGE = file('image/png');
const VIDEO = file('video/mp4');
const PDF = file('application/pdf');
const GIF = file('video/mp4', { kind: 'gif', provider: 'giphy', providerId: 'abc' });
const row = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] });
const queries = () => mocks.execute.mock.calls.map(([cql, params]) => ({ cql: String(cql), params }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.execute.mockResolvedValue({ rows: [], first: () => null });
});

describe('media kinds', () => {
  it('clasifica por el tipo real y deja afuera los GIFs', () => {
    expect(mediaKindFor(IMAGE)).toBe('image');
    expect(mediaKindFor(file('image/webp'))).toBe('image');
    expect(mediaKindFor(VIDEO)).toBe('video');
    expect(mediaKindFor(file('video/quicktime'))).toBe('video');
    expect(mediaKindFor(PDF)).toBe('file');
    expect(mediaKindFor(GIF)).toBeNull();
  });

  it('un mensaje aparece una vez por pestaña', () => {
    expect(mediaKindsOf([IMAGE, file('image/jpeg'), PDF, GIF])).toEqual(['image', 'file']);
    expect(mediaKindsOf([GIF])).toEqual([]);
    expect(isMediaKind('video')).toBe(true);
    expect(isMediaKind('gif')).toBe(false);
    expect(isMediaKind(undefined)).toBe(false);
  });
});

describe('indexMessageMedia', () => {
  it('escribe una fila por pestaña con el mes del timeuuid, y el mes en la lista', async () => {
    await indexMessageMedia({ channelId: CHANNEL, messageId: id, attachments: [IMAGE, IMAGE, PDF] });

    const writes = queries();
    expect(writes).toHaveLength(4);
    expect(writes[0]!.cql).toContain('INSERT INTO discordia_messaging.media_by_channel');
    expect(writes[0]!.params).toEqual([CHANNEL, 'image', 202601, id]);
    expect(writes[1]!.cql).toContain('media_buckets_by_channel');
    expect(writes[1]!.params).toEqual([CHANNEL, 'image', 202601]);
    expect(writes[2]!.params).toEqual([CHANNEL, 'file', 202601, id]);
  });

  it('no escribe nada sin adjuntos, con solo un GIF o si el mensaje está eliminado', async () => {
    await indexMessageMedia({ channelId: CHANNEL, messageId: id, attachments: [] });
    await indexMessageMedia({ channelId: CHANNEL, messageId: id, attachments: [GIF] });
    await indexMessageMedia({ channelId: CHANNEL, messageId: id, attachments: [IMAGE], deleted: true });
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});

describe('unindexMessageMedia y purgeChannelMedia', () => {
  it('borra la fila del mensaje en cada pestaña en la que estaba', async () => {
    await unindexMessageMedia({ channelId: CHANNEL, messageId: id, attachments: [VIDEO, PDF, GIF] });

    expect(queries().map(({ cql, params }) => [cql.split(' WHERE')[0], params])).toEqual([
      ['DELETE FROM discordia_messaging.media_by_channel', [CHANNEL, 'video', 202601, id]],
      ['DELETE FROM discordia_messaging.media_by_channel', [CHANNEL, 'file', 202601, id]],
    ]);
  });

  it('purga cada mes de cada pestaña y después la lista de meses', async () => {
    mocks.execute.mockImplementation(async (cql: string, params: unknown[]) =>
      cql.startsWith('SELECT') && params[1] === 'image'
        ? { rows: [row({ bucket: 202611 }), row({ bucket: 202610 })] }
        : { rows: [] },
    );

    await purgeChannelMedia(CHANNEL);

    const deletes = queries().filter(({ cql }) => cql.startsWith('DELETE'));
    expect(deletes.map(({ params }) => params)).toEqual([
      [CHANNEL, 'image', 202611],
      [CHANNEL, 'image', 202610],
      [CHANNEL, 'image'],
      [CHANNEL, 'video'],
      [CHANNEL, 'file'],
    ]);
  });
});

describe('lectura', () => {
  it('pide los candidatos de una partición antes de un mensaje', async () => {
    mocks.execute.mockResolvedValue({ rows: [row({ message_id: id })] });

    const result = await mediaCandidates(CHANNEL, 'image', 202601, 50, 'before-id');

    expect(mocks.execute.mock.calls[0]![0]).toContain('AND message_id < ?');
    expect(mocks.execute.mock.calls[0]![1]).toEqual([CHANNEL, 'image', 202601, 'before-id', 50]);
    expect(result).toEqual([
      { channelId: CHANNEL, bucket: 202601, messageId: id, createdAt: '2026-01-31T23:59:59.000Z' },
    ]);
  });

  it('lee los adjuntos de la fila viva y descarta los eliminados', async () => {
    const candidate = { channelId: CHANNEL, bucket: 202601, messageId: id, createdAt: '' };
    mocks.execute.mockResolvedValueOnce({
      first: () => row({ author_id: 'author', attachments: JSON.stringify([IMAGE]), deleted: false }),
    });
    await expect(readMediaMessage(candidate)).resolves.toEqual({
      authorId: 'author',
      attachments: [IMAGE],
    });

    mocks.execute.mockResolvedValueOnce({ first: () => row({ deleted: true }) });
    await expect(readMediaMessage(candidate)).resolves.toBeNull();

    mocks.execute.mockResolvedValueOnce({ first: () => null });
    await expect(readMediaMessage(candidate)).resolves.toBeNull();
  });
});
