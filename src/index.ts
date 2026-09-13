import http from 'node:http';

import { config } from './config/index.js';
import { loggerFor } from './logging/logger.js';

const logger = loggerFor('bootstrap');

const bootstrapServer = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('ok');
});

bootstrapServer.listen(config.port, () => {
  logger.info(
    {
      nodeEnv: config.nodeEnv,
      port: config.port,
      healthPort: config.healthPort,
      keepalive: 'temporary placeholder until api skeleton',
    },
    'discordia-messaging listening',
  );
});

const shutdown = (signal: NodeJS.Signals): void => {
  logger.info({ signal }, 'shutting down');
  bootstrapServer.close(() => process.exit(0));
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);