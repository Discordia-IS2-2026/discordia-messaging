import type { Client } from 'cassandra-driver';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as IndexModule from '../data/media-gallery-index.js';

const index = vi.hoisted(() => vi.fn());
vi.mock('../data/media-gallery-index.js', async (original) => ({
  ...(await original<typeof IndexModule>()),
  indexMessageMedia: index,
}));
import { backfillMediaGallery, backfillMediaGalleryOnce } from './backfill-media-gallery.js';

const IMAGE = { url: 'http://media/attachment/a.png', name: 'a.png', contentType: 'image/png', sizeBytes: 1 };
const GIF = { ...IMAGE, contentType: 'video/mp4', kind: 'gif' };
const row = (id: string, attachments: unknown[] | null, deleted = false) => {
  const values: Record<string, unknown> = {
    channel_id: 'channel',
    message_id: id,
    attachments: attachments ? JSON.stringify(attachments) : null,
    deleted,
  };
  return { get: (key: string) => values[key] };
};

describe('media gallery backfill', () => {
  beforeEach(() => index.mockReset());

  it('indexa por páginas solo los mensajes vivos con adjuntos de la galería', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [row('one', [IMAGE]), row('text-only', null), row('deleted', [IMAGE], true)],
        pageState: 'next-page',
      })
      .mockResolvedValueOnce({ rows: [row('gif', [GIF]), row('two', [IMAGE, GIF])], pageState: undefined });

    expect(await backfillMediaGallery({ execute } as unknown as Client)).toBe(2);
    expect(execute.mock.calls[1]![2]).toEqual({ fetchSize: 100, pageState: 'next-page' });
    expect(index.mock.calls.map(([document]) => document.messageId)).toEqual(['one', 'two']);
    expect(index).toHaveBeenCalledWith({ channelId: 'channel', messageId: 'one', attachments: [IMAGE] });
  });

  it('no recorre el historial si el job ya se completó en esta base', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [{}] });
    expect(await backfillMediaGalleryOnce({ execute } as unknown as Client)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(index).not.toHaveBeenCalled();
  });

  it('deja la marca media-gallery-v1 al terminar', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row('one', [IMAGE])], pageState: undefined })
      .mockResolvedValueOnce({});
    expect(await backfillMediaGalleryOnce({ execute } as unknown as Client)).toBe(1);
    expect(execute.mock.calls[0]![1]).toEqual(['media-gallery-v1']);
    expect(execute.mock.calls[2]![0]).toContain('INSERT INTO');
    expect(execute.mock.calls[2]![1]![0]).toBe('media-gallery-v1');
  });
});
