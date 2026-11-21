import { types } from 'cassandra-driver';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  /** messages_by_id: message_id -> fila del índice. */
  index: new Map<string, Record<string, unknown>>(),
  /** messages_by_channel: message_id -> fila. */
  rows: new Map<string, Record<string, unknown>>(),
}));

vi.mock('../infra/cassandra.js', () => ({
  getCassandraClient: () => ({
    execute: vi.fn(async (cql: string, params: unknown[]) => {
      const toRow = (raw: Record<string, unknown>) => ({ get: (column: string) => raw[column] });
      const id = String(cql.includes('messages_by_id') ? params[0] : params[2]);
      const raw = cql.includes('messages_by_id') ? state.index.get(id) : state.rows.get(id);
      const rows = raw ? [toRow(raw)] : [];
      return { rows, first: () => rows[0] };
    }),
  }),
}));

import {
  getReplyReferences,
  InvalidReplyTargetError,
  REPLY_EXCERPT_MAX,
  resolveReplyTarget,
} from './replies.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const OTHER_CHANNEL = '11111111-2222-3333-4444-000000000000';
const AUTHOR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const MENTIONED = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
const ORIGINAL = '0b1c7e40-c6d1-11f0-8de9-0242ac120002';
const DELETED = '0b1c7e41-c6d1-11f0-8de9-0242ac120002';
const PURGED = '0b1c7e42-c6d1-11f0-8de9-0242ac120002';

const store = (
  id: string,
  row: Partial<Record<string, unknown>>,
  channelId: string = CHANNEL,
) => {
  state.index.set(id, {
    channel_id: types.Uuid.fromString(channelId),
    bucket: 202611,
    author_id: types.Uuid.fromString(AUTHOR),
  });
  state.rows.set(id, { content: 'hola', mentions: null, deleted: false, ...row });
};

beforeEach(() => {
  state.index.clear();
  state.rows.clear();
  store(ORIGINAL, { content: `hola <@${MENTIONED}>`, mentions: new Set([MENTIONED]) });
  store(DELETED, { content: 'secreto', deleted: true });
});

describe('resolveReplyTarget', () => {
  it('devuelve la cita de un mensaje del mismo canal', async () => {
    await expect(resolveReplyTarget(CHANNEL, ORIGINAL)).resolves.toEqual({
      messageId: ORIGINAL,
      authorId: AUTHOR,
      content: `hola <@${MENTIONED}>`,
      mentions: [MENTIONED],
      deleted: false,
    });
  });

  it('compara el canal sin importar mayúsculas', async () => {
    await expect(resolveReplyTarget(CHANNEL.toUpperCase(), ORIGINAL)).resolves.toMatchObject({
      messageId: ORIGINAL,
    });
  });

  it('rechaza un mensaje de otro canal', async () => {
    store(ORIGINAL, {}, OTHER_CHANNEL);
    await expect(resolveReplyTarget(CHANNEL, ORIGINAL)).rejects.toBeInstanceOf(
      InvalidReplyTargetError,
    );
  });

  it('rechaza un mensaje borrado o inexistente', async () => {
    await expect(resolveReplyTarget(CHANNEL, DELETED)).rejects.toBeInstanceOf(
      InvalidReplyTargetError,
    );
    await expect(resolveReplyTarget(CHANNEL, PURGED)).rejects.toBeInstanceOf(
      InvalidReplyTargetError,
    );
  });

  it('recorta el extracto de un mensaje largo', async () => {
    store(ORIGINAL, { content: 'a'.repeat(REPLY_EXCERPT_MAX + 50) });
    const reply = await resolveReplyTarget(CHANNEL, ORIGINAL);
    expect(reply.content).toBe(`${'a'.repeat(REPLY_EXCERPT_MAX)}…`);
  });
});

describe('getReplyReferences', () => {
  it('resuelve varias citas, sin repetir lecturas por id', async () => {
    const refs = await getReplyReferences([ORIGINAL, DELETED, PURGED, ORIGINAL]);

    expect(refs.size).toBe(3);
    expect(refs.get(ORIGINAL)).toMatchObject({ authorId: AUTHOR, deleted: false });
    // Borrado: se sabe de quién era, pero no se entrega su contenido.
    expect(refs.get(DELETED)).toEqual({
      messageId: DELETED,
      authorId: AUTHOR,
      content: '',
      mentions: [],
      deleted: true,
    });
    // Purgado: ni siquiera queda el autor.
    expect(refs.get(PURGED)).toEqual({
      messageId: PURGED,
      authorId: null,
      content: '',
      mentions: [],
      deleted: true,
    });
  });

  it('sin ids no consulta nada', async () => {
    await expect(getReplyReferences([])).resolves.toEqual(new Map());
  });
});
