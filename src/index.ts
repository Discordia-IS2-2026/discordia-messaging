import pino from 'pino';

import { config } from './config/index.js';

const logger = pino({
  level: config.logLevel,
});

logger.info(
  {
    nodeEnv: config.nodeEnv,
    port: config.port,
    healthPort: config.healthPort,
  },
  'discordia-messaging starting',
);