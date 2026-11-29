import { types } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getGif, GiphyUnavailableError } from '../infra/giphy.js';
import { getMediaObject, MediaUnavailableError } from '../infra/media.js';

/**
 * Adjunto de un mensaje (docs/contracts/mensajeria.contract.md, "Adjuntos").
 * El archivo vive en discordia-media; messaging guarda solo la referencia.
 */
export interface MessageAttachment {
  /** URL pública de lectura (bajo MEDIA_PUBLIC_BASE_URL/attachment/). */
  url: string;
  /** Nombre original del archivo, para mostrarlo y descargarlo. */
  name: string;
  /** Tipo real según el storage, no el que declaró el cliente. */
  contentType: string;
  /** Tamaño real según el storage. */
  sizeBytes: number;
  /**
   * GIF de GIPHY (ver "GIFs" en el contrato): no vive en media, `url` es el MP4
   * de GIPHY. Ausente en un archivo subido. Los clientes viejos lo ven como video.
   */
  kind?: 'gif';
  provider?: 'giphy';
  /** id de GIPHY. */
  providerId?: string;
  /** Cuadro fijo, para poster o reduced motion. */
  stillUrl?: string;
  /** GIF animado de 200 px de alto (mobile: el Image de RN no reproduce MP4). */
  gifUrl?: string;
  width?: number;
  height?: number;
}

/** Lo que manda el cliente para un GIF: el id que le devolvió /gifs/*. */
export interface GifRef {
  id: string;
}

// Los ids de GIPHY son alfanuméricos (ej. "3o7TKSjRrfIPjeiVyM").
const GIPHY_ID_RE = /^[A-Za-z0-9]{1,64}$/;

/** Mismas reglas que discordia-media para el purpose "attachment" (config.py). */
export const ATTACHMENT_TYPES: readonly string[] = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'application/zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'video/mp4',
  'video/webm',
  'video/quicktime',
];
/**
 * Tope duro: 50 MB, el máximo de Premium. El límite según el plan (10 MB, o 50 MB con
 * Premium) lo aplica media al firmar la subida: la URL firmada incluye el Content-Length
 * declarado, así que el tamaño real que se ve acá es el que media autorizó.
 */
export const ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
export const ATTACHMENT_MAX_COUNT = 10;
export const ATTACHMENT_NAME_MAX_LENGTH = 255;

/** Un adjunto inválido. La capa HTTP lo responde con su status y código. */
export class AttachmentError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AttachmentError';
  }
}

/** Lo que manda el cliente: la URL que le devolvió media y el nombre del archivo. */
interface AttachmentRef {
  url: string;
  name: string;
  objectKey: string;
}

// media arma las keys como "attachment/<uuid4>.<subtipo>" (storage.build_object_key).
const OBJECT_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9.+-]{1,20}$/;

const invalid = (message: string) => new AttachmentError(400, 'invalid_attachments', message);

/** Saca separadores de ruta y caracteres de control; recorta espacios. */
export const sanitizeAttachmentName = (name: string): string =>
  // eslint-disable-next-line no-control-regex
  name.replace(/[\u0000-\u001f\u007f/\\]/g, '').trim();

/** Valida la forma de `attachments` (sin red). Ausente o null = sin adjuntos. */
export const parseAttachmentRefs = (raw: unknown): AttachmentRef[] => {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid('attachments must be an array');
  if (raw.length > ATTACHMENT_MAX_COUNT) {
    throw invalid(`a message can have at most ${ATTACHMENT_MAX_COUNT} attachments`);
  }
  const base = config.mediaPublicBaseUrl;
  if (raw.length > 0 && !base) {
    throw new AttachmentError(503, 'attachments_unavailable', 'attachments are not configured');
  }
  const prefix = `${base}/attachment/`;
  const seen = new Set<string>();
  return raw.map((item: unknown) => {
    if (typeof item !== 'object' || item === null) throw invalid('each attachment must be an object');
    const { url, name } = item as { url?: unknown; name?: unknown };
    if (typeof url !== 'string' || !url.startsWith(prefix)) {
      throw invalid('attachment url must be a discordia-media attachment url');
    }
    const objectName = url.slice(prefix.length);
    if (!OBJECT_NAME_RE.test(objectName)) {
      throw invalid('attachment url must be a discordia-media attachment url');
    }
    if (seen.has(url)) throw invalid('the same file cannot be attached twice');
    seen.add(url);
    const cleanName = typeof name === 'string' ? sanitizeAttachmentName(name) : '';
    if (cleanName.length < 1 || cleanName.length > ATTACHMENT_NAME_MAX_LENGTH) {
      throw invalid(`attachment name must have 1 to ${ATTACHMENT_NAME_MAX_LENGTH} characters`);
    }
    return { url, name: cleanName, objectKey: `attachment/${objectName}` };
  });
};

