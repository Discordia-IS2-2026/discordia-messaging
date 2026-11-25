import { types } from 'cassandra-driver';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  messageRows: [] as Array<Array<Record<string, unknown>>>,
  countRows: [] as Array<Record<string, unknown>>,
  executed: [] as Array<{ cql: string; params: unknown[] }>,
  replies: new Map<string, unknown>(),
  replyLookups: [] as string[][],
  pollLookups: [] as string[][],
  pinned: [] as string[],
}));

vi.mock('./polls.js', () => ({
  getPolls: vi.fn(async (ids: string[]) => {
    state.pollLookups.push([...ids]);
    return new Map(ids.map((id) => [id, { question: `encuesta ${id}` }]));
  }),
}));

vi.mock('./pins.js', () => ({
  getPinnedMessageIds: vi.fn(async () => new Set(state.pinned)),
}));

vi.mock('./replies.js', () => ({
  getReplyReferences: vi.fn(async (ids: string[]) => {
    state.replyLookups.push([...ids]);
    return new Map(ids.flatMap((id) => (state.replies.has(id) ? [[id, state.replies.get(id)]] : [])));
  }),
}));

vi.mock('../infra/cassandra.js', () => ({
  getCassandraClient: () => ({
    execute: vi.fn(async (cql: string, params: unknown[]) => {
      state.executed.push({ cql, params });
      const toRow = (raw: Record<string, unknown>) => ({
        get: (column: string) => raw[column],
      });
      if (cql.includes('reactions_by_message')) {
        return { rows: state.countRows.map(toRow) };
      }
      return { rows: (state.messageRows.shift() ?? []).map(toRow) };
    }),
  }),
}));

import { currentBucket } from './bucket.js';
import {
  InvalidCursorError,
  decodeMessageCursor,
  getChannelMessagesByIds,
  getMessages,
  getMessagesAround,
} from './history.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const AUTHOR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const MENTIONED = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';

const uuidRow = (value: string): types.Uuid => types.Uuid.fromString(value);

const uuidOf = (msec: number): types.Uuid =>
  types.TimeUuid.fromDate(new Date('2026-09-15T12:00:00.000Z'), msec);

