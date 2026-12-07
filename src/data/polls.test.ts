import { types } from 'cassandra-driver';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const OTHER_CHANNEL = '99999999-2222-3333-4444-555555555555';
const AUTHOR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const VOTER = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
const MESSAGE_ID = '0b1c7e40-c6d1-11f0-8de9-0242ac120002';

const ANSWERS = JSON.stringify([
  { answerId: 1, text: 'Pizza', emoji: '🍕' },
  { answerId: 2, text: 'Empanadas', emoji: null },
  { answerId: 3, text: 'Milanesa', emoji: null },
]);

const state = vi.hoisted(() => ({
  indexChannel: '' as string,
  messageRow: null as Record<string, unknown> | null,
  pollRow: null as Record<string, unknown> | null,
  votes: [] as Array<{ user_id: string; answer_id: number }>,
  executed: [] as Array<{ cql: string; params: unknown[] }>,
  batches: [] as Array<Array<{ query: string; params: unknown[] }>>,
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
        if (cql.includes('SET ended_at') && state.pollRow) {
          state.pollRow.ended_at = params[0];
        }
        if (cql.includes('FROM') && cql.includes('messages_by_id')) {
          return result(
            state.indexChannel
              ? [{ channel_id: types.Uuid.fromString(state.indexChannel), bucket: 202611, author_id: types.Uuid.fromString(AUTHOR) }]
              : [],
          );
        }
        if (cql.includes('FROM') && cql.includes('messages_by_channel')) {
          return result(state.messageRow ? [state.messageRow] : []);
        }
        if (cql.includes('SELECT') && cql.includes('polls_by_message')) {
          return result(state.pollRow ? [{ message_id: MESSAGE_ID, ...state.pollRow }] : []);
        }
        if (cql.includes('SELECT answer_id')) {
          return result(state.votes.filter((vote) => vote.user_id === params[1]));
        }
        if (cql.includes('SELECT') && cql.includes('poll_votes_by_message')) {
          return result(state.votes.map((vote) => ({ message_id: MESSAGE_ID, ...vote })));
        }
        return result([]);
      }),
      batch: vi.fn(async (queries: Array<{ query: string; params: unknown[] }>) => {
        state.batches.push(queries);
        for (const { query, params } of queries) {
          if (query.includes('INSERT')) {
            state.votes.push({ user_id: String(params[1]), answer_id: params[2] as number });
          } else {
            state.votes = state.votes.filter(
              (vote) => !(vote.user_id === params[1] && vote.answer_id === params[2]),
            );
          }
        }
      }),
    }),
  };
});

import {
  createPoll,
  endPoll,
  getPolls,
  InvalidPollError,
  InvalidVoteError,
  parsePollInput,
  PollEndedError,
  PollForbiddenError,
  PollNotFoundError,
  pollEndedAt,
  votePoll,
} from './polls.js';

