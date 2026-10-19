import { createClient } from "redis";
import type { RedisClientType } from "redis";

import { config } from "../config/index.js";
import { loggerFor } from "../logging/logger.js";

const logger = loggerFor("redis");

let pubClient: RedisClientType | undefined;
let subClient: RedisClientType | undefined;

/**
 * Conecta un cliente "pub" y, vía pubClient.duplicate(), un cliente "sub"
 * separado — patrón estándar de la librería `redis` para pub/sub, ya que un
 * cliente en modo subscribe no puede ejecutar otros comandos.
 */
export const initRedisClients = async (): Promise<void> => {
  if (pubClient && subClient) {
    return;
  }

  const pub: RedisClientType = createClient({ url: config.redis.url });
  pub.on("error", (err: Error) =>
    logger.error({ err }, "Redis pub client error"),
  );

  const sub: RedisClientType = pub.duplicate();
  sub.on("error", (err: Error) =>
    logger.error({ err }, "Redis sub client error"),
  );

  try {
    await Promise.all([pub.connect(), sub.connect()]);
  } catch (error) {
    logger.error(
      { err: error, url: config.redis.url },
      "failed to connect to Redis",
    );
    throw error;
  }

  pubClient = pub;
  subClient = sub;

  logger.info(
    { url: config.redis.url },
    "connected to Redis (pub + sub clients)",
  );
};

export const getRedisPubClient = (): RedisClientType => {
  if (!pubClient) {
    throw new Error(
      "Redis pub client is not initialized. Call initRedisClients() first.",
    );
  }
  return pubClient;
};

export const getRedisSubClient = (): RedisClientType => {
  if (!subClient) {
    throw new Error(
      "Redis sub client is not initialized. Call initRedisClients() first.",
    );
  }
  return subClient;
};

export const closeRedisClients = async (): Promise<void> => {
  try {
    await Promise.all([pubClient?.close(), subClient?.close()]);
  } catch (error) {
    logger.error({ err: error }, "error closing Redis clients");
  } finally {
    pubClient = undefined;
    subClient = undefined;
  }
};