const messageRow = (overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> => ({
  message_id: uuidOf(0),
  author_id: AUTHOR,
  content: 'hola',
  mentions: [],
  edited: false,
  deleted: false,
  ...overrides,
});

describe('decodeMessageCursor', () => {
  it('acepta un message_id pelado y deriva el bucket del timeuuid', () => {
    const id = uuidOf(0).toString();
    expect(decodeMessageCursor(id)).toEqual({ bucket: 202609, messageId: id });
  });

  it('acepta el cursor opaco legacy bucket:messageId', () => {
    const id = uuidOf(10).toString();
    expect(decodeMessageCursor(`202609:${id}`)).toEqual({ bucket: 202609, messageId: id });
  });

  it('rechaza cursors inválidos', () => {
    const bad = [
      '',
      'no-soy-un-uuid',
      '202609:no-soy-un-uuid',
      '201012:11111111-2222-3333-4444-555555555555',
      'abc:11111111-2222-3333-4444-555555555555',
      '11111111-2222-4333-4444-555555555555', // uuid v4 (versión ≠ 1)
    ];
    for (const cursor of bad) {
      expect(() => decodeMessageCursor(cursor)).toThrow(InvalidCursorError);
    }
  });
});

describe('getMessages', () => {
  beforeEach(() => {
    state.messageRows = [];
    state.countRows = [];
    state.executed = [];
    state.pinned = [];
  });

  it('entrega los avisos del sistema con su tipo, también borrados', async () => {
    const aviso = uuidOf(10);
    const borrado = uuidOf(20);
    const fijado = uuidOf(5).toString();
    state.messageRows = [
      [
        messageRow({ message_id: borrado, content: '', system_type: 'pin', system_ref: fijado, deleted: true }),
        messageRow({ message_id: aviso, content: '', system_type: 'pin', system_ref: fijado }),
      ],
    ];

    const page = await getMessages({ channelId: CHANNEL });

    expect(page.items.map((m) => [m.deleted, m.system])).toEqual([
      [false, { type: 'pin', pinnedMessageId: fijado }],
      [true, { type: 'pin', pinnedMessageId: fijado }],
    ]);
    expect(state.executed[0]!.cql).toContain('system_type');
  });

  it('marca pinned en los mensajes fijados del canal', async () => {
    const fijado = uuidOf(10);
    const suelto = uuidOf(20);
    state.messageRows = [
      [messageRow({ message_id: suelto }), messageRow({ message_id: fijado })],
    ];
    state.pinned = [fijado.toString()];

    const page = await getMessages({ channelId: CHANNEL });

    expect(page.items.map((m) => [m.messageId, m.pinned])).toEqual([
      [fijado.toString(), true],
      [suelto.toString(), false],
    ]);
  });

  const firstQuery = () => state.executed[0];
  const firstParams = () => state.executed[0]?.params ?? [];
  const msgQueries = () =>
    state.executed.filter(({ cql }) => !cql.includes('reactions_by_message'));

  it('sin cursor: página inicial en el bucket actual con LIMIT por defecto y orden ascendente', async () => {
    const idViejo = uuidOf(10);
    const idNuevo = uuidOf(30);
    state.messageRows = [
      // clustering DESC → primero el más nuevo
      [
        messageRow({ message_id: idNuevo, content: 'nuevo' }),
        messageRow({ message_id: idViejo, content: 'viejo' }),
      ],
    ];

    const page = await getMessages({ channelId: CHANNEL });

    expect(firstQuery()?.cql).toContain(`LIMIT ?`);
    expect(firstParams()).toEqual([CHANNEL, currentBucket(), 51]);
    expect(page.items.map((m) => m.content)).toEqual(['viejo', 'nuevo']);
    expect(page.nextCursor).toBeNull();
    expect(page.prevCursor).toBeNull();
  });

  it('aplica el count de reacciones del query IN + GROUP BY', async () => {
    const id = uuidOf(10);
    state.messageRows = [[messageRow({ message_id: id })]];
    state.countRows = [{ message_id: id, count: types.Long.fromNumber(3) }];

    const page = await getMessages({ channelId: CHANNEL });

    expect(state.executed.some(({ cql }) => cql.includes('reactions_by_message'))).toBe(true);
    expect(page.items[0]?.reactionsCount).toBe(3);
  });

  it('incluye las menciones validadas y normaliza el set<uuid> a string[]', async () => {
    const id = uuidOf(10);
    state.messageRows = [
      [
        messageRow({
          message_id: id,
          mentions: [uuidRow(MENTIONED), AUTHOR],
          mentions_everyone: true,
        }),
      ],
    ];
    state.countRows = [];

    const page = await getMessages({ channelId: CHANNEL });

    expect(page.items[0]?.mentions).toEqual([MENTIONED, AUTHOR]);
    expect(page.items[0]?.mentionsEveryone).toBe(true);
  });

  it('direction=before con cursor: usa el bucket del cursor y bound lt', async () => {
    const cursor = uuidOf(200);
    state.messageRows = [[messageRow({ message_id: uuidOf(100) })]];
    state.countRows = [];

    await getMessages({ channelId: CHANNEL, cursor: cursor.toString(), direction: 'before', limit: 2 });

    expect(firstParams()).toEqual([CHANNEL, 202609, cursor.toString(), 3]);
  });

  it('no avanza de bucket si ya hay una fila extra para el cursor', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => messageRow({ message_id: uuidOf(i + 10) }));
    state.messageRows = [rows];

    const page = await getMessages({ channelId: CHANNEL, limit: 2 });

    expect(msgQueries().length).toBe(1);
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBe(page.items[0]!.messageId);
  });

  it('avanza al bucket anterior cuando la página no llega llena (tope 2 buckets)', async () => {
    state.messageRows = [[messageRow({ message_id: uuidOf(5) })], [messageRow({ message_id: uuidOf(3) })], []];
    state.countRows = [];

    const page = await getMessages({ channelId: CHANNEL, limit: 10 });

    expect(msgQueries().length).toBe(3);
    expect(msgQueries()[1]?.params[1]).toBe(currentBucket() - 1);
    expect(page.nextCursor).toBeNull();
  });

  it('mantiene nextCursor si el bucket anterior al más viejo tiene mensajes', async () => {
    const newest = uuidOf(20);
    const oldest = uuidOf(10);
    state.messageRows = [
      [messageRow({ message_id: newest })],
      [messageRow({ message_id: oldest })],
      [messageRow({ message_id: uuidOf(5) })],
    ];

    const page = await getMessages({ channelId: CHANNEL, limit: 10 });

    expect(page.items.map((m) => m.messageId)).toEqual([
      oldest.toString(),
      newest.toString(),
    ]);
    expect(page.nextCursor).toBe(oldest.toString());
  });

  it('direction=after sin cursor: error', async () => {
    await expect(getMessages({ channelId: CHANNEL, direction: 'after' })).rejects.toThrow(
      InvalidCursorError,
    );
  });

  it('direction=after con cursor: bound gt y ambos cursores null', async () => {
    const cursor = uuidOf(50);
    state.messageRows = [
      [messageRow({ message_id: uuidOf(60) }), messageRow({ message_id: uuidOf(80) })],
    ];
    state.countRows = [];

    const page = await getMessages({
      channelId: CHANNEL,
      cursor: cursor.toString(),
      direction: 'after',
      limit: 10,
    });

    expect(firstParams()).toEqual([CHANNEL, 202609, cursor.toString(), 10]);
    expect(page.items.map((m) => m.content)).toEqual(['hola', 'hola']);
    expect(page.nextCursor).toBeNull();
    expect(page.prevCursor).toBeNull();
  });

  it('clampa el limit a 1..100', async () => {
    state.messageRows = [[messageRow()]];
    await getMessages({ channelId: CHANNEL, limit: 999 });
    expect(msgQueries()[0]?.params[2]).toBe(101);

    state.executed.length = 0;
    state.messageRows = [[messageRow()]];
    await getMessages({ channelId: CHANNEL, limit: 0 });
    expect(msgQueries()[0]?.params[2]).toBe(2);
  });

  it('un mensaje eliminado se entrega delgado', async () => {
    const id = uuidOf(10);
    state.messageRows = [
      [messageRow({ message_id: id, deleted: true, content: 'contenido borrado', edited: true })],
    ];
    state.countRows = [{ message_id: id, count: types.Long.fromNumber(7) }];

    const page = await getMessages({ channelId: CHANNEL });
    const item = page.items[0];

    expect(item).toMatchObject({
      deleted: true,
      content: '',
      mentions: [],
      reactionsCount: 0,
      edited: true,
      authorId: AUTHOR,
    });
    expect(item?.createdAt).toBeTruthy();
    expect(item).not.toHaveProperty('byModerator');
  });

  it.each([
    ['un moderador', MENTIONED, true],
    ['el autor', AUTHOR, false],
  ])('eliminado por %s: byModerator solo si no fue el autor, sin decir quién', async (_name, by, moderated) => {
    state.messageRows = [[messageRow({ deleted: true, deleted_by: uuidRow(by) })]];

    const item = (await getMessages({ channelId: CHANNEL })).items[0];
    expect(item?.deleted).toBe(true);
    expect('byModerator' in item!).toBe(moderated);
    if (moderated) expect(item?.byModerator).toBe(true);
    expect(JSON.stringify(item)).not.toContain(MENTIONED);
  });

  it('sin mensajes: página vacía con cursores null', async () => {
    const page = await getMessages({ channelId: CHANNEL });
    expect(page).toEqual({ items: [], nextCursor: null, prevCursor: null });
  });
});

