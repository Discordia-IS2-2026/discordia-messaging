import { beforeEach, describe, expect, it, vi } from 'vitest';

const CHANNEL = '11111111-2222-3333-4444-555555555555';

const state = vi.hoisted(() => ({
  deletedRow: undefined as Record<string, unknown> | undefined,
  executed: [] as { cql: string; params: unknown[] }[],
}));

vi.mock('../infra/cassandra.js', () => {
  const row = (raw: Record<string, unknown> | undefined) => ({
    first: (): { get: (c: string) => unknown } | null =>
      raw === undefined ? null : { get: (c: string) => raw[c] },
  });

  return {
    getCassandraClient: () => ({
      execute: vi.fn(async (cql: string, params: unknown[]) => {
        state.executed.push({ cql, params });
        if (cql.includes('SELECT')) {
          return row(state.deletedRow);
        }
        return { wasApplied: (): boolean => true };
      }),
    }),
  };
});

import { isChannelDeleted, markChannelDeleted } from './channels.js';

describe('markChannelDeleted', () => {
  beforeEach(() => {
    state.executed = [];
  });

  it('inserta el channelId en deleted_channels', async () => {
    await markChannelDeleted(CHANNEL);

    expect(state.executed).toHaveLength(1);
    expect(state.executed[0]!.cql).toContain('INSERT INTO');
    expect(state.executed[0]!.cql).toContain('deleted_channels');
    expect(state.executed[0]!.params[0]).toBe(CHANNEL);
  });
});

describe('isChannelDeleted', () => {
  beforeEach(() => {
    state.deletedRow = undefined;
    state.executed = [];
  });

  it('devuelve true si existe una fila para el channelId', async () => {
    state.deletedRow = { channel_id: CHANNEL };

    await expect(isChannelDeleted(CHANNEL)).resolves.toBe(true);
  });

  it('devuelve false si no existe la fila', async () => {
    state.deletedRow = undefined;

    await expect(isChannelDeleted(CHANNEL)).resolves.toBe(false);
  });
});
