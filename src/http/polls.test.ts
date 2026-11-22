import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PollNotEditableError } from '../data/messages.js';
import { PollEndedError, PollForbiddenError, PollNotFoundError } from '../data/polls.js';
import type * as ActivityModule from '../data/activity.js';
import type * as ChannelsModule from '../data/channels.js';
import type * as MembershipModule from '../infra/membership.js';
import type * as MessagesModule from '../data/messages.js';
import type * as PollsModule from '../data/polls.js';

const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  checkChannelMembership: vi.fn(),
  resolveMentions: vi.fn(),
  sendMessage: vi.fn(),
  editMessage: vi.fn(),
  votePoll: vi.fn(),
  endPoll: vi.fn(),
  publishEvent: vi.fn(),
  purgeMessage: vi.fn(),
  recordActivityMessage: vi.fn(),
}));

vi.mock('../data/activity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ActivityModule>()),
  recordActivityMessage: mocks.recordActivityMessage,
}));
vi.mock('../data/purge.js', () => ({ purgeMessage: mocks.purgeMessage }));
vi.mock('../data/channels.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ChannelsModule>()),
  isChannelDeleted: mocks.isChannelDeleted,
}));
vi.mock('../infra/membership.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MembershipModule>()),
  checkChannelMembership: mocks.checkChannelMembership,
}));
vi.mock('../infra/mentions.js', () => ({ resolveMentions: mocks.resolveMentions }));
vi.mock('../data/messages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MessagesModule>()),
  sendMessage: mocks.sendMessage,
  editMessage: mocks.editMessage,
}));
vi.mock('../data/polls.js', async (importOriginal) => ({
  ...(await importOriginal<typeof PollsModule>()),
  votePoll: mocks.votePoll,
  endPoll: mocks.endPoll,
}));
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));

import { createApp } from './server.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const SERVER_ID = '99999999-8888-4777-8666-555555555555';
const AUTHOR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const MESSAGE_ID = '0b1c7e40-c6d1-11f0-8de9-0242ac120002';

const app = createApp();

const POLL_BODY = {
  question: '¿Pizza o empanadas?',
  answers: [{ text: 'Pizza', emoji: '🍕' }, { text: 'Empanadas' }],
  allowMultiselect: false,
  durationHours: 24,
};

const poll = {
  question: '¿Pizza o empanadas?',
  answers: [
    { answerId: 1, text: 'Pizza', emoji: '🍕', voterIds: [AUTHOR] },
    { answerId: 2, text: 'Empanadas', emoji: null, voterIds: [] },
  ],
  allowMultiselect: false,
  expiresAt: '2026-11-23T00:00:00.000Z',
  endedAt: null,
};

const createdMessage = {
  messageId: MESSAGE_ID,
  channelId: CHANNEL,
  authorId: AUTHOR,
  content: POLL_BODY.question,
  mentions: [],
  mentionedRoles: [],
  mentionsEveryone: false,
  replyTo: null,
  poll,
  edited: false,
  deleted: false,
  createdAt: '2026-11-22T00:00:00.000Z',
  reactionsCount: 0,
  clientMsgId: 'client-poll',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isChannelDeleted.mockResolvedValue(false);
  mocks.checkChannelMembership.mockResolvedValue({
    allowed: true,
    permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
    serverId: SERVER_ID,
  });
  mocks.sendMessage.mockResolvedValue({ message: createdMessage, wasReplayed: false });
  mocks.votePoll.mockResolvedValue(poll);
  mocks.endPoll.mockResolvedValue({ ...poll, endedAt: '2026-11-22T01:00:00.000Z' });
});

describe('POST /channels/:channelId/messages con poll', () => {
  const send = (body: Record<string, unknown>) =>
    request(app)
      .post(`/channels/${CHANNEL}/messages`)
      .set('x-user-id', AUTHOR)
      .send({ clientMsgId: 'client-poll', ...body });

  it('crea la encuesta con la pregunta como content, sin menciones, y la publica', async () => {
    const res = await send({ content: 'ignorado <@bbbbbbbb-cccc-dddd-eeee-ffffffffffff>', poll: POLL_BODY });

    expect(res.status).toBe(201);
    expect(res.body.poll).toEqual(poll);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: '¿Pizza o empanadas?',
        mentions: [],
        poll: {
          question: '¿Pizza o empanadas?',
          answers: [
            { text: 'Pizza', emoji: '🍕' },
            { text: 'Empanadas', emoji: null },
          ],
          allowMultiselect: false,
          durationHours: 24,
        },
      }),
    );
    expect(mocks.resolveMentions).not.toHaveBeenCalled();
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'message.created',
      expect.objectContaining({ messageId: MESSAGE_ID, poll }),
    );
  });

  it.each([
    ['sin pregunta', { ...POLL_BODY, question: '' }],
    ['pregunta de más de 300', { ...POLL_BODY, question: 'x'.repeat(301) }],
    ['una sola respuesta', { ...POLL_BODY, answers: [{ text: 'Sola' }] }],
    ['once respuestas', { ...POLL_BODY, answers: Array.from({ length: 11 }, (_, i) => ({ text: `R${i}` })) }],
    ['respuesta de más de 55', { ...POLL_BODY, answers: [{ text: 'x'.repeat(56) }, { text: 'b' }] }],
    ['respuesta vacía', { ...POLL_BODY, answers: [{ text: '  ' }, { text: 'b' }] }],
    ['duración que Discord no ofrece', { ...POLL_BODY, durationHours: 5 }],
    ['allowMultiselect no booleano', { ...POLL_BODY, allowMultiselect: 'sí' }],
  ])('400 invalid_poll: %s', async (_name, body) => {
    const res = await send({ poll: body });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_poll');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('una encuesta no puede ser una respuesta', async () => {
    const res = await send({ poll: POLL_BODY, replyToMessageId: MESSAGE_ID });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_poll');
  });

  it('filtra palabras prohibidas también en las respuestas', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true,
      permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
      serverId: SERVER_ID,
      blockedWords: ['empanadas'],
    });

    const res = await send({ poll: { ...POLL_BODY, question: '¿Qué comemos?' } });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('blocked_words');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('sin SEND_MESSAGES no se puede crear', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: true, permissions: ['VIEW_CHANNEL'] });

    const res = await send({ poll: POLL_BODY });

    expect(res.status).toBe(403);
  });
});

