import { config } from '../config/index.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('media');
const TIMEOUT_MS = 3000;

/** Lo que media sabe de un archivo ya subido (GET /media/objects/{key}). */
export interface MediaObject {
  objectKey: string;
  sizeBytes: number;
  contentType: string;
}

/** media no respondió o respondió algo inesperado: el envío no se puede validar. */
export class MediaUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaUnavailableError';
  }
}

const objectUrl = (objectKey: string): URL =>
  new URL(`/media/objects/${objectKey}`, config.mediaServiceUrl);

/** Tamaño y tipo reales del archivo, o null si no existe en el storage. */
export const getMediaObject = async (objectKey: string): Promise<MediaObject | null> => {
  let response: Response;
  try {
    response = await fetch(objectUrl(objectKey), { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new MediaUnavailableError(`media lookup failed: ${(error as Error).message}`);
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new MediaUnavailableError(`media returned ${response.status}`);
  const body = (await response.json()) as Record<string, unknown>;
  if (typeof body.size_bytes !== 'number' || typeof body.content_type !== 'string') {
    throw new MediaUnavailableError('invalid media response');
  }
  return { objectKey, sizeBytes: body.size_bytes, contentType: body.content_type };
};

/**
 * Borra los archivos de los adjuntos de un mensaje eliminado. Best effort: el
 * mensaje ya quedó borrado (fuente de verdad), un archivo que no se pudo borrar
 * solo queda huérfano en el bucket y se loguea.
 */
export const deleteMediaObjects = async (objectKeys: readonly string[]): Promise<void> => {
  await Promise.all(
    objectKeys.map(async (objectKey) => {
      try {
        const response = await fetch(new URL(`/media/${objectKey}`, config.mediaServiceUrl), {
          method: 'DELETE',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok && response.status !== 404) {
          throw new Error(`media returned ${response.status}`);
        }
      } catch (error) {
        logger.warn({ err: error, objectKey }, 'failed to delete attachment file');
      }
    }),
  );
};

/**
 * Copia un adjunto en el storage (POST /media/copy) y devuelve la key nueva, o
 * null si el original ya no existe. Lo usa el reenvío de mensajes: el reenviado
 * tiene su propia copia, así borrar uno no le saca el archivo al otro.
 */
export const copyMediaObject = async (objectKey: string): Promise<string | null> => {
  let response: Response;
  try {
    response = await fetch(new URL('/media/copy', config.mediaServiceUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ object_key: objectKey }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new MediaUnavailableError(`media copy failed: ${(error as Error).message}`);
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new MediaUnavailableError(`media returned ${response.status}`);
  const body = (await response.json()) as Record<string, unknown>;
  if (typeof body.object_key !== 'string' || !body.object_key.startsWith('attachment/')) {
    throw new MediaUnavailableError('invalid media copy response');
  }
  return body.object_key;
};
