import type { Server as HttpServer } from 'node:http';

import { createAdapter } from '@socket.io/redis-adapter';
import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import type { Socket } from 'socket.io';

import { config } from '../config/index.js';
import { isChannelDeleted } from '../data/channels.js';
import { requireMembership } from '../infra/membership.js';
import { getRedisPubClient, getRedisSubClient } from '../infra/redis.js';
import { isTokenRevoked } from '../infra/revocation.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';
import { userRoom } from './rooms.js';
import { registerChannelTyping, registerDirectTyping } from './typing.js';

const logger = loggerFor('ws');

interface AccessTokenPayload {
  sub: string;
  rol: 'user' | 'staff';
  type: 'access' | 'refresh';
  iat?: number;
}

// Se exige el access_token real (el mismo JWT que ya usa para todo lo demas)
// y lo verifica con JWT_SECRET, el mismo secreto que comparte con discordia-gateway y discordia-users.
// Si la firma no es valida, o el JWT es de tipo "refresh" (no deberia
// usarse para autenticar nada mas que /auth/refresh), se rechaza.
const verifyAccessToken = (socket: Socket): { userId: string; issuedAt?: number } | undefined => {
  const token: unknown = socket.handshake.auth?.token;
  if (typeof token !== 'string' || token.length === 0) {
    return undefined;
  }

  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as AccessTokenPayload;
    return payload.type === 'access' && typeof payload.sub === 'string' && UUID_RE.test(payload.sub)
      ? { userId: payload.sub.toLowerCase(), issuedAt: payload.iat } : undefined;
  } catch (error) {
    logger.warn({ err: error, socketId: socket.id }, 'invalid or expired access token in handshake');
    return undefined;
  }
};

const extractChannelId = (socket: Socket): string | undefined => {
  const raw = socket.handshake.query.channelId;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

/**
 * Adjunta un Server de socket.io al http.Server ya creado (el que devuelve
 * app.listen()). Requiere que initRedisClients() ya haya corrido: usa
 * getRedisPubClient()/getRedisSubClient() para el adapter de Redis, que
 * propaga eventos entre instancias del servicio corriendo en paralelo.
 *
 * El cliente indica el canal como query param de la conexión (un socket =
 * un canal, ver discusión de diseño en el PR): io(url, { query: { channelId },
 * auth: { token } }).
 */
export const createSocketServer = (httpServer: HttpServer): Server => {
  if (!config.skipMembershipCheck && !config.serversServiceUrl) {
    logger.warn(
      'SERVERS_SERVICE_URL no está configurada y SKIP_MEMBERSHIP_CHECK es false: ' +
        'Las conexiones de canales van a ser rechazadas hasta que se configure una de las dos',
    );
  }

  const io = new Server(httpServer, {
    adapter: createAdapter(getRedisPubClient(), getRedisSubClient()),
  });

  // 1) Autenticacion: JWT valido y no revocado por un reset de contraseña.
  const authenticate = (socket: Socket, next: (error?: Error) => void) => {
    const identity = verifyAccessToken(socket);
    if (!identity) {
      next(new Error('missing or invalid access token in handshake auth'));
      return;
    }

    isTokenRevoked(identity.userId, identity.issuedAt)
      .then((revoked) => {
        if (revoked) {
          next(new Error('access token has been revoked'));
          return;
        }
        socket.data.authenticatedUserId = identity.userId;
        next();
      })
      .catch((error: unknown) => {
        logger.error({ err: error, userId: identity.userId }, 'revocation check failed');
        next(new Error('revocation check failed'));
      });
  };
  io.use(authenticate);

  // A private inbox is subscribed by identity, never by client-provided IDs.
  // The namespace isolates these rooms from server channels and their consumers.
  const direct = io.of('/direct');
  direct.use(authenticate);
  direct.on('connection', (socket) => {
    const userId = socket.data.authenticatedUserId as string;
    void socket.join(userRoom(userId));
    registerDirectTyping(socket, direct);
    logger.info({ socketId: socket.id, userId }, 'direct inbox connected');
  });

  // 2) Autorizacion: canal valido, no borrado, y el usuario es miembro.
  io.use((socket, next) => {
    const userId = socket.data.authenticatedUserId as string;

    const channelId = extractChannelId(socket);
    if (!channelId) {
      next(new Error('missing channelId in handshake query'));
      return;
    }
    if (!UUID_RE.test(channelId)) {
      next(new Error('invalid channelId format'));
      return;
    }

    isChannelDeleted(channelId)
      .then((deleted) => {
        if (deleted) {
          next(new Error('channel has been deleted'));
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

        requireMembership(userId, channelId)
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
      })
      .catch((error: unknown) => {
        logger.error({ err: error, userId, channelId }, 'channel deletion check failed');
        next(new Error('channel deletion check failed'));
      });
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;
    const channelId = socket.data.channelId as string;

    socket.join(channelId);
    socket.join(userRoom(userId));
    registerChannelTyping(socket);
    logger.info({ socketId: socket.id, userId, channelId }, 'socket connected');

    socket.on('disconnect', (reason) => {
      logger.info({ socketId: socket.id, userId, channelId, reason }, 'socket disconnected');
    });
  });

  logger.info('Socket.IO server attached');

  return io;
};