describe('PATCH de una encuesta', () => {
  it('400 poll_not_editable', async () => {
    mocks.editMessage.mockRejectedValue(new PollNotEditableError());

    const res = await request(app)
      .patch(`/channels/${CHANNEL}/messages/${MESSAGE_ID}`)
      .set('x-user-id', AUTHOR)
      .send({ content: 'otra pregunta' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('poll_not_editable');
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
});

describe('PUT /channels/:channelId/messages/:messageId/poll/votes', () => {
  const vote = (body: unknown) =>
    request(app)
      .put(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/poll/votes`)
      .set('x-user-id', AUTHOR)
      .send(body as object);

  it('guarda el voto, devuelve la encuesta y publica poll.updated', async () => {
    const res = await vote({ answerIds: [1] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ channelId: CHANNEL, messageId: MESSAGE_ID, poll });
    expect(mocks.votePoll).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: AUTHOR,
      answerIds: [1],
    });
    expect(mocks.publishEvent).toHaveBeenCalledWith('poll.updated', {
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: AUTHOR,
      poll,
      serverId: SERVER_ID,
    });
  });

  it.each([[{}], [{ answerIds: [] }], [{ answerIds: ['1'] }], [{ answerIds: [1.5] }]])(
    '400 invalid_answers con %j',
    async (body) => {
      const res = await vote(body);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_answers');
      expect(mocks.publishEvent).not.toHaveBeenCalled();
    },
  );

  it('409 poll_ended si la encuesta ya terminó', async () => {
    mocks.votePoll.mockRejectedValue(new PollEndedError());

    const res = await vote({ answerIds: [1] });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('poll_ended');
  });

  it('404 si el mensaje no es una encuesta viva del canal', async () => {
    mocks.votePoll.mockRejectedValue(new PollNotFoundError());

    const res = await vote({ answerIds: [1] });

    expect(res.status).toBe(404);
  });

  it('403 si no es miembro del canal', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: false, permissions: [] });

    const res = await vote({ answerIds: [1] });

    expect(res.status).toBe(403);
    expect(mocks.votePoll).not.toHaveBeenCalled();
  });

  it('un miembro aislado no puede votar', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true,
      permissions: ['VIEW_CHANNEL'],
      timedOutUntil: '2099-01-01T00:00:00.000Z',
    });

    const res = await vote({ answerIds: [1] });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('member_timed_out');
  });

  it('400 si messageId no es un id de mensaje', async () => {
    const res = await request(app)
      .put(`/channels/${CHANNEL}/messages/no-es-un-id/poll/votes`)
      .set('x-user-id', AUTHOR)
      .send({ answerIds: [1] });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_message_id');
  });
});

describe('DELETE /channels/:channelId/messages/:messageId/poll/votes', () => {
  it('quita el voto (aunque el miembro esté aislado)', async () => {
    mocks.checkChannelMembership.mockResolvedValue({
      allowed: true,
      permissions: ['VIEW_CHANNEL'],
      timedOutUntil: '2099-01-01T00:00:00.000Z',
    });

    const res = await request(app)
      .delete(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/poll/votes`)
      .set('x-user-id', AUTHOR);

    expect(res.status).toBe(200);
    expect(mocks.votePoll).toHaveBeenCalledWith(expect.objectContaining({ answerIds: [] }));
    expect(mocks.publishEvent).toHaveBeenCalledWith('poll.updated', expect.anything());
  });
});

describe('POST /channels/:channelId/messages/:messageId/poll/end', () => {
  const end = () =>
    request(app)
      .post(`/channels/${CHANNEL}/messages/${MESSAGE_ID}/poll/end`)
      .set('x-user-id', AUTHOR);

  it('el autor la termina y se publica con endedAt', async () => {
    const res = await end();

    expect(res.status).toBe(200);
    expect(res.body.poll.endedAt).toBe('2026-11-22T01:00:00.000Z');
    expect(mocks.publishEvent).toHaveBeenCalledWith(
      'poll.updated',
      expect.objectContaining({ poll: expect.objectContaining({ endedAt: '2026-11-22T01:00:00.000Z' }) }),
    );
  });

  it('403 si no es el autor', async () => {
    mocks.endPoll.mockRejectedValue(new PollForbiddenError());

    const res = await end();

    expect(res.status).toBe(403);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it('409 si ya había terminado', async () => {
    mocks.endPoll.mockRejectedValue(new PollEndedError());

    const res = await end();

    expect(res.status).toBe(409);
  });
});
