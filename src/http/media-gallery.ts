import { Router } from 'express';

import { listServerMedia, MediaGalleryError } from '../data/media-gallery.js';
import { isMediaKind } from '../data/media-gallery-index.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';
import { userIdFromAuthorization } from './access-token.js';

const logger = loggerFor('media-gallery-http');

const ALLOWED_PARAMS = ['serverId', 'kind', 'limit', 'cursor'];

/**
 * GET /messages/media: galería multimedia de un servidor
 * (docs/contracts/media-gallery.contract.md). Va bajo /messages para que el
 * gateway lo enrute a messaging sin cambios.
 */
export function createMediaGalleryRouter(): Router {
  const router = Router();
  router.get('/messages/media', async (req, res) => {
    try {
      const userId = await userIdFromAuthorization(req.header('authorization'));
      if (!userId) {
        throw new MediaGalleryError(401, 'unauthorized', 'a valid access token is required');
      }
      const query = new URL(req.originalUrl, 'http://localhost').searchParams;
      for (const key of query.keys()) {
        if (!ALLOWED_PARAMS.includes(key) || query.getAll(key).length !== 1) {
          throw new MediaGalleryError(400, 'invalid_query', 'query fields must be single values');
        }
      }
      const serverId = query.get('serverId')?.toLowerCase();
      const kind = query.get('kind');
      const limit = query.get('limit') ?? '50';
      if (
        !serverId ||
        !UUID_RE.test(serverId) ||
        !isMediaKind(kind) ||
        !/^\d+$/.test(limit) ||
        Number(limit) < 10 ||
        Number(limit) > 100 ||
        (query.has('cursor') && !query.get('cursor'))
      ) {
        throw new MediaGalleryError(
          400,
          'invalid_query',
          'provide a serverId, a kind (image, video or file) and a limit from 10 to 100',
        );
      }
      const page = await listServerMedia(
        { serverId, kind, limit: Number(limit), cursor: query.get('cursor') ?? undefined },
        userId,
      );
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(page);
    } catch (error) {
      if (error instanceof MediaGalleryError) {
        res.status(error.status).json({ error: { code: error.code, message: error.message } });
        return;
      }
      logger.error({ err: error }, 'media gallery failed');
      res.status(503).json({
        error: { code: 'media_gallery_unavailable', message: 'the media gallery is unavailable' },
      });
    }
  });
  return router;
}
