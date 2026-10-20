import { types } from 'cassandra-driver';
import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';

// Read and write with quorum so a completed block applies to subsequent sends.
const options = { prepare: true, consistency: types.consistencies.localQuorum };
const table = `${config.cassandra.keyspace}.direct_blocks`;

export const isDirectBlocked = async (blockerId: string, blockedId: string): Promise<boolean> => {
  const result = await getCassandraClient().execute(
    `SELECT blocked_id FROM ${table} WHERE blocker_id = ? AND blocked_id = ?`,
    [blockerId, blockedId], options,
  );
  return result.first() !== null;
};

export const setDirectBlock = async (blockerId: string, blockedId: string, blocked: boolean): Promise<void> => {
  await getCassandraClient().execute(
    blocked
      ? `INSERT INTO ${table} (blocker_id, blocked_id) VALUES (?, ?)`
      : `DELETE FROM ${table} WHERE blocker_id = ? AND blocked_id = ?`,
    [blockerId, blockedId], options,
  );
};
