import { config } from '../config/index.js';
import { getCassandraClient } from '../infra/cassandra.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('polls');
const KEYSPACE = config.cassandra.keyspace;

/** Límites de Discord: pregunta de 300, 2 a 10 respuestas de 55. */
export const POLL_QUESTION_MAX = 300;
export const POLL_ANSWER_MAX = 55;
export const POLL_MIN_ANSWERS = 2;
export const POLL_MAX_ANSWERS = 10;
/** Duraciones que ofrece Discord: 1 h, 4 h, 8 h, 24 h, 3 días, 1 y 2 semanas. */
export const POLL_DURATIONS_HOURS = [1, 4, 8, 24, 72, 168, 336] as const;
const EMOJI_MAX = 64;

/** Respuesta de una encuesta, con quién la votó (docs/contracts/mensajeria.contract.md). */
export interface PollAnswer {
  answerId: number;
  text: string;
  emoji: string | null;
  voterIds: string[];
}

/** Encuesta tal como viaja en el mensaje y en `poll.updated`. */
export interface Poll {
  question: string;
  answers: PollAnswer[];
  allowMultiselect: boolean;
  expiresAt: string;
  /** Cuándo terminó: la terminó el autor, o venció (= expiresAt). null si sigue abierta. */
  endedAt: string | null;
}

/** Encuesta ya validada, lista para guardar con el mensaje. */
export interface PollInput {
  question: string;
  answers: { text: string; emoji: string | null }[];
  allowMultiselect: boolean;
  durationHours: number;
}

export class InvalidPollError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPollError';
  }
}

const isBoundedText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length >= 1 && value.length <= max;

/** Valida el `poll` del body de POST /channels/:id/messages. Tira InvalidPollError. */
export const parsePollInput = (raw: unknown): PollInput => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new InvalidPollError('poll must be an object');
  }
  const { question, answers, allowMultiselect, durationHours } = raw as Record<string, unknown>;
  if (!isBoundedText(question, POLL_QUESTION_MAX)) {
    throw new InvalidPollError(`question must be between 1 and ${POLL_QUESTION_MAX} characters`);
  }
  if (
    !Array.isArray(answers) ||
    answers.length < POLL_MIN_ANSWERS ||
    answers.length > POLL_MAX_ANSWERS
  ) {
    throw new InvalidPollError(
      `answers must have between ${POLL_MIN_ANSWERS} and ${POLL_MAX_ANSWERS} items`,
    );
  }
  const parsedAnswers = answers.map((answer: unknown) => {
    const { text, emoji } = (answer ?? {}) as Record<string, unknown>;
    if (!isBoundedText(text, POLL_ANSWER_MAX)) {
      throw new InvalidPollError(`each answer must be between 1 and ${POLL_ANSWER_MAX} characters`);
    }
    if (
      emoji !== undefined &&
      emoji !== null &&
      (typeof emoji !== 'string' || emoji.length < 1 || emoji.length > EMOJI_MAX)
    ) {
      throw new InvalidPollError('answer emoji must be a non-empty string');
    }
    return { text: text.trim(), emoji: typeof emoji === 'string' ? emoji : null };
  });
  if (allowMultiselect !== undefined && typeof allowMultiselect !== 'boolean') {
    throw new InvalidPollError('allowMultiselect must be a boolean');
  }
  const duration = durationHours ?? 24;
  if (!POLL_DURATIONS_HOURS.includes(duration as (typeof POLL_DURATIONS_HOURS)[number])) {
    throw new InvalidPollError(`durationHours must be one of ${POLL_DURATIONS_HOURS.join(', ')}`);
  }
  return {
    question: question.trim(),
    answers: parsedAnswers,
    allowMultiselect: allowMultiselect === true,
    durationHours: duration as number,
  };
};

/** Todo el texto de la encuesta, para el filtro de palabras prohibidas. */
export const pollText = (poll: PollInput): string =>
  [poll.question, ...poll.answers.map((answer) => answer.text)].join('\n');

interface StoredAnswer {
  answerId: number;
  text: string;
  emoji: string | null;
}

interface StoredPoll {
  question: string;
  answers: StoredAnswer[];
  allowMultiselect: boolean;
  expiresAt: Date;
  endedAt: Date | null;
}

const INSERT_POLL_CQL = `
  INSERT INTO ${KEYSPACE}.polls_by_message
    (message_id, question, answers, allow_multiselect, expires_at)
  VALUES (?, ?, ?, ?, ?)
`;

const SELECT_POLLS_CQL = `
  SELECT message_id, question, answers, allow_multiselect, expires_at, ended_at
  FROM ${KEYSPACE}.polls_by_message
  WHERE message_id IN ?
`;

const SELECT_VOTES_CQL = `
  SELECT message_id, user_id, answer_id
  FROM ${KEYSPACE}.poll_votes_by_message
  WHERE message_id IN ?
`;

const SELECT_USER_VOTES_CQL = `
  SELECT answer_id FROM ${KEYSPACE}.poll_votes_by_message
  WHERE message_id = ? AND user_id = ?
`;

