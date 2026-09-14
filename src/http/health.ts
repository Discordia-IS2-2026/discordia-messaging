import http from 'node:http';

import { getCassandraClient } from '../infra/cassandra.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('health');

const sendJson = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/**
 * Server HTTP mínimo (sin Express) para probes de infraestructura, separado
 * del puerto público de la API (config.healthPort vs config.port).
 */
export const createHealthServer = (): http.Server =>
  http.createServer((req, res) => {
    const path = req.url?.split('?')[0];

    if (req.method === 'GET' && path === '/livez') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (req.method === 'GET' && path === '/readyz') {
      try {
        const client = getCassandraClient();
        const connectedHosts = client.getState().getConnectedHosts().length;
        if (connectedHosts > 0) {
          sendJson(res, 200, { status: 'ok', connectedHosts });
        } else {
          sendJson(res, 503, { status: 'unavailable', reason: 'no connected Cassandra hosts' });
        }
      } catch (error) {
        logger.warn({ err: error }, 'readyz: cassandra client not initialized');
        sendJson(res, 503, { status: 'unavailable', reason: 'cassandra client not initialized' });
      }
      return;
    }

    sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } });
  });