const megabytes = (bytes: number) => Math.floor(bytes / (1024 * 1024));

/**
 * Valida los adjuntos contra el storage real: que el archivo exista y que su
 * tipo y tamaño (los de media, no los que declara el cliente) cumplan las reglas.
 * CA2: formato no soportado → 422. CA3: archivo demasiado grande → 422.
 */
export const resolveAttachments = async (raw: unknown): Promise<MessageAttachment[]> => {
  const refs = parseAttachmentRefs(raw);
  return Promise.all(
    refs.map(async (ref) => {
      let found;
      try {
        found = await getMediaObject(ref.objectKey);
      } catch (error) {
        if (error instanceof MediaUnavailableError) {
          throw new AttachmentError(503, 'media_unavailable', 'cannot validate attachments right now');
        }
        throw error;
      }
      if (!found) {
        throw new AttachmentError(400, 'attachment_not_found', `"${ref.name}" was not uploaded`);
      }
      if (!ATTACHMENT_TYPES.includes(found.contentType)) {
        throw new AttachmentError(
          422,
          'unsupported_attachment_type',
          `"${ref.name}" has an unsupported format. Allowed: JPG, PNG, WebP, GIF, PDF, TXT, ZIP, DOCX, XLSX, MP4, WebM and MOV`,
        );
      }
      if (found.sizeBytes > ATTACHMENT_MAX_BYTES) {
        throw new AttachmentError(
          422,
          'attachment_too_large',
          `"${ref.name}" exceeds the maximum of ${megabytes(ATTACHMENT_MAX_BYTES)} MB`,
        );
      }
      return { url: ref.url, name: ref.name, contentType: found.contentType, sizeBytes: found.sizeBytes };
    }),
  );
};

/**
 * Valida la forma de `gif` (sin red). Ausente o null = sin GIF. Un GIF va solo:
 * no se combina con archivos (el llamador valida que no haya encuesta).
 */
export const parseGifRef = (raw: unknown, attachmentCount: number): GifRef | null => {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new AttachmentError(400, 'invalid_gif', 'gif must be an object');
  const { id } = raw as { id?: unknown };
  if (typeof id !== 'string' || !GIPHY_ID_RE.test(id)) {
    throw new AttachmentError(400, 'invalid_gif', 'gif id must be a GIPHY id');
  }
  if (attachmentCount > 0) {
    throw new AttachmentError(400, 'invalid_gif', 'a gif cannot be sent with attachments');
  }
  return { id };
};

/**
 * Resuelve el GIF contra GIPHY: las URLs y medidas salen de GIPHY, no del
 * cliente (así nadie manda una URL cualquiera como si fuera un GIF).
 */
export const resolveGif = async (ref: GifRef): Promise<MessageAttachment> => {
  let gif;
  try {
    gif = await getGif(ref.id);
  } catch (error) {
    if (error instanceof GiphyUnavailableError) {
      throw new AttachmentError(503, error.code, 'cannot validate the gif right now');
    }
    throw error;
  }
  if (!gif) throw new AttachmentError(400, 'gif_not_found', 'the gif does not exist or is not allowed');
  return {
    kind: 'gif',
    provider: 'giphy',
    providerId: gif.id,
    url: gif.url,
    name: gif.title,
    contentType: 'video/mp4',
    sizeBytes: gif.sizeBytes,
    stillUrl: gif.stillUrl,
    gifUrl: gif.gifUrl,
    width: gif.width,
    height: gif.height,
  };
};

/**
 * Valor de la columna `attachments` (JSON). Sin adjuntos va `unset`: no deja
 * tombstone en Cassandra, igual que reply_to_message_id.
 */
export const attachmentsColumn = (attachments: readonly MessageAttachment[]): string | typeof types.unset =>
  attachments.length > 0 ? JSON.stringify(attachments) : types.unset;

/** Lee la columna `attachments`. Filas viejas (null) o JSON corrupto → []. */
export const attachmentsFromColumn = (value: unknown): MessageAttachment[] => {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as MessageAttachment[]) : [];
  } catch {
    return [];
  }
};

/** Key del storage de un adjunto guardado (para borrar el archivo). */
export const objectKeyForAttachment = (attachment: MessageAttachment): string | null => {
  const base = config.mediaPublicBaseUrl;
  if (!base || !attachment.url.startsWith(`${base}/`)) return null;
  return attachment.url.slice(base.length + 1);
};

/** Texto válido de un mensaje: hasta 2000 caracteres, y no vacío si no hay adjuntos. */
export const isValidMessageContent = (content: unknown, attachmentCount: number): content is string =>
  typeof content === 'string' &&
  content.length <= 2000 &&
  (content.length >= 1 || attachmentCount > 0);