const INSERT_VOTE_CQL = `
  INSERT INTO ${KEYSPACE}.poll_votes_by_message (message_id, user_id, answer_id)
  VALUES (?, ?, ?)
`;

const DELETE_VOTE_CQL = `
  DELETE FROM ${KEYSPACE}.poll_votes_by_message
  WHERE message_id = ? AND user_id = ? AND answer_id = ?
`;

const END_POLL_CQL = `
  UPDATE ${KEYSPACE}.polls_by_message SET ended_at = ? WHERE message_id = ?
`;

const DELETE_POLL_CQL = `DELETE FROM ${KEYSPACE}.polls_by_message WHERE message_id = ?`;
const DELETE_VOTES_CQL = `DELETE FROM ${KEYSPACE}.poll_votes_by_message WHERE message_id = ?`;

const SELECT_MESSAGE_INDEX_CQL = `
  SELECT channel_id, bucket, author_id FROM ${KEYSPACE}.messages_by_id WHERE message_id = ?
`;

const SELECT_MESSAGE_STATE_CQL = `
  SELECT deleted, has_poll FROM ${KEYSPACE}.messages_by_channel
  WHERE channel_id = ? AND bucket = ? AND message_id = ?
`;

const parseAnswers = (raw: unknown): StoredAnswer[] => {
  try {
    const parsed = JSON.parse(String(raw)) as StoredAnswer[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

/** Cuándo terminó la encuesta, o null si sigue abierta en `now`. */
export const pollEndedAt = (poll: Pick<StoredPoll, 'expiresAt' | 'endedAt'>, now = new Date()): Date | null => {
  if (poll.endedAt && poll.endedAt < poll.expiresAt) return poll.endedAt;
  return poll.expiresAt <= now ? poll.expiresAt : null;
};

const toWirePoll = (poll: StoredPoll, votes: Map<number, string[]>, now = new Date()): Poll => ({
  question: poll.question,
  answers: poll.answers.map((answer) => ({
    answerId: answer.answerId,
    text: answer.text,
    emoji: answer.emoji,
    voterIds: votes.get(answer.answerId) ?? [],
  })),
  allowMultiselect: poll.allowMultiselect,
  expiresAt: poll.expiresAt.toISOString(),
  endedAt: pollEndedAt(poll, now)?.toISOString() ?? null,
});

/** Guarda la encuesta de un mensaje nuevo (antes que el mensaje: has_poll nunca queda huérfano). */
export const createPoll = async (messageId: string, input: PollInput, createdAt: Date): Promise<Poll> => {
  const answers: StoredAnswer[] = input.answers.map((answer, index) => ({
    answerId: index + 1,
    text: answer.text,
    emoji: answer.emoji,
  }));
  const expiresAt = new Date(createdAt.getTime() + input.durationHours * 60 * 60 * 1000);
  await getCassandraClient().execute(
    INSERT_POLL_CQL,
    [messageId, input.question, JSON.stringify(answers), input.allowMultiselect, expiresAt],
    { prepare: true },
  );
  return toWirePoll(
    { question: input.question, answers, allowMultiselect: input.allowMultiselect, expiresAt, endedAt: null },
    new Map(),
    createdAt,
  );
};

const loadStoredPolls = async (messageIds: string[]): Promise<Map<string, StoredPoll>> => {
  const result = await getCassandraClient().execute(SELECT_POLLS_CQL, [messageIds], { prepare: true });
  const polls = new Map<string, StoredPoll>();
  for (const row of result.rows) {
    polls.set(String(row.get('message_id')), {
      question: row.get('question') as string,
      answers: parseAnswers(row.get('answers')),
      allowMultiselect: row.get('allow_multiselect') === true,
      expiresAt: row.get('expires_at') as Date,
      endedAt: (row.get('ended_at') as Date | null) ?? null,
    });
  }
  return polls;
};

const loadVotes = async (messageIds: string[]): Promise<Map<string, Map<number, string[]>>> => {
  const result = await getCassandraClient().execute(SELECT_VOTES_CQL, [messageIds], { prepare: true });
  const byMessage = new Map<string, Map<number, string[]>>();
  for (const row of result.rows) {
    const messageId = String(row.get('message_id'));
    const answerId = row.get('answer_id') as number;
    const votes = byMessage.get(messageId) ?? new Map<number, string[]>();
    votes.set(answerId, [...(votes.get(answerId) ?? []), String(row.get('user_id'))]);
    byMessage.set(messageId, votes);
  }
  return byMessage;
};

/** Encuestas (con sus votos) de los mensajes dados. Los que no tienen encuesta no aparecen. */
export const getPolls = async (messageIds: string[]): Promise<Map<string, Poll>> => {
  if (messageIds.length === 0) return new Map();
  const [stored, votes] = await Promise.all([loadStoredPolls(messageIds), loadVotes(messageIds)]);
  const now = new Date();
  const polls = new Map<string, Poll>();
  for (const [messageId, poll] of stored) {
    polls.set(messageId, toWirePoll(poll, votes.get(messageId) ?? new Map(), now));
  }
  return polls;
};

/** Mensaje con encuesta que no existe, está borrado o es de otro canal. */
export class PollNotFoundError extends Error {
  constructor(message = 'poll not found') {
    super(message);
    this.name = 'PollNotFoundError';
  }
}

/** La encuesta ya terminó: no admite votos ni se puede volver a terminar. */
export class PollEndedError extends Error {
  constructor(message = 'poll has ended') {
    super(message);
    this.name = 'PollEndedError';
  }
}

/** Solo el autor puede terminar su encuesta. */
export class PollForbiddenError extends Error {
  constructor(message = 'only the author can end the poll') {
    super(message);
    this.name = 'PollForbiddenError';
  }
}

/** El voto nombra respuestas que no existen, o varias en una encuesta de una sola. */
export class InvalidVoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidVoteError';
  }
}

interface PollTarget {
  authorId: string;
  poll: StoredPoll;
}

/** Encuesta viva de un mensaje del canal; si no, PollNotFoundError. */
const loadPollTarget = async (channelId: string, messageId: string): Promise<PollTarget> => {
  const client = getCassandraClient();
  const index = (await client.execute(SELECT_MESSAGE_INDEX_CQL, [messageId], { prepare: true })).first();
  if (!index || String(index.get('channel_id')) !== channelId.toLowerCase()) {
    throw new PollNotFoundError();
  }
  const row = (
    await client.execute(
      SELECT_MESSAGE_STATE_CQL,
      [index.get('channel_id'), index.get('bucket'), messageId],
      { prepare: true },
    )
  ).first();
  if (!row || row.get('deleted') === true || row.get('has_poll') !== true) {
    throw new PollNotFoundError();
  }
  const poll = (await loadStoredPolls([messageId])).get(messageId);
  if (!poll) throw new PollNotFoundError();
  return { authorId: String(index.get('author_id')), poll };
};

const reloadPoll = async (messageId: string): Promise<Poll> => {
  const poll = (await getPolls([messageId])).get(messageId);
  if (!poll) throw new PollNotFoundError();
  return poll;
};

export interface VotePollInput {
  channelId: string;
  messageId: string;
  userId: string;
  /** Respuestas elegidas; [] quita el voto. Reemplaza el voto anterior del usuario. */
  answerIds: number[];
}

/**
 * Guarda el voto de un usuario (reemplaza el anterior, como en Discord). Solo
 * escribe la diferencia con lo que ya tenía, así un reintento no cambia nada.
 */
export const votePoll = async ({ channelId, messageId, userId, answerIds }: VotePollInput): Promise<Poll> => {
  const { poll } = await loadPollTarget(channelId, messageId);
  if (pollEndedAt(poll)) throw new PollEndedError();

  const chosen = [...new Set(answerIds)];
  const validIds = new Set(poll.answers.map((answer) => answer.answerId));
  if (chosen.some((answerId) => !validIds.has(answerId))) {
    throw new InvalidVoteError('answerIds must be answers of this poll');
  }
  if (!poll.allowMultiselect && chosen.length > 1) {
    throw new InvalidVoteError('this poll allows a single answer');
  }

  const client = getCassandraClient();
  const current = new Set(
    (await client.execute(SELECT_USER_VOTES_CQL, [messageId, userId], { prepare: true })).rows.map(
      (row) => row.get('answer_id') as number,
    ),
  );
  const toAdd = chosen.filter((answerId) => !current.has(answerId));
  const toRemove = [...current].filter((answerId) => !chosen.includes(answerId));
  if (toAdd.length > 0 || toRemove.length > 0) {
    // Misma partición: el batch es atómico, nadie ve el voto a medio cambiar.
    await client.batch(
      [
        ...toRemove.map((answerId) => ({ query: DELETE_VOTE_CQL, params: [messageId, userId, answerId] })),
        ...toAdd.map((answerId) => ({ query: INSERT_VOTE_CQL, params: [messageId, userId, answerId] })),
      ],
      { prepare: true },
    );
  }
  logger.info({ channelId, messageId, userId, answers: chosen.length }, 'poll vote saved');
  return reloadPoll(messageId);
};

/** El autor termina la encuesta antes de tiempo. */
export const endPoll = async ({
  channelId,
  messageId,
  userId,
}: Omit<VotePollInput, 'answerIds'>): Promise<Poll> => {
  const { authorId, poll } = await loadPollTarget(channelId, messageId);
  if (authorId !== userId.toLowerCase()) throw new PollForbiddenError();
  if (pollEndedAt(poll)) throw new PollEndedError();
  await getCassandraClient().execute(END_POLL_CQL, [new Date(), messageId], { prepare: true });
  logger.info({ channelId, messageId }, 'poll ended by author');
  return reloadPoll(messageId);
};

/** Borra la encuesta y sus votos (purga física del mensaje o del canal). */
export const purgePoll = async (messageId: string): Promise<void> => {
  const client = getCassandraClient();
  await client.execute(DELETE_VOTES_CQL, [messageId], { prepare: true });
  await client.execute(DELETE_POLL_CQL, [messageId], { prepare: true });
};