const NOW = new Date('2026-11-22T12:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  state.indexChannel = CHANNEL;
  state.messageRow = { deleted: false, has_poll: true };
  state.pollRow = {
    question: '¿Qué comemos?',
    answers: ANSWERS,
    allow_multiselect: false,
    expires_at: new Date('2026-11-23T12:00:00.000Z'),
    ended_at: null,
  };
  state.votes = [];
  state.executed = [];
  state.batches = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('parsePollInput', () => {
  it('recorta los textos, completa los defaults y acepta emojis opcionales', () => {
    expect(
      parsePollInput({ question: '  ¿Qué comemos? ', answers: [{ text: ' Pizza ', emoji: '🍕' }, { text: 'Empanadas' }] }),
    ).toEqual({
      question: '¿Qué comemos?',
      answers: [
        { text: 'Pizza', emoji: '🍕' },
        { text: 'Empanadas', emoji: null },
      ],
      allowMultiselect: false,
      durationHours: 24,
    });
  });

  it.each([null, 'texto', [], { question: 'a', answers: [{ text: 'b' }, {}] }])(
    'rechaza %j',
    (raw) => {
      expect(() => parsePollInput(raw)).toThrow(InvalidPollError);
    },
  );
});

describe('pollEndedAt', () => {
  const expiresAt = new Date('2026-11-23T12:00:00.000Z');

  it('abierta hasta expiresAt; después termina en expiresAt', () => {
    expect(pollEndedAt({ expiresAt, endedAt: null }, NOW)).toBeNull();
    expect(pollEndedAt({ expiresAt, endedAt: null }, new Date('2026-11-24T00:00:00.000Z'))).toEqual(expiresAt);
  });

  it('si el autor la terminó antes, termina en ese momento', () => {
    const endedAt = new Date('2026-11-22T13:00:00.000Z');
    expect(pollEndedAt({ expiresAt, endedAt }, NOW)).toEqual(endedAt);
  });
});

describe('createPoll', () => {
  it('numera las respuestas desde 1 y vence según la duración', async () => {
    const poll = await createPoll(
      MESSAGE_ID,
      { question: 'q', answers: [{ text: 'a', emoji: null }, { text: 'b', emoji: '👍' }], allowMultiselect: true, durationHours: 4 },
      NOW,
    );

    expect(poll).toEqual({
      question: 'q',
      answers: [
        { answerId: 1, text: 'a', emoji: null, voterIds: [] },
        { answerId: 2, text: 'b', emoji: '👍', voterIds: [] },
      ],
      allowMultiselect: true,
      expiresAt: '2026-11-22T16:00:00.000Z',
      endedAt: null,
    });
    const insert = state.executed.find(({ cql }) => cql.includes('INSERT INTO'))!;
    expect(insert.params[0]).toBe(MESSAGE_ID);
    expect(insert.params[4]).toEqual(new Date('2026-11-22T16:00:00.000Z'));
  });
});

describe('getPolls', () => {
  it('agrupa los votos por respuesta', async () => {
    state.votes = [
      { user_id: AUTHOR, answer_id: 1 },
      { user_id: VOTER, answer_id: 1 },
      { user_id: VOTER, answer_id: 3 },
    ];

    const poll = (await getPolls([MESSAGE_ID])).get(MESSAGE_ID)!;

    expect(poll.answers.map((answer) => answer.voterIds)).toEqual([[AUTHOR, VOTER], [], [VOTER]]);
    expect(poll.endedAt).toBeNull();
  });

  it('sin ids no consulta', async () => {
    expect(await getPolls([])).toEqual(new Map());
    expect(state.executed).toEqual([]);
  });
});

describe('votePoll', () => {
  it('reemplaza el voto anterior escribiendo solo la diferencia', async () => {
    state.votes = [{ user_id: VOTER, answer_id: 1 }];

    const poll = await votePoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER, answerIds: [2] });

    expect(state.batches).toHaveLength(1);
    expect(state.batches[0]!.map(({ query }) => query.trim().split(/\s+/)[0])).toEqual(['DELETE', 'INSERT']);
    expect(poll.answers.map((answer) => answer.voterIds)).toEqual([[], [VOTER], []]);
  });

  it('votar lo mismo otra vez no escribe nada', async () => {
    state.votes = [{ user_id: VOTER, answer_id: 2 }];

    await votePoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER, answerIds: [2, 2] });

    expect(state.batches).toEqual([]);
  });

  it('quitar el voto ([]) borra los del usuario', async () => {
    state.votes = [
      { user_id: VOTER, answer_id: 2 },
      { user_id: AUTHOR, answer_id: 2 },
    ];

    const poll = await votePoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER, answerIds: [] });

    expect(poll.answers[1]!.voterIds).toEqual([AUTHOR]);
  });

  it('una encuesta de una sola respuesta rechaza varias', async () => {
    await expect(
      votePoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER, answerIds: [1, 2] }),
    ).rejects.toThrow(InvalidVoteError);
  });

  it('con allowMultiselect acepta varias', async () => {
    state.pollRow!.allow_multiselect = true;

    const poll = await votePoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER, answerIds: [1, 3] });

    expect(poll.answers.map((answer) => answer.voterIds.length)).toEqual([1, 0, 1]);
  });

  it('rechaza respuestas que no son de la encuesta', async () => {
    await expect(
      votePoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER, answerIds: [9] }),
    ).rejects.toThrow(InvalidVoteError);
  });

  it('no se vota una encuesta vencida ni una terminada por el autor', async () => {
    state.pollRow!.expires_at = new Date('2026-11-22T11:00:00.000Z');
    await expect(
      votePoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER, answerIds: [1] }),
    ).rejects.toThrow(PollEndedError);

    state.pollRow!.expires_at = new Date('2026-11-23T12:00:00.000Z');
    state.pollRow!.ended_at = new Date('2026-11-22T11:30:00.000Z');
    await expect(
      votePoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER, answerIds: [1] }),
    ).rejects.toThrow(PollEndedError);
  });

  it.each([
    ['de otro canal', () => (state.indexChannel = OTHER_CHANNEL)],
    ['inexistente', () => (state.indexChannel = '')],
    ['borrado', () => (state.messageRow = { deleted: true, has_poll: true })],
    ['sin encuesta', () => (state.messageRow = { deleted: false, has_poll: null })],
  ])('404 si el mensaje es %s', async (_name, arrange) => {
    arrange();
    await expect(
      votePoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER, answerIds: [1] }),
    ).rejects.toThrow(PollNotFoundError);
  });
});

describe('endPoll', () => {
  it('el autor la termina ahora', async () => {
    const poll = await endPoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: AUTHOR.toUpperCase() });

    expect(poll.endedAt).toBe(NOW.toISOString());
    const update = state.executed.find(({ cql }) => cql.includes('SET ended_at'))!;
    expect(update.params).toEqual([NOW, MESSAGE_ID]);
  });

  it('nadie más puede terminarla', async () => {
    await expect(endPoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: VOTER })).rejects.toThrow(
      PollForbiddenError,
    );
  });

  it('no se termina dos veces', async () => {
    state.pollRow!.ended_at = new Date('2026-11-22T11:00:00.000Z');
    await expect(endPoll({ channelId: CHANNEL, messageId: MESSAGE_ID, userId: AUTHOR })).rejects.toThrow(
      PollEndedError,
    );
  });
});
