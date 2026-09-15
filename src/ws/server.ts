import type { Server as HttpServer } from 'node:http';

import { createAdapter } from '@socket.io/redis-adapter';
import { Server } from 'socket.io';
import type { Socket } from 'socket.io';

import { config } from '../config/index.js';
import { getRedisPubClient, getRedisSubClient } from '../infra/redis.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('ws');

// TODO(duo-1/JWT): placeholder de autenticación, mismo criterio que
// src/http/server.ts. Reemplazar por el userId derivado de un JWT
// verificado cuando esa integración esté lista.
const extractUserId = (socket: Socket): string | undefined => {
  const userId: unknown = socket.handshake.auth?.userId;
  return typeof userId === 'string' && userId.length > 0 ? userId : undefined;
};

const extractChannelId = (socket: Socket): string | undefined => {
  const raw = socket.handshake.query.channelId;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

/**
 * GET /internal/channels/{channelId}/membership?userId={userId} en
 * discordia-servers (docs/contracts/mensajeria.contract.md). 200 {allowed:true}
 * → true; 403 → false; cualquier otra respuesta/timeout/error de red → throw
 * (fail-closed: la conexión se rechaza).
 */
const checkMembership = async (userId: string, channelId: string): Promise<boolean> => {
  if (!config.serversServiceUrl) {
    throw new Error('SERVERS_SERVICE_URL is not configured');
  }

  const url =
    `${config.serversServiceUrl}/internal/channels/${encodeURIComponent(channelId)}` +
    `/membership?userId=${encodeURIComponent(userId)}`;

  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });

  if (response.status === 403) {
    return false;
  }
  if (response.status !== 200) {
    throw new Error(`unexpected check-membership response: ${response.status}`);
  }

  const body = (await response.json()) as { allowed?: unknown };
  return body.allowed === true;
};

/**
 * Adjunta un Server de socket.io al http.Server ya creado (el que devuelve
 * app.listen()). Requiere que initRedisClients() ya haya corrido: usa
 * getRedisPubClient()/getRedisSubClient() para el adapter de Redis, que
 * propaga eventos entre instancias del servicio corriendo en paralelo.
 *
 * El cliente indica el canal como query param de la conexión (un socket =
 * un canal, ver discusión de diseño en el PR): io(url, { query: { channelId },
 * auth: { userId } }).
 */
export const createSocketServer = (httpServer: HttpServer): Server => {
  if (!config.skipMembershipCheck && !config.serversServiceUrl) {
    logger.warn(
      'SERVERS_SERVICE_URL no está configurada y SKIP_MEMBERSHIP_CHECK es false: ' +
        'TODAS las conexiones WebSocket van a ser rechazadas hasta que se configure una de las dos',
    );
  }

  const io = new Server(httpServer, {
    adapter: createAdapter(getRedisPubClient(), getRedisSubClient()),
  });

  io.use((socket, next) => {
    const userId = extractUserId(socket);
    if (!userId) {
      next(new Error('missing userId in handshake auth'));
      return;
    }

    const channelId = extractChannelId(socket);
    if (!channelId) {
      next(new Error('missing channelId in handshake query'));
      return;
    }

    if (config.skipMembershipCheck) {
      logger.warn(
        { userId, channelId, socketId: socket.id },
        'membership check skipped — dev mode',
      );
      socket.data.userId = userId;
      socket.data.channelId = channelId;
      next();
      return;
    }

    checkMembership(userId, channelId)
      .then((allowed) => {
        if (!allowed) {
          next(new Error(`user ${userId} does not have access to channel ${channelId}`));
          return;
        }
        socket.data.userId = userId;
        socket.data.channelId = channelId;
        next();
      })
      .catch((error: unknown) => {
        logger.error({ err: error, userId, channelId }, 'membership check failed');
        next(new Error('membership check failed'));
      });
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;
    const channelId = socket.data.channelId as string;

    socket.join(channelId);
    logger.info({ socketId: socket.id, userId, channelId }, 'socket connected');

    socket.on('disconnect', (reason) => {
      logger.info({ socketId: socket.id, userId, channelId, reason }, 'socket disconnected');
    });
  });

  logger.info('Socket.IO server attached');

  return io;
};
