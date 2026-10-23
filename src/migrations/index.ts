import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { Client } from 'cassandra-driver';

import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { loggerFor } from '../logging/logger.js';
import { parseMigrations, runMigrations, splitCqlStatements } from './runner.js';
import type { MigrationReport } from './runner.js';

const logger = loggerFor('migrations');

/** db/ del repo: desde src/migrations (tsx) y desde dist/migrations (imagen). */
const DB_DIR = fileURLToPath(new URL('../../db/', import.meta.url));

/** Lee db/schema.cql y db/migrations/*.cql (si la carpeta no existe, no hay migraciones). */
export const loadSchemaFiles = async (dbDir = DB_DIR) => {
  const schemaCql = await readFile(`${dbDir}schema.cql`, 'utf8');
  let fileNames: string[] = [];
  try {
    fileNames = (await readdir(`${dbDir}migrations`)).filter((name) => name.endsWith('.cql'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const files = await Promise.all(
    fileNames.map(async (fileName) => ({
      fileName,
      cql: await readFile(`${dbDir}migrations/${fileName}`, 'utf8'),
    })),
  );
  return { schemaCql, migrations: parseMigrations(files) };
};

/**
 * `CREATE KEYSPACE` de schema.cql con el nombre configurado
 * (CASSANDRA_KEYSPACE): la replicación sale del schema, el nombre de la config.
 */
export const keyspaceStatement = (schemaCql: string, keyspace: string): string => {
  const statement = splitCqlStatements(schemaCql).find((candidate) =>
    /^CREATE\s+KEYSPACE\b/i.test(candidate),
  );
  if (!statement) throw new Error('db/schema.cql must start with CREATE KEYSPACE IF NOT EXISTS');
  return statement.replace(
    /^(CREATE\s+KEYSPACE\s+(?:IF\s+NOT\s+EXISTS\s+)?)("?)\w+\2/i,
    `$1${keyspace}`,
  );
};

/**
 * Migra el schema de Cassandra antes de levantar HTTP, WS y consumers:
 * keyspace (con el cliente principal, que no tiene keyspace), y después schema
 * base + migraciones pendientes con un cliente atado al keyspace, que se cierra
 * al terminar. Falla (y corta el arranque) si una migración aplicada cambió.
 */
export const migrateCassandra = async (): Promise<MigrationReport> => {
  const { schemaCql, migrations } = await loadSchemaFiles();
  const { keyspace, contactPoints, localDatacenter, port } = config.cassandra;

  await getCassandraClient().execute(keyspaceStatement(schemaCql, keyspace));

  const client = new Client({
    contactPoints: [...contactPoints],
    localDataCenter: localDatacenter,
    protocolOptions: { port },
    keyspace,
  });
  await client.connect();
  try {
    return await runMigrations({ db: client, schemaCql, migrations, logger });
  } finally {
    await client.shutdown();
  }
};
