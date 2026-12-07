import { types } from 'cassandra-driver';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../config/index.js';
import type * as MediaModule from '../infra/media.js';

const mocks = vi.hoisted(() => ({ getMediaObject: vi.fn() }));

vi.mock('../infra/media.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MediaModule>()),
  getMediaObject: mocks.getMediaObject,
}));

import { MediaUnavailableError } from '../infra/media.js';
import {
  AttachmentError,
  ATTACHMENT_MAX_BYTES,
  attachmentsColumn,
  attachmentsFromColumn,
  isValidMessageContent,
  objectKeyForAttachment,
  parseAttachmentRefs,
  resolveAttachments,
  sanitizeAttachmentName,
} from './attachments.js';

const BASE = 'http://storage.test/discordia-media';
const KEY = 'attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png';
const URL_OK = `${BASE}/${KEY}`;

const rejection = async (promise: Promise<unknown>): Promise<AttachmentError> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AttachmentError);
    return error as AttachmentError;
  }
  throw new Error('expected an AttachmentError');
};

const syncRejection = (fn: () => unknown): Promise<AttachmentError> =>
  rejection((async () => fn())());

describe('attachments', () => {
  const originalBase = config.mediaPublicBaseUrl;
  beforeEach(() => {
    vi.resetAllMocks();
    config.mediaPublicBaseUrl = BASE;
  });
  afterEach(() => {
    config.mediaPublicBaseUrl = originalBase;
  });

  describe('parseAttachmentRefs', () => {
    it('ausente o null es sin adjuntos', () => {
      expect(parseAttachmentRefs(undefined)).toEqual([]);
      expect(parseAttachmentRefs(null)).toEqual([]);
    });

    it('acepta una URL de media bajo attachment/ y deriva la key', () => {
      expect(parseAttachmentRefs([{ url: URL_OK, name: 'foto.png' }])).toEqual([
        { url: URL_OK, name: 'foto.png', objectKey: KEY },
      ]);
    });

    it.each([
      ['no es un array', { url: URL_OK, name: 'a' }],
      ['un item no es objeto', ['x']],
      ['URL externa', [{ url: 'https://evil.test/a.png', name: 'a' }]],
      ['otro purpose de media', [{ url: `${BASE}/avatar/0f8fad5b-d9cb-469f-a165-70867728950e.png`, name: 'a' }]],
      ['path traversal', [{ url: `${BASE}/attachment/../avatar/x.png`, name: 'a' }]],
      ['sin nombre', [{ url: URL_OK }]],
      ['nombre vacío tras sanear', [{ url: URL_OK, name: ' / ' }]],
      ['nombre demasiado largo', [{ url: URL_OK, name: 'a'.repeat(256) }]],
      ['el mismo archivo dos veces', [{ url: URL_OK, name: 'a' }, { url: URL_OK, name: 'b' }]],
      ['más de 10', Array.from({ length: 11 }, () => ({ url: URL_OK, name: 'a' }))],
    ])('rechaza con 400 invalid_attachments: %s', async (_case, raw) => {
      const error = await syncRejection(() => parseAttachmentRefs(raw));
      expect(error.status).toBe(400);
      expect(error.code).toBe('invalid_attachments');
    });

    it('sin MEDIA_PUBLIC_BASE_URL no acepta adjuntos (503)', async () => {
      config.mediaPublicBaseUrl = undefined;
      const error = await syncRejection(() => parseAttachmentRefs([{ url: URL_OK, name: 'a' }]));
      expect(error.status).toBe(503);
      expect(error.code).toBe('attachments_unavailable');
      expect(parseAttachmentRefs([])).toEqual([]);
    });
  });

  it('sanitizeAttachmentName saca separadores y caracteres de control', () => {
    expect(sanitizeAttachmentName('  ../../etc/pass\u0000wd.pdf ')).toBe('....etcpasswd.pdf');
  });

  describe('resolveAttachments', () => {
    it('CA1: devuelve tipo y tamaño reales del storage', async () => {
      mocks.getMediaObject.mockResolvedValue({ objectKey: KEY, sizeBytes: 2048, contentType: 'image/png' });

      await expect(resolveAttachments([{ url: URL_OK, name: 'foto.png' }])).resolves.toEqual([
        { url: URL_OK, name: 'foto.png', contentType: 'image/png', sizeBytes: 2048 },
      ]);
      expect(mocks.getMediaObject).toHaveBeenCalledWith(KEY);
    });

    it.each([
      'image/gif',
      'text/plain',
      'application/zip',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ])('acepta el formato %s, incluso de 20 MB (tamaño Premium)', async (contentType) => {
      mocks.getMediaObject.mockResolvedValue({ objectKey: KEY, sizeBytes: 20 * 1024 * 1024, contentType });

      await expect(resolveAttachments([{ url: URL_OK, name: 'doc' }])).resolves.toEqual([
        { url: URL_OK, name: 'doc', contentType, sizeBytes: 20 * 1024 * 1024 },
      ]);
    });

    it.each(['video/mp4', 'video/webm', 'video/quicktime'])('acepta videos %s de hasta 50 MB', async (contentType) => {
      mocks.getMediaObject.mockResolvedValue({ objectKey: KEY, sizeBytes: ATTACHMENT_MAX_BYTES, contentType });

      await expect(resolveAttachments([{ url: URL_OK, name: 'clip' }])).resolves.toEqual([
        { url: URL_OK, name: 'clip', contentType, sizeBytes: ATTACHMENT_MAX_BYTES },
      ]);
    });

    it('un video de más de 50 MB también es CA3', async () => {
      mocks.getMediaObject.mockResolvedValue({
        objectKey: KEY, sizeBytes: ATTACHMENT_MAX_BYTES + 1, contentType: 'video/mp4',
      });

      const error = await rejection(resolveAttachments([{ url: URL_OK, name: 'largo.mp4' }]));
      expect(error.code).toBe('attachment_too_large');
    });

    it('CA2: un formato no permitido se rechaza con 422 y un mensaje descriptivo', async () => {
      mocks.getMediaObject.mockResolvedValue({ objectKey: KEY, sizeBytes: 10, contentType: 'application/x-msdownload' });

      const error = await rejection(resolveAttachments([{ url: URL_OK, name: 'datos.exe' }]));
      expect(error.status).toBe(422);
      expect(error.code).toBe('unsupported_attachment_type');
      expect(error.message).toContain('"datos.exe"');
      expect(error.message).toContain('JPG, PNG, WebP, GIF, PDF, TXT, ZIP, DOCX, XLSX, MP4, WebM and MOV');
    });

    it('CA3: un archivo de más de 50 MB (el tope Premium) se rechaza con 422 y un mensaje descriptivo', async () => {
      mocks.getMediaObject.mockResolvedValue({
        objectKey: KEY, sizeBytes: ATTACHMENT_MAX_BYTES + 1, contentType: 'image/png',
      });

      const error = await rejection(resolveAttachments([{ url: URL_OK, name: 'enorme.png' }]));
      expect(error.status).toBe(422);
      expect(error.code).toBe('attachment_too_large');
      expect(error.message).toContain('50 MB');
    });

    it('un archivo que no se subió es 400 attachment_not_found', async () => {
      mocks.getMediaObject.mockResolvedValue(null);
      const error = await rejection(resolveAttachments([{ url: URL_OK, name: 'a.png' }]));
      expect(error.status).toBe(400);
      expect(error.code).toBe('attachment_not_found');
    });

    it('media caído es 503 media_unavailable', async () => {
      mocks.getMediaObject.mockRejectedValue(new MediaUnavailableError('down'));
      const error = await rejection(resolveAttachments([{ url: URL_OK, name: 'a.png' }]));
      expect(error.status).toBe(503);
      expect(error.code).toBe('media_unavailable');
    });
  });

  describe('columna', () => {
    it('sin adjuntos es unset (sin tombstone) y se lee como []', () => {
      expect(attachmentsColumn([])).toBe(types.unset);
      expect(attachmentsFromColumn(null)).toEqual([]);
      expect(attachmentsFromColumn('no es json')).toEqual([]);
    });

    it('ida y vuelta como JSON', () => {
      const list = [{ url: URL_OK, name: 'a.png', contentType: 'image/png', sizeBytes: 3 }];
      expect(attachmentsFromColumn(attachmentsColumn(list))).toEqual(list);
    });
  });

  it('objectKeyForAttachment devuelve la key solo para URLs de media', () => {
    expect(objectKeyForAttachment({ url: URL_OK, name: 'a', contentType: 'image/png', sizeBytes: 1 })).toBe(KEY);
    expect(objectKeyForAttachment({ url: 'https://x.test/a', name: 'a', contentType: 'image/png', sizeBytes: 1 })).toBeNull();
  });

  it('isValidMessageContent: texto vacío solo con adjuntos', () => {
    expect(isValidMessageContent('', 0)).toBe(false);
    expect(isValidMessageContent('', 1)).toBe(true);
    expect(isValidMessageContent('hola', 0)).toBe(true);
    expect(isValidMessageContent('a'.repeat(2001), 1)).toBe(false);
    expect(isValidMessageContent(undefined, 1)).toBe(false);
  });
});
