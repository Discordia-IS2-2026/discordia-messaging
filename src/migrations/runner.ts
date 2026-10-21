import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleepFor } from 'node:timers/promises';

import type { Logger } from 'pino';

/**
 * Lo único que el runner necesita del driver: ejecutar una sentencia (con
 * parámetros) dentro del keyspace del servicio. En producción es un Client de
 * cassandra-driver conectado con `keyspace`; en los tests, un falso.
 */
export interface CqlExecutor {
  execute(
    query: string,
    params?: unknown[],
    options?: { prepare?: boolean },
  ): Promise<{ rows: Array<Record<string, unknown>>; wasApplied?: () => boolean }>;
}

/** Una migración de db/migrations: NNNN_nombre.cql. */
export interface Migration {
  /** El número del archivo ("0001"): es la clave en schema_migrations. */
  version: string;
  name: string;
  cql: string;
}

export interface RunMigrationsOptions {
  db: CqlExecutor;
  /** db/schema.cql: baseline idempotente (CREATE ... IF NOT EXISTS). */
  schemaCql: string;
  migrations: readonly Migration[];
  logger: Logger;
  /** Identifica a esta instancia en el lock (default: un UUID nuevo). */
  owner?: string;
  /** Vida del lock: si la instancia que lo tiene muere, se libera solo. */
  lockTtlSeconds?: number;
  /** Cuánto esperar el lock antes de rendirse. */
  lockTimeoutMs?: number;
  lockPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface MigrationReport {
  applied: string[];
  skipped: string[];
}

export class MigrationChecksumError extends Error {
  constructor(
    public readonly version: string,
    public readonly expected: string,
    public readonly actual: string,
  ) {
    super(
      `migration ${version} was already applied with a different checksum: ` +
        'an applied migration must never be edited; add a new migration instead',
    );
    this.name = 'MigrationChecksumError';
  }
}

export class MigrationLockTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`could not acquire the schema migrations lock within ${timeoutMs} ms`);
    this.name = 'MigrationLockTimeoutError';
  }
}

const LOCK_NAME = 'schema_migrations';
const DEFAULT_LOCK_TTL_SECONDS = 120;
const DEFAULT_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LOCK_POLL_MS = 2000;

/** Tablas de control, idempotentes. Van antes del lock (que vive en una de ellas). */
export const CONTROL_TABLES = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    applied_at timestamp,
    checksum text
  )`,
  `CREATE TABLE IF NOT EXISTS schema_migrations_lock (
    name text PRIMARY KEY,
    owner text,
    acquired_at timestamp
  )`,
] as const;

/**
 * Parte un archivo CQL en sentencias: corta en `;` fuera de strings y saca
 * comentarios (`--`, `//`, `/* *\/`). Sentencias vacías se descartan.
 */
export const splitCqlStatements = (cql: string): string[] => {
  const statements: string[] = [];
  let current = '';
  let index = 0;
  while (index < cql.length) {
    const char = cql[index]!;
    const next = cql[index + 1];
    if (char === "'") {
      // String: hasta la comilla de cierre ('' es una comilla escapada).
      let end = index + 1;
      while (end < cql.length) {
        if (cql[end] === "'" && cql[end + 1] === "'") end += 2;
        else if (cql[end] === "'") break;
        else end += 1;
      }
      current += cql.slice(index, end + 1);
      index = end + 1;
    } else if ((char === '-' && next === '-') || (char === '/' && next === '/')) {
      const end = cql.indexOf('\n', index);
      index = end === -1 ? cql.length : end;
    } else if (char === '/' && next === '*') {
      const end = cql.indexOf('*/', index + 2);
      index = end === -1 ? cql.length : end + 2;
    } else if (char === ';') {
      statements.push(current);
      current = '';
      index += 1;
    } else {
      current += char;
      index += 1;
    }
  }
  statements.push(current);
  return statements.map((statement) => statement.trim()).filter(Boolean);
};

/**
 * Checksum del contenido: CRLF y espacios al final no cuentan, así un cambio de
 * fin de línea (git en Windows) no se confunde con una migración editada.
 */
export const checksumOf = (cql: string): string =>
  createHash('sha256')
    .update(
      cql
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n')
        .trim(),
    )
    .digest('hex');

const MIGRATION_FILE = /^(\d{4})_([a-z0-9_]+)\.cql$/;

/** Ordena y valida los archivos de db/migrations. Nombres inválidos o repetidos fallan. */
export const parseMigrations = (
  files: ReadonlyArray<{ fileName: string; cql: string }>,
): Migration[] => {
  const migrations = files.map(({ fileName, cql }) => {
    const match = MIGRATION_FILE.exec(fileName);
    if (!match) {
      throw new Error(`invalid migration file name "${fileName}": expected NNNN_name.cql`);
    }
    return { version: match[1]!, name: match[2]!, cql };
  });
  migrations.sort((a, b) => a.version.localeCompare(b.version));
  for (let i = 1; i < migrations.length; i += 1) {
    if (migrations[i]!.version === migrations[i - 1]!.version) {
      throw new Error(`duplicated migration version ${migrations[i]!.version}`);
    }
  }
  return migrations;
};

