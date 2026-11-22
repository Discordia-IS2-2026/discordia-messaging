import { beforeEach, describe, expect, it, vi } from 'vitest';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const USER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
const MESSAGE_ID = '0b1c7e40-c6d1-11f0-8de9-0242ac120002';

const state = vi.hoisted(() => ({
  target: null as { deleted: boolean; system_type?: string } | null,
  pins: [] as Array<{ message_id: string; pinned_by: string; pinned_at: Date }>,
  executed: [] as Array<{ cql: string; params: unknown[] }>,
}));

vi.mock('../infra/cassandra.js', () => {
  const result = (rows: Array<Record<string, unknown>>) => ({
    rows: rows.map((raw) => ({ get: (column: string) => raw[column] })),
    first: () => (rows[0] ? { get: (column: string) => rows[0]![column] } : null),
  });
  return {
    getCassandraClient: () => ({
      execute: vi.fn(async (cql: string, params: unknown[] = []) => {
        state.executed.push({ cql, params });
        if (cql.includes('FROM') && cql.includes('messages_by_channel')) {
          return result(state.target ? [state.target] : []);
        }
        if (cql.includes('SELECT') && cql.includes('pins_by_channel')) {
          const rows = cql.includes('message_id = ?')
            ? state.pins.filter((pin) => pin.message_id === params[1])
            : state.pins;
          return result(rows);
        }
        if (cql.includes('INSERT') && cql.includes('pins_by_channel')) {
          state.pins.push({
            message_id: String(params[1]),
            pinned_by: String(params[2]),
            pinned_at: params[3] as Date,
          });
        }
        if (cql.includes('DELETE') && cql.includes('pins_by_channel')) {
          state.pins = params.length > 1 ? state.pins.filter((pin) => pin.message_id !== params[1]) : [];
        }
        return result([]);
      }),
    }),
  };
});

import { bucketForMessageId } from './messages.js';
import {
  getPinnedMessageIds,
  listPins,
  MAX_PINS_PER_CHANNEL,
  PinLimitError,
  pinMessage,
  PinSystemMessageError,
  PinTargetNotFoundError,
  purgeChannelPins,
  unpinMessage,
} from './pins.js';

const pinRow = (messageId: string, pinnedAt: string, pinnedBy = OTHER) => ({
  message_id: messageId,
  pinned_by: pinnedBy,
  pinned_at: new Date(pinnedAt),
});

beforeEach(() => {
  state.target = { deleted: false };
  state.pins = [];
  state.executed = [];
});

describe('listPins', () => {
  it('ordena del fijado más reciente al más viejo', async () => {
    state.pins = [
      pinRow('m1', '2026-11-20T10:00:00.000Z'),
      pinRow('m2', '2026-11-22T10:00:00.000Z'),
      pinRow('m3', '2026-11-21T10:00:00.000Z'),
    ];
    expect((await listPins(CHANNEL)).map((pin) => pin.messageId)).toEqual(['m2', 'm3', 'm1']);
    expect(state.executed[0]!.params).toEqual([CHANNEL]);
  });

  it('getPinnedMessageIds devuelve los ids en minúsculas', async () => {
    state.pins = [pinRow(MESSAGE_ID.toUpperCase(), '2026-11-20T10:00:00.000Z')];
    expect(await getPinnedMessageIds(CHANNEL)).toEqual(new Set([MESSAGE_ID]));
  });
});

describe('pinMessage', () => {
  it('fija un mensaje existente con quién y cuándo', async () => {
    const result = await pinMessage({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: USER });

    expect(result.created).toBe(true);
    expect(result.pin).toMatchObject({ messageId: MESSAGE_ID, pinnedBy: USER });
    expect(Number.isNaN(Date.parse(result.pin.pinnedAt))).toBe(false);
    const read = state.executed.find(({ cql }) => cql.includes('messages_by_channel'))!;
    expect(read.params).toEqual([CHANNEL, bucketForMessageId(MESSAGE_ID), MESSAGE_ID]);
    expect(state.pins).toHaveLength(1);
  });

  it('es idempotente: si ya estaba fijado conserva el pin original', async () => {
    state.pins = [pinRow(MESSAGE_ID, '2026-11-20T10:00:00.000Z', OTHER)];

    const result = await pinMessage({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: USER });

    expect(result).toEqual({
      created: false,
      pin: { messageId: MESSAGE_ID, pinnedBy: OTHER, pinnedAt: '2026-11-20T10:00:00.000Z' },
    });
    expect(state.executed.some(({ cql }) => cql.includes('INSERT'))).toBe(false);
  });

  it('rechaza un mensaje inexistente (o de otro canal) y uno borrado', async () => {
    state.target = null;
    await expect(
      pinMessage({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: USER }),
    ).rejects.toBeInstanceOf(PinTargetNotFoundError);
    state.target = { deleted: true };
    await expect(
      pinMessage({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: USER }),
    ).rejects.toBeInstanceOf(PinTargetNotFoundError);
    expect(state.pins).toEqual([]);
  });

  it('no fija un aviso del sistema', async () => {
    state.target = { deleted: false, system_type: 'pin' };
    await expect(
      pinMessage({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: USER }),
    ).rejects.toBeInstanceOf(PinSystemMessageError);
  });

  it(`no deja pasar de ${MAX_PINS_PER_CHANNEL} fijados por canal`, async () => {
    state.pins = Array.from({ length: MAX_PINS_PER_CHANNEL }, (_, i) =>
      pinRow(`m${i}`, '2026-11-20T10:00:00.000Z'),
    );
    await expect(
      pinMessage({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: USER }),
    ).rejects.toBeInstanceOf(PinLimitError);
    expect(state.pins).toHaveLength(MAX_PINS_PER_CHANNEL);
  });
});

describe('unpinMessage', () => {
  it('borra el fijado y avisa si no estaba', async () => {
    state.pins = [pinRow(MESSAGE_ID, '2026-11-20T10:00:00.000Z')];
    expect(await unpinMessage(CHANNEL, MESSAGE_ID)).toBe(true);
    expect(state.pins).toEqual([]);
    expect(await unpinMessage(CHANNEL, MESSAGE_ID)).toBe(false);
  });

  it('purgeChannelPins borra la partición entera del canal', async () => {
    state.pins = [pinRow('m1', '2026-11-20T10:00:00.000Z')];
    await purgeChannelPins(CHANNEL);
    expect(state.executed.at(-1)!.params).toEqual([CHANNEL]);
    expect(state.pins).toEqual([]);
  });
});