describe('getMessagesAround', () => {
  beforeEach(() => {
    state.messageRows = [];
    state.countRows = [];
    state.executed = [];
  });

  it('includes an old target and neighboring messages without loading from the latest page', async () => {
    const target = uuidOf(50);
    state.messageRows = [
      [messageRow({ message_id: target, content: 'target' })],
      Array.from({ length: 25 }, (_, i) => messageRow({ message_id: uuidOf(25 - i) })),
      Array.from({ length: 25 }, (_, i) => messageRow({ message_id: uuidOf(75 - i) })),
      [messageRow({ message_id: uuidOf(0) })],
    ];
    const page = await getMessagesAround(CHANNEL, target.toString());
    if (!page) throw new Error('target message missing');
    expect(page.items).toHaveLength(51);
    expect(page.items[25]!.messageId).toBe(target.toString());
    expect(page.nextCursor).toBe(page.items[0]!.messageId);
    expect(state.executed.filter(({ cql }) => cql.includes('messages_by_channel'))[0]!.cql)
      .toContain('message_id = ?');
  });

  it('does not fabricate a message that was removed after search', async () => {
    state.messageRows = [[], [], []];
    expect(await getMessagesAround(CHANNEL, uuidOf(50).toString())).toBeNull();
  });
});

describe('getMessages con respuestas', () => {
  const ORIGINAL = uuidOf(1);
  const reply = {
    messageId: ORIGINAL.toString(),
    authorId: MENTIONED,
    content: 'el original',
    mentions: [],
    deleted: false,
  };

  beforeEach(() => {
    state.messageRows = [];
    state.countRows = [];
    state.executed = [];
    state.replies = new Map([[ORIGINAL.toString(), reply]]);
    state.replyLookups = [];
  });

  it('adjunta la cita a las respuestas y deja replyTo null en el resto', async () => {
    state.messageRows.push([
      messageRow({ message_id: uuidOf(3), reply_to_message_id: ORIGINAL }),
      messageRow({ message_id: uuidOf(2) }),
    ]);

    const page = await getMessages({ channelId: CHANNEL, cursor: uuidOf(9).toString() });

    expect(state.executed[0]!.cql).toContain('reply_to_message_id');
    expect(state.replyLookups).toEqual([[ORIGINAL.toString()]]);
    expect(page.items.map((item) => item.replyTo)).toEqual([null, reply]);
  });

  it('un mensaje borrado no entrega su cita ni la busca', async () => {
    state.messageRows.push([
      messageRow({ message_id: uuidOf(3), reply_to_message_id: ORIGINAL, deleted: true }),
    ]);

    const page = await getMessages({ channelId: CHANNEL, cursor: uuidOf(9).toString() });

    expect(state.replyLookups).toEqual([[]]);
    expect(page.items[0]!.replyTo).toBeNull();
  });

  it('getMessagesAround también resuelve la cita del mensaje buscado', async () => {
    const target = uuidOf(5);
    // target, página "before" (vacía + sondeo) y página "after" (vacía).
    state.messageRows.push(
      [messageRow({ message_id: target, reply_to_message_id: ORIGINAL })],
      [],
      [],
      [],
      [],
      [],
    );

    const page = await getMessagesAround(CHANNEL, target.toString());

    expect(page?.items.find((item) => item.messageId === target.toString())?.replyTo).toEqual(reply);
  });
});

