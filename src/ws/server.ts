import type { Server as HttpServer } from 'node:http';

import { createAdapter } from '@socket.io/redis-adapter';
import { Server } from 'socket.io';

import { getRedisPubClient, getRedisSubClient } from '../infra/redis.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('ws');

/**
 * Adjunta un Server de socket.io al http.Server ya creado (el que devuelve
 * app.listen()). Requiere que initRedisClients() ya haya corrido: usa
 * getRedisPubClient()/getRedisSubClient() para el adapter de Redis, que
 * propaga eventos entre instancias del servicio corriendo en paralelo.
 */
export const createSocketServer = (httpServer: HttpServer): Server => {
  const io = new Server(httpServer, {
    adapter: createAdapter(getRedisPubClient(), getRedisSubClient()),
  });

  io.on('connection', (socket) => {
    logger.info({ socketId: socket.id }, 'socket connected');

    socket.on('disconnect', (reason) => {
      logger.info({ socketId: socket.id, reason }, 'socket disconnected');
    });
  });

  logger.info('Socket.IO server attached');

  return io;
};
