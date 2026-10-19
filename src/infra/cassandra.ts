import { Client } from "cassandra-driver";

import { config } from "../config/index.js";
import { loggerFor } from "../logging/logger.js";

const logger = loggerFor("cassandra");

let client: Client | undefined;

/**
 * Connects to Cassandra using the configured contact points and stores the
 * client instance for later use via getCassandraClient(). Safe to call once
 * during service bootstrap; calling it again returns the existing client
 * without reconnecting.
 */
export const initCassandraClient = async (): Promise<Client> => {
  if (client) {
    return client;
  }

  const instance = new Client({
    contactPoints: [...config.cassandra.contactPoints],
    localDataCenter: config.cassandra.localDatacenter,
    protocolOptions: { port: config.cassandra.port },
  });

  try {
    await instance.connect();
  } catch (error) {
    logger.error(
      { err: error, contactPoints: config.cassandra.contactPoints },
      "failed to connect to Cassandra",
    );
    throw error;
  }

  logger.info(
    {
      contactPoints: config.cassandra.contactPoints,
      port: config.cassandra.port,
    },
    "connected to Cassandra",
  );

  client = instance;
  return client;
};

/**
 * Returns the already-connected Cassandra client. Throws if
 * initCassandraClient() hasn't run yet, so misuse fails loudly at the call
 * site instead of silently reconnecting.
 */
export const getCassandraClient = (): Client => {
  if (!client) {
    throw new Error(
      "Cassandra client is not initialized. Call initCassandraClient() first.",
    );
  }
  return client;
};
