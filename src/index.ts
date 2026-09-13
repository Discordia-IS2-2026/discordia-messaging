import { config } from './config/index.js';
import { loggerFor } from './logging/logger.js';

const logger = loggerFor('bootstrap');

logger.info(
  {
    nodeEnv: config.nodeEnv,
    port: config.port,
    healthPort: config.healthPort,
  },
  'discordia-messaging starting',
);