/**
 * `ALTER TABLE x ADD ...` contra una columna que ya existe: ya está aplicado.
 * Cassandra 4.x responde "... conflicts with an existing column" y 5.x
 * "Column with name 'x' already exists".
 */
const EXISTING_COLUMN = /conflicts with an existing column|column with name '?[\w"]+'? already exists/i;
const isExistingColumn = (statement: string, error: unknown): boolean =>
  /^ALTER\s+TABLE\s+\S+\s+ADD\b/i.test(statement) &&
  error instanceof Error &&
  EXISTING_COLUMN.test(error.message);

/**
 * Sentencias del schema base, sin `CREATE KEYSPACE` ni `USE`: el keyspace lo
 * crea el arranque (con el nombre configurado) y el executor ya está en él.
 */
export const baselineStatements = (schemaCql: string): string[] =>
  splitCqlStatements(schemaCql).filter(
    (statement) => !/^(CREATE\s+KEYSPACE|USE)\b/i.test(statement),
  );

/**
 * Aplica el schema base y las migraciones pendientes, en orden, bajo un lock
 * de Cassandra (INSERT ... IF NOT EXISTS USING TTL) para que dos instancias no
 * migren a la vez. Una migración aplicada cuyo checksum cambió corta el
 * arranque. El keyspace tiene que existir (ver migrateCassandra).
 */
export const runMigrations = async ({
  db,
  schemaCql,
  migrations,
  logger,
  owner = randomUUID(),
  lockTtlSeconds = DEFAULT_LOCK_TTL_SECONDS,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  lockPollMs = DEFAULT_LOCK_POLL_MS,
  sleep = (ms) => sleepFor(ms),
}: RunMigrationsOptions): Promise<MigrationReport> => {
  for (const statement of CONTROL_TABLES) await db.execute(statement);

  await acquireLock({ db, owner, lockTtlSeconds, lockTimeoutMs, lockPollMs, sleep, logger });
  try {
    for (const statement of baselineStatements(schemaCql)) await db.execute(statement);
    logger.info('baseline schema applied');

    const appliedRows = (await db.execute('SELECT version, checksum FROM schema_migrations')).rows;
    const applied = new Map(
      appliedRows.map((row) => [String(row.version), String(row.checksum)] as const),
    );

    const report: MigrationReport = { applied: [], skipped: [] };
    for (const migration of migrations) {
      const checksum = checksumOf(migration.cql);
      const storedChecksum = applied.get(migration.version);
      if (storedChecksum !== undefined) {
        if (storedChecksum !== checksum) {
          const error = new MigrationChecksumError(migration.version, storedChecksum, checksum);
          logger.error(
            { version: migration.version, name: migration.name, expected: storedChecksum, actual: checksum },
            error.message,
          );
          throw error;
        }
        report.skipped.push(migration.version);
        logger.debug({ version: migration.version, name: migration.name }, 'migration already applied');
        continue;
      }

      for (const statement of splitCqlStatements(migration.cql)) {
        try {
          await db.execute(statement);
        } catch (error) {
          if (!isExistingColumn(statement, error)) throw error;
          logger.warn(
            { version: migration.version, statement },
            'column already exists; treating the statement as applied',
          );
        }
      }
      await db.execute(
        'INSERT INTO schema_migrations (version, applied_at, checksum) VALUES (?, ?, ?)',
        [migration.version, new Date(), checksum],
        { prepare: true },
      );
      report.applied.push(migration.version);
      logger.info({ version: migration.version, name: migration.name }, 'migration applied');
    }

    logger.info(
      { applied: report.applied, skipped: report.skipped },
      report.applied.length > 0 ? 'cassandra migrations applied' : 'cassandra schema up to date',
    );
    return report;
  } finally {
    await releaseLock(db, owner, logger);
  }
};

const acquireLock = async ({
  db,
  owner,
  lockTtlSeconds,
  lockTimeoutMs,
  lockPollMs,
  sleep,
  logger,
}: {
  db: CqlExecutor;
  owner: string;
  lockTtlSeconds: number;
  lockTimeoutMs: number;
  lockPollMs: number;
  sleep: (ms: number) => Promise<void>;
  logger: Logger;
}): Promise<void> => {
  let waited = 0;
  for (;;) {
    const result = await db.execute(
      `INSERT INTO schema_migrations_lock (name, owner, acquired_at) VALUES (?, ?, ?)
       IF NOT EXISTS USING TTL ${Math.trunc(lockTtlSeconds)}`,
      [LOCK_NAME, owner, new Date()],
      { prepare: true },
    );
    if (result.wasApplied?.() ?? true) return;
    if (waited >= lockTimeoutMs) throw new MigrationLockTimeoutError(lockTimeoutMs);
    if (waited === 0) logger.info('another instance is migrating the schema; waiting for its lock');
    await sleep(lockPollMs);
    waited += lockPollMs;
  }
};

const releaseLock = async (db: CqlExecutor, owner: string, logger: Logger): Promise<void> => {
  try {
    await db.execute('DELETE FROM schema_migrations_lock WHERE name = ? IF owner = ?', [LOCK_NAME, owner], {
      prepare: true,
    });
  } catch (error) {
    // Si no se pudo borrar, el TTL lo libera igual.
    logger.warn({ err: error }, 'could not release the schema migrations lock; it expires by TTL');
  }
};