describe('getMessages con encuestas', () => {
  beforeEach(() => {
    state.messageRows = [];
    state.countRows = [];
    state.executed = [];
    state.replies = new Map();
    state.pollLookups = [];
  });

  it('adjunta la encuesta solo a los mensajes con has_poll que no están borrados', async () => {
    const withPoll = uuidOf(4);
    state.messageRows.push([
      messageRow({ message_id: withPoll, has_poll: true }),
      messageRow({ message_id: uuidOf(3), has_poll: true, deleted: true }),
      messageRow({ message_id: uuidOf(2) }),
    ]);

    const page = await getMessages({ channelId: CHANNEL, cursor: uuidOf(9).toString() });

    expect(state.executed[0]!.cql).toContain('has_poll');
    expect(state.pollLookups).toEqual([[withPoll.toString()]]);
    expect(page.items.map((item) => item.poll)).toEqual([
      undefined,
      null,
      { question: `encuesta ${withPoll.toString()}` },
    ]);
  });
});

describe('getChannelMessagesByIds', () => {
  beforeEach(() => {
    state.messageRows = [];
    state.countRows = [];
    state.executed = [];
  });

  it('lee cada mensaje por su partición, en el orden pedido, y omite los que no existen', async () => {
    const a = uuidOf(10);
    const b = uuidOf(20);
    const missing = uuidOf(30);
    state.messageRows = [
      [messageRow({ message_id: b, content: 'b' })],
      [],
      [messageRow({ message_id: a, content: 'a', deleted: true })],
    ];

    const items = await getChannelMessagesByIds(CHANNEL, [
      b.toString(),
      missing.toString(),
      a.toString(),
    ]);

    expect(items.map((m) => [m.messageId, m.content, m.deleted])).toEqual([
      [b.toString(), 'b', false],
      [a.toString(), '', true],
    ]);
    expect(items[0]!.pinned).toBe(true);
    const reads = state.executed.filter(({ cql }) => cql.includes('messages_by_channel'));
    expect(reads.map(({ params }) => params)).toEqual([
      [CHANNEL, 202609, b.toString()],
      [CHANNEL, 202609, missing.toString()],
      [CHANNEL, 202609, a.toString()],
    ]);
  });

  it('sin ids no consulta nada', async () => {
    expect(await getChannelMessagesByIds(CHANNEL, [])).toEqual([]);
    expect(state.executed).toEqual([]);
  });
});
