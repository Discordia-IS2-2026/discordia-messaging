import { describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';

import { keyspaceStatement, loadSchemaFiles } from './index.js';
import {
  MigrationChecksumError,
  MigrationLockTimeoutError,
  baselineStatements,
  checksumOf,
  parseMigrations,
  runMigrations,
  splitCqlStatements,
} from './runner.js';
import type { CqlExecutor, Migration } from './runner.js';

const silentLogger = () => {
  const entries: Array<[string, unknown, string?]> = [];
  const log = (level: string) => (context: unknown, message?: string) => entries.push([level, context, message]);
  const logger = { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') } as unknown as Logger;
  return { logger, entries };
};

/**
 * Cassandra falso: guarda schema_migrations y el lock en memoria, registra
 * cada sentencia y deja fallar las que matcheen `failures`.
 */
const fakeCassandra = ({
  applied = {} as Record<string, string>,
  failures = [] as Array<[RegExp, string]>,
  lockBusyTimes = 0,
} = {}) => {
  const executed: string[] = [];
  const migrations = new Map(Object.entries(applied));
  let lockOwner: string | null = null;
  let busy = lockBusyTimes;
  const db: CqlExecutor = {
    execute: vi.fn(async (query: string, params: unknown[] = []) => {
      const statement = query.replace(/\s+/g, ' ').trim();
      executed.push(statement);
      const failure = failures.find(([pattern]) => pattern.test(statement));
      if (failure) throw new Error(failure[1]);

      if (statement.startsWith('INSERT INTO schema_migrations_lock')) {
        const free = busy === 0 && lockOwner === null;
        if (busy > 0) busy -= 1;
        if (free) lockOwner = String(params[1]);
        return { rows: [], wasApplied: () => free };
      }
      if (statement.startsWith('DELETE FROM schema_migrations_lock')) {
        if (lockOwner === params[1]) lockOwner = null;
        return { rows: [], wasApplied: () => true };
      }
      if (statement.startsWith('SELECT version, checksum FROM schema_migrations')) {
        return { rows: [...migrations].map(([version, checksum]) => ({ version, checksum })) };
      }
      if (statement.startsWith('INSERT INTO schema_migrations ')) {
        migrations.set(String(params[0]), String(params[2]));
      }
      return { rows: [] };
    }),
  };
  return { db, executed, migrations, lockOwner: () => lockOwner };
};

const schemaCql = `
-- schema de prueba
CREATE KEYSPACE IF NOT EXISTS discordia_messaging
    WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};
USE discordia_messaging;
CREATE TABLE IF NOT EXISTS messages_by_channel (channel_id uuid PRIMARY KEY);
`;

const migration = (version: string, cql: string, name = 'change'): Migration => ({ version, name, cql });
const m1 = migration('0001', 'ALTER TABLE messages_by_channel ADD mentions set<uuid>;', 'add_mentions');
const m2 = migration('0002', 'CREATE TABLE IF NOT EXISTS extra (id uuid PRIMARY KEY);', 'extra');

describe('runMigrations', () => {
  it('applies the baseline and every pending migration in order, and records them', async () => {
    const fake = fakeCassandra();
    const { logger, entries } = silentLogger();

    const report = await runMigrations({ db: fake.db, schemaCql, migrations: [m1, m2], logger, owner: 'me' });

    expect(report).toEqual({ applied: ['0001', '0002'], skipped: [] });
    const work = fake.executed.filter((statement) => !/schema_migrations/.test(statement));
    expect(work).toEqual([
      'CREATE TABLE IF NOT EXISTS messages_by_channel (channel_id uuid PRIMARY KEY)',
      'ALTER TABLE messages_by_channel ADD mentions set<uuid>',
      'CREATE TABLE IF NOT EXISTS extra (id uuid PRIMARY KEY)',
    ]);
    expect(fake.migrations.get('0001')).toBe(checksumOf(m1.cql));
    expect(fake.migrations.get('0002')).toBe(checksumOf(m2.cql));
    // Ni CREATE KEYSPACE ni USE: el keyspace lo maneja el arranque.
    expect(fake.executed.some((statement) => /KEYSPACE|^USE/i.test(statement))).toBe(false);
    expect(entries.filter(([, , message]) => message === 'migration applied').map(([, context]) => context)).toEqual([
      { version: '0001', name: 'add_mentions' },
      { version: '0002', name: 'extra' },
    ]);
    // El lock se toma antes del baseline y se libera al final.
    const lockAt = fake.executed.findIndex((statement) => statement.startsWith('INSERT INTO schema_migrations_lock'));
    const baselineAt = fake.executed.findIndex((statement) => statement.includes('messages_by_channel (channel_id'));
    expect(lockAt).toBeLessThan(baselineAt);
    expect(fake.executed.at(-1)).toMatch(/^DELETE FROM schema_migrations_lock/);
    expect(fake.lockOwner()).toBeNull();
  });

  it('skips migrations already recorded with the same checksum', async () => {
    const fake = fakeCassandra({ applied: { '0001': checksumOf(m1.cql) } });
    const { logger, entries } = silentLogger();

    const report = await runMigrations({ db: fake.db, schemaCql, migrations: [m1, m2], logger });

    expect(report).toEqual({ applied: ['0002'], skipped: ['0001'] });
    expect(fake.executed.some((statement) => statement.startsWith('ALTER TABLE'))).toBe(false);
    expect(entries.at(-1)?.[1]).toEqual({ applied: ['0002'], skipped: ['0001'] });
  });

  it('treats ALTER TABLE ... ADD of an existing column as applied, and keeps going', async () => {
    const cql = [
      'ALTER TABLE messages_by_channel ADD mentions set<uuid>;',
      'ALTER TABLE messages_by_channel ADD mentions_everyone boolean;',
    ].join('\n');
    const fake = fakeCassandra({
      failures: [
        [/ADD mentions set/, 'Invalid column name mentions because it conflicts with an existing column'],
      ],
    });
    const { logger, entries } = silentLogger();

    const report = await runMigrations({
      db: fake.db,
      schemaCql,
      migrations: [migration('0001', cql)],
      logger,
    });

    expect(report.applied).toEqual(['0001']);
    expect(fake.executed).toContain('ALTER TABLE messages_by_channel ADD mentions_everyone boolean');
    expect(fake.migrations.has('0001')).toBe(true);
    expect(entries.some(([level, , message]) => level === 'warn' && /already exists/.test(message ?? ''))).toBe(true);
  });

  it('also recognizes the Cassandra 5 message for an existing column', async () => {
    const fake = fakeCassandra({
      failures: [[/ADD mentions/, "Column with name 'mentions' already exists"]],
    });

    const report = await runMigrations({ db: fake.db, schemaCql, migrations: [m1], logger: silentLogger().logger });

    expect(report.applied).toEqual(['0001']);
  });

  it('does not treat "already exists" on other statements as applied', async () => {
    const fake = fakeCassandra({
      failures: [[/CREATE TABLE extra/, 'Table extra already exists']],
    });

    await expect(
      runMigrations({
        db: fake.db,
        schemaCql,
        migrations: [migration('0002', 'CREATE TABLE extra (id uuid PRIMARY KEY);')],
        logger: silentLogger().logger,
      }),
    ).rejects.toThrow('Table extra already exists');
  });

  it('fails on any other error, without recording the migration, and releases the lock', async () => {
    const fake = fakeCassandra({ failures: [[/ADD mentions/, 'Undefined column name']] });

    await expect(
      runMigrations({ db: fake.db, schemaCql, migrations: [m1], logger: silentLogger().logger, owner: 'me' }),
    ).rejects.toThrow('Undefined column name');
    expect(fake.migrations.has('0001')).toBe(false);
    expect(fake.lockOwner()).toBeNull();
  });

  it('refuses to start when an applied migration changed its checksum', async () => {
    const fake = fakeCassandra({ applied: { '0001': checksumOf('ALTER TABLE x ADD y int;') } });
    const { logger, entries } = silentLogger();

    const run = runMigrations({ db: fake.db, schemaCql, migrations: [m1, m2], logger });

    await expect(run).rejects.toBeInstanceOf(MigrationChecksumError);
    await expect(run).rejects.toThrow(/migration 0001 was already applied with a different checksum/);
    // No aplica nada después de la migración alterada.
    expect(fake.migrations.has('0002')).toBe(false);
    expect(entries.some(([level]) => level === 'error')).toBe(true);
    expect(fake.lockOwner()).toBeNull();
  });

  it('waits for the lock held by another instance, then migrates', async () => {
    const fake = fakeCassandra({ lockBusyTimes: 2 });
    const sleep = vi.fn(async () => undefined);

    const report = await runMigrations({
      db: fake.db,
      schemaCql,
      migrations: [m1],
      logger: silentLogger().logger,
      sleep,
      lockPollMs: 10,
    });

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(report.applied).toEqual(['0001']);
    const lockInsert = fake.executed.find((statement) => statement.startsWith('INSERT INTO schema_migrations_lock'));
    expect(lockInsert).toMatch(/IF NOT EXISTS USING TTL 120$/);
  });

  it('gives up when the lock is not released in time', async () => {
    const fake = fakeCassandra({ lockBusyTimes: 100 });

    await expect(
      runMigrations({
        db: fake.db,
        schemaCql,
        migrations: [m1],
        logger: silentLogger().logger,
        sleep: async () => undefined,
        lockPollMs: 10,
        lockTimeoutMs: 30,
      }),
    ).rejects.toBeInstanceOf(MigrationLockTimeoutError);
    expect(fake.migrations.size).toBe(0);
  });
});

describe('CQL parsing', () => {
  it('splits statements, dropping comments and keeping semicolons inside strings', () => {
    const cql = `
      -- comentario; con punto y coma
      CREATE TABLE a (id int PRIMARY KEY) WITH comment = 'uno; dos'; // otro
      /* bloque
         ; */
      ALTER TABLE a ADD b text;
      INSERT INTO a (id, b) VALUES (1, 'it''s; fine')
    `;
    expect(splitCqlStatements(cql)).toEqual([
      "CREATE TABLE a (id int PRIMARY KEY) WITH comment = 'uno; dos'",
      'ALTER TABLE a ADD b text',
      "INSERT INTO a (id, b) VALUES (1, 'it''s; fine')",
    ]);
  });

  it('checksums ignore line endings and trailing spaces, but not content', () => {
    const lf = 'ALTER TABLE a ADD b text;\nALTER TABLE a ADD c int;\n';
    expect(checksumOf(lf.replace(/\n/g, '\r\n'))).toBe(checksumOf(lf));
    expect(checksumOf(lf.replace('b text;', 'b text;   '))).toBe(checksumOf(lf));
    expect(checksumOf(lf.replace('c int', 'c bigint'))).not.toBe(checksumOf(lf));
  });

  it('orders migration files and rejects invalid or duplicated names', () => {
    expect(
      parseMigrations([
        { fileName: '0002_b.cql', cql: 'b' },
        { fileName: '0001_a.cql', cql: 'a' },
      ]).map((item) => item.version),
    ).toEqual(['0001', '0002']);
    expect(() => parseMigrations([{ fileName: '1_a.cql', cql: '' }])).toThrow(/invalid migration file name/);
    expect(() =>
      parseMigrations([
        { fileName: '0001_a.cql', cql: '' },
        { fileName: '0001_b.cql', cql: '' },
      ]),
    ).toThrow(/duplicated migration version 0001/);
  });

  it('the baseline leaves out CREATE KEYSPACE and USE', () => {
    expect(baselineStatements(schemaCql)).toEqual([
      'CREATE TABLE IF NOT EXISTS messages_by_channel (channel_id uuid PRIMARY KEY)',
    ]);
  });

  it('creates the configured keyspace with the replication of schema.cql', () => {
    expect(keyspaceStatement(schemaCql, 'other_ks')).toBe(
      "CREATE KEYSPACE IF NOT EXISTS other_ks\n    WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}",
    );
    expect(() => keyspaceStatement('CREATE TABLE a (id int PRIMARY KEY);', 'ks')).toThrow(/CREATE KEYSPACE/);
  });
});

describe('repository schema files', () => {
  it('db/schema.cql and db/migrations load and parse', async () => {
    const { schemaCql: schema, migrations } = await loadSchemaFiles();

    expect(keyspaceStatement(schema, 'discordia_messaging')).toMatch(/^CREATE KEYSPACE IF NOT EXISTS discordia_messaging/);
    expect(migrations.map((item) => item.version)).toEqual(['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010']);
    expect(splitCqlStatements(migrations[0]!.cql)).toEqual([
      'ALTER TABLE messages_by_channel ADD mentions set<uuid>',
      'ALTER TABLE messages_by_channel ADD mentioned_roles set<uuid>',
      'ALTER TABLE messages_by_channel ADD mentions_everyone boolean',
    ]);
    expect(splitCqlStatements(migrations[1]!.cql)).toEqual([
      'ALTER TABLE direct_send_keys ADD event_published boolean',
    ]);
    expect(splitCqlStatements(migrations[2]!.cql)).toEqual([
      'ALTER TABLE messages_by_channel ADD reply_to_message_id timeuuid',
    ]);
    expect(splitCqlStatements(migrations[3]!.cql)).toEqual([
      'ALTER TABLE messages_by_channel ADD attachments text',
      'ALTER TABLE direct_messages ADD attachments text',
      'ALTER TABLE direct_send_keys ADD attachments text',
    ]);
    expect(splitCqlStatements(migrations[4]!.cql)).toEqual([
      'ALTER TABLE messages_by_channel ADD has_poll boolean',
    ]);
    expect(splitCqlStatements(migrations[5]!.cql)).toEqual([
      'ALTER TABLE messages_by_channel ADD system_type text',
      'ALTER TABLE messages_by_channel ADD system_ref timeuuid',
      'ALTER TABLE direct_messages ADD system_type text',
      'ALTER TABLE direct_messages ADD system_ref timeuuid',
    ]);
    // Toda columna que agrega una migración también está en el schema completo.
    for (const column of [
      'mentions ',
      'mentioned_roles ',
      'mentions_everyone ',
      'event_published ',
      'reply_to_message_id ',
      'attachments ',
      'has_poll ',
    ]) {
      expect(schema).toContain(column);
    }
  });
});
