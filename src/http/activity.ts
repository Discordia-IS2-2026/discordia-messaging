import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { getActivityMessages, type ActivityMessagesInput } from '../data/activity.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';

const logger = loggerFor('activity-http');
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const parseInput = (value: unknown): ActivityMessagesInput | null => {
  if (!value || typeof value !== 'object') return null;
  const body = value as Record<string, unknown>;
  if (
    typeof body.serverId !== 'string' || !UUID_RE.test(body.serverId) ||
    (body.includeArchive !== undefined && typeof body.includeArchive !== 'boolean') ||
    !Array.isArray(body.channelIds) || body.channelIds.length > 500 ||
    !body.channelIds.every((id) => typeof id === 'string' && UUID_RE.test(id)) ||
    typeof body.from !== 'string' || !ISO_UTC.test(body.from) ||
    typeof body.to !== 'string' || !ISO_UTC.test(body.to)
  ) return null;
  const from = new Date(body.from);
  const to = new Date(body.to);
  if (
    !Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) ||
    from.toISOString().slice(0, 19) !== body.from.slice(0, 19) ||
    to.toISOString().slice(0, 19) !== body.to.slice(0, 19) ||
    from >= to ||
    (new Date(to.getTime() - 1).getUTCFullYear() - from.getUTCFullYear()) * 12 +
      new Date(to.getTime() - 1).getUTCMonth() - from.getUTCMonth() >= 36
  ) return null;
  return {
    serverId: body.serverId,
    includeArchive: body.includeArchive !== false,
    channelIds: [...new Set(body.channelIds as string[])], from, to,
  };
};

export function createActivityRouter(
  count: typeof getActivityMessages = getActivityMessages,
): Router {
  const router = Router();
  router.post('/internal/activity-messages', async (req, res) => {
    const token = process.env.ACTIVITY_SERVICE_TOKEN;
    const provided = req.header('x-internal-token');
    if (!token || !provided || Buffer.byteLength(provided) !== Buffer.byteLength(token) ||
      !timingSafeEqual(Buffer.from(provided), Buffer.from(token))) {
      res.status(401).json({ error: { code: 'unauthorized', message: 'internal token required' } });
      return;
    }
    const input = parseInput(req.body);
    if (!input) {
      res.status(400).json({ error: { code: 'invalid_input', message: 'invalid activity query' } });
      return;
    }
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await count(input));
    } catch (error) {
      logger.error({ err: error }, 'activity query failed');
      res.status(503).json({ error: { code: 'unavailable', message: 'activity is unavailable' } });
    }
  });
  return router;
}
