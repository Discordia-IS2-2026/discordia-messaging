import { Router } from 'express';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import { config } from '../config/index.js';
import { GiphyUnavailableError, searchGifs, trendingGifs } from '../infra/giphy.js';
import { isTokenRevoked } from '../infra/revocation.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';

const logger = loggerFor('gifs-http');

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 50;
/** GIPHY no pagina más allá de este offset. */
const MAX_OFFSET = 4999;
const MAX_QUERY_LENGTH = 50;

class GifsError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Solo usuarios logueados: la cuota de GIPHY es de la app. */
const authenticate = async (req: Request): Promise<void> => {
  const authorization = req.header('authorization');
  try {
    if (!authorization?.startsWith('Bearer ')) throw new Error();
    const payload = jwt.verify(authorization.slice(7), config.jwtSecret, { algorithms: ['HS256'] });
    if (
      typeof payload === 'string' ||
      payload.type !== 'access' ||
      typeof payload.sub !== 'string' ||
      !UUID_RE.test(payload.sub) ||
      (await isTokenRevoked(payload.sub, payload.iat))
    ) {
      throw new Error();
    }
  } catch {
    throw new GifsError(401, 'unauthorized', 'a valid access token is required');
  }
};

const singleParam = (query: URLSearchParams, key: string): string | undefined => {
  const values = query.getAll(key);
  if (values.length > 1) throw new GifsError(400, 'invalid_query', `${key} must be a single value`);
  return values[0];
};

const intParam = (query: URLSearchParams, key: string, fallback: number, min: number, max: number): number => {
  const raw = singleParam(query, key);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new GifsError(400, 'invalid_query', `${key} must be an integer between ${min} and ${max}`);
  }
  return Number(raw);
};

const pageParams = (req: Request) => {
  const query = new URL(req.originalUrl, 'http://localhost').searchParams;
  return {
    query,
    limit: intParam(query, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT),
    offset: intParam(query, 'offset', 0, 0, MAX_OFFSET),
  };
};

const handle =
  (run: (req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      await authenticate(req);
      const page = await run(req);
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.json(page);
    } catch (error) {
      if (error instanceof GifsError) {
        res.status(error.status).json({ error: { code: error.code, message: error.message } });
        return;
      }
      if (error instanceof GiphyUnavailableError) {
        res.status(503).json({ error: { code: error.code, message: error.message } });
        return;
      }
      logger.error({ err: error }, 'gif lookup failed');
      res.status(503).json({ error: { code: 'giphy_unavailable', message: 'cannot reach GIPHY right now' } });
    }
  };

/** Búsqueda de GIFs para el picker (ver "GIFs" en mensajeria.contract.md). */
export function createGifsRouter(): Router {
  const router = Router();

  router.get(
    '/gifs/search',
    handle(async (req) => {
      const { query, limit, offset } = pageParams(req);
      const q = singleParam(query, 'q')?.trim() ?? '';
      if (q.length < 1 || q.length > MAX_QUERY_LENGTH) {
        throw new GifsError(400, 'invalid_query', `q must have 1 to ${MAX_QUERY_LENGTH} characters`);
      }
      return searchGifs(q, limit, offset);
    }),
  );

  router.get(
    '/gifs/trending',
    handle(async (req) => {
      const { limit, offset } = pageParams(req);
      return trendingGifs(limit, offset);
    }),
  );

  return router;
}
