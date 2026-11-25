import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CHANNEL = '11111111-2222-3333-4444-555555555555';

const state = vi.hoisted(() => ({
  // bucket → páginas de message_ids
  partitions: {} as Record<number, string[][]>,
  executed: [] as { cql: string; params: unknown[]; pageState?: string }[],
}));

vi.mock('../infra/cassandra.js', () => ({
  getCassandraClient: () => ({
    execute: vi.fn(
      async (cql: string, params: unknown[], options: { pageState?: string } = {}) => {
        state.executed.push({ cql, params, pageState: options.pageState });
        if (cql.includes('SELECT')) {
          const pages = state.partitions[params[1] as number] ?? [[]];
          const index = options.pageState ? Number(options.pageState) : 0;
          return {
            rows: (pages[index] ?? []).map((id) => ({ get: () => id })),
            pageState: index + 1 < pages.length ? String(index + 1) : null,
          };
        }
        return {};
      },
    ),
  }),
}));

const purgeChannelMedia = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./media-gallery-index.js', () => ({ purgeChannelMedia }));

import { config } from '../config/index.js';
import { bucketsBetween, firstBucketToPurge, purgeChannel, purgeMessage } from './purge.js';

const deletes = () => state.executed.filter(({ cql }) => cql.includes('DELETE'));

describe('bucketsBetween', () => {
  it('recorre los meses incluyendo el cambio de año', () => {
    expect(bucketsBetween(202611, 202602)).toEqual([]);
    expect(bucketsBetween(202610, 202610)).toEqual([202610]);
    expect(bucketsBetween(202611, 202702)).toEqual([202611, 202612, 202701, 202702]);
  });
});

describe('firstBucketToPurge', () => {
  it('usa el mes de creación del canal con un día de margen por relojes', () => {
    expect(firstBucketToPurge(new Date('2026-09-20T00:00:00.000Z'))).toBe(202609);
    // El 1 de octubre cae en septiembre con el margen: un mensaje con el reloj de
    // messaging un poco atrasado no queda afuera.
    expect(firstBucketToPurge(new Date('2026-10-01T05:00:00.000Z'))).toBe(202609);
  });

  it('sin fecha (eventos viejos) usa el piso configurado', () => {
    expect(firstBucketToPurge(undefined)).toBe(config.purgeFloorBucket);
  });
});

describe('purgeChannel', () => {
  beforeEach(() => {
    state.executed = [];
    state.partitions = {};
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-15T00:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('borra reacciones e índice de cada mensaje y después cada partición, paginando', async () => {
    state.partitions = { 202610: [['m1', 'm2'], ['m3']], 202611: [['m4']] };

    // Creado el 1/10 a la madrugada: con el margen arranca en septiembre.
    const result = await purgeChannel(CHANNEL, new Date('2026-10-01T05:00:00.000Z'));

    // 202609 (margen), 202610 y 202611 (mes actual).
    expect(result).toEqual({ buckets: 3, messages: 4 });
    const selects = state.executed.filter(({ cql }) => cql.includes('SELECT'));
    expect(selects.map(({ params }) => params[1])).toEqual([202609, 202610, 202610, 202611]);
    expect(selects[2]!.pageState).toBe('1');
    // La galería del canal también se purga.
    expect(purgeChannelMedia).toHaveBeenCalledWith(CHANNEL);

    const reactionDeletes = deletes().filter(({ cql }) => cql.includes('reactions_by_message'));
    const indexDeletes = deletes().filter(({ cql }) => cql.includes('messages_by_id'));
    expect(reactionDeletes.map(({ params }) => params[0])).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(indexDeletes.map(({ params }) => params[0])).toEqual(['m1', 'm2', 'm3', 'm4']);
    const pollDeletes = deletes().filter(({ cql }) => cql.includes('polls_by_message'));
    expect(pollDeletes.map(({ params }) => params[0])).toEqual(['m1', 'm2', 'm3', 'm4']);

    const partitionDeletes = deletes().filter(({ cql }) => cql.includes('messages_by_channel'));
    // Los fijados se borran al final, con toda la partición del canal.
    expect(state.executed.at(-1)!.cql).toContain('pins_by_channel');
    expect(state.executed.at(-1)!.params).toEqual([CHANNEL]);
    expect(partitionDeletes.map(({ params }) => params)).toEqual([
      [CHANNEL, 202609],
      [CHANNEL, 202610],
      [CHANNEL, 202611],
    ]);
    // Cada partición se borra después de limpiar lo que cuelga de sus mensajes:
    // si se corta a la mitad, el reintento la vuelve a leer y termina.
    const lastIndexOf = (predicate: (cql: string) => boolean): number => {
      for (let i = state.executed.length - 1; i >= 0; i--)
        if (predicate(state.executed[i]!.cql)) return i;
      return -1;
    };
    expect(
      lastIndexOf((cql) => cql.includes('DELETE') && cql.includes('messages_by_id')),
    ).toBeLessThan(
      state.executed.findIndex(
        ({ cql, params }) =>
          cql.includes('DELETE') && cql.includes('messages_by_channel') && params[1] === 202611,
      ),
    );
  });

  it('es idempotente: un canal ya purgado solo vuelve a borrar particiones vacías', async () => {
    const result = await purgeChannel(CHANNEL, new Date('2026-11-10T00:00:00.000Z'));
    expect(result).toEqual({ buckets: 1, messages: 0 });
    expect(
      deletes().every(
        ({ cql }) => cql.includes('messages_by_channel') || cql.includes('pins_by_channel'),
      ),
    ).toBe(true);
  });
});

describe('purgeMessage', () => {
  beforeEach(() => {
    state.executed = [];
  });

  it('borra las reacciones, la encuesta, el fijado, el índice y la fila del mensaje', async () => {
    await purgeMessage(CHANNEL, 202610, 'm1');
    expect(state.executed.map(({ cql, params }) => [cql.trim().split(/\s+/)[2], params])).toEqual(
      [
        [expect.stringContaining('reactions_by_message'), ['m1']],
        [expect.stringContaining('poll_votes_by_message'), ['m1']],
        [expect.stringContaining('polls_by_message'), ['m1']],
        [expect.stringContaining('pins_by_channel'), [CHANNEL, 'm1']],
        [expect.stringContaining('messages_by_id'), ['m1']],
        [expect.stringContaining('messages_by_channel'), [CHANNEL, 202610, 'm1']],
      ],
    );
  });
});
