import { types } from 'cassandra-driver';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./search-index.js', () => ({ indexSearchDocument: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./media-gallery-index.js', () => ({
  indexMessageMedia: vi.fn().mockResolvedValue(undefined),
  unindexMessageMedia: vi.fn().mockResolvedValue(undefined),
}));

const REPLIED = '0b1c7e40-c6d1-11f0-8de9-0242ac120002';
const replyRef = vi.hoisted(() => ({
  messageId: '0b1c7e40-c6d1-11f0-8de9-0242ac120002',
  authorId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  content: 'el original',
  mentions: [] as string[],
  deleted: false,
}));
vi.mock('./replies.js', () => ({
  getReplyReferences: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, { ...replyRef, messageId: id }]))),
}));

const state = vi.hoisted(() => ({
  idempotencyApplied: true as boolean,
  storedContextRaw: undefined as string | undefined,
  byChannelRow: undefined as Record<string, unknown> | undefined,
  indexRow: undefined as Record<string, unknown> | undefined,
  currentRow: undefined as Record<string, unknown> | undefined,
  countRow: undefined as Record<string, unknown> | undefined,
  executed: [] as string[],
  params: [] as unknown[][],
}));

vi.mock('../infra/cassandra.js', () => {
  const row = (raw: Record<string, unknown> | undefined) => ({
    first: () => (raw === undefined ? null : { get: (c: string) => raw[c] }),
    wasApplied: () => false,
  });

  return {
    getCassandraClient: () => ({
      execute: vi.fn(async (cql: string, params?: unknown[]) => {
        state.executed.push(cql);
        state.params.push(params ?? []);
        if (cql.includes('idempotency_store')) {
          return {
            wasApplied: () => state.idempotencyApplied,
            first: () =>
              state.storedContextRaw === undefined
                ? null
                : { get: (c: string) => (c === 'context' ? state.storedContextRaw : null) },
          };
        }
        if (cql.includes('messages_by_id')) {
          return row(state.indexRow);
        }
        if (cql.includes('COUNT(*)')) {
          return row(state.countRow);
        }
        if (cql.includes('messages_by_channel')) {
          return row(state.currentRow ?? state.byChannelRow);
        }
        return { wasApplied: () => true, first: () => null };
      }),
    }),
  };
});

import {
  createSystemMessage,
  ForbiddenMessageActionError,
  ForwardedNotEditableError,
  PollNotEditableError,
  SystemMessageNotEditableError,
  deleteMessage,
  editMessage,
  getMessageForReport,
  sendMessage,
} from './messages.js';
import { indexSearchDocument } from './search-index.js';
import { indexMessageMedia, unindexMessageMedia } from './media-gallery-index.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const AUTHOR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER_AUTHOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const OTHER_CHANNEL = '66666666-7777-8888-9999-aaaaaaaaaaaa';
const MESSAGE_ID = types.TimeUuid.fromDate(new Date('2026-09-01T00:00:00.000Z'), 0);

const uuidRow = (value: string): types.Uuid => types.Uuid.fromString(value);

describe('sendMessage', () => {
  beforeEach(() => {
    state.idempotencyApplied = true;
    state.storedContextRaw = undefined;
    state.byChannelRow = undefined;
    state.indexRow = undefined;
    state.currentRow = undefined;
    state.countRow = undefined;
    state.executed = [];
    state.params = [];
  });

  /** Parámetros del INSERT en messages_by_channel. */
  const insertParams = () =>
    state.params[state.executed.findIndex((cql) => cql.includes('INSERT INTO') && cql.includes('messages_by_channel'))]!;

  it('guarda reply_to_message_id y devuelve la cita si es una respuesta', async () => {
    const result = await sendMessage({
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'respuesta',
      clientMsgId: 'client-reply',
      mentions: [],
      replyTo: replyRef,
    });

    expect(insertParams().at(-4)).toBe(REPLIED);
    expect(result.message.replyTo).toEqual(replyRef);
  });

  it('una encuesta guarda la encuesta antes que el mensaje y marca has_poll', async () => {
    const result = await sendMessage({
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: '¿Qué comemos?',
      clientMsgId: 'client-poll',
      mentions: [],
      poll: {
        question: '¿Qué comemos?',
        answers: [{ text: 'Pizza', emoji: null }, { text: 'Empanadas', emoji: null }],
        allowMultiselect: false,
        durationHours: 1,
      },
    });

    const pollAt = state.executed.findIndex((cql) => cql.includes('INSERT INTO') && cql.includes('polls_by_message'));
    const messageAt = state.executed.findIndex((cql) => cql.includes('INSERT INTO') && cql.includes('messages_by_channel'));
    expect(pollAt).toBeGreaterThan(-1);
    expect(pollAt).toBeLessThan(messageAt);
    expect(insertParams().at(-5)).toBe(true);
    expect(result.message.poll).toMatchObject({
      question: '¿Qué comemos?',
      answers: [{ answerId: 1, text: 'Pizza' }, { answerId: 2, text: 'Empanadas' }],
      endedAt: null,
    });
  });

  it('un mensaje sin encuesta no escribe has_poll (unset)', async () => {
    const result = await sendMessage({
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'hola',
      clientMsgId: 'client-plain',
      mentions: [],
    });

    expect(insertParams().at(-5)).toBe(types.unset);
    expect(result.message).not.toHaveProperty('poll');
  });

  it('un mensaje que no es respuesta no escribe la columna (unset, sin tombstone)', async () => {
    const result = await sendMessage({
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'hola',
      clientMsgId: 'client-plain',
      mentions: [],
    });

    expect(insertParams().at(-4)).toBe(types.unset);
    expect(result.message.replyTo).toBeNull();
  });

  it('el replay devuelve la cita guardada', async () => {
    state.idempotencyApplied = false;
    state.storedContextRaw = JSON.stringify({
      type: 'message.send',
      channelId: CHANNEL,
      bucket: 202609,
      messageId: MESSAGE_ID.toString(),
      status: 'persisted',
    });
    state.byChannelRow = {
      author_id: uuidRow(AUTHOR),
      content: 'respuesta',
      mentions: null,
      reply_to_message_id: types.TimeUuid.fromString(REPLIED),
      edited: false,
      deleted: false,
    };

    const result = await sendMessage({
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'respuesta',
      clientMsgId: 'client-reply',
      mentions: [],
    });

    expect(result.wasReplayed).toBe(true);
    expect(result.message.replyTo).toEqual({ ...replyRef, messageId: REPLIED });
  });

  const ATTACHMENT = {
    url: 'http://storage.test/discordia-media/attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png',
    name: 'foto.png',
    contentType: 'image/png',
    sizeBytes: 2048,
  };

  it('guarda los adjuntos como JSON y los devuelve', async () => {
    const result = await sendMessage({
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: '',
      clientMsgId: 'client-attach',
      mentions: [],
      attachments: [ATTACHMENT],
    });

    expect(state.executed.find((cql) => cql.includes('INSERT INTO') && cql.includes('messages_by_channel')))
      .toContain('attachments');
    expect(JSON.parse(insertParams().at(-3) as string)).toEqual([ATTACHMENT]);
    expect(result.message.attachments).toEqual([ATTACHMENT]);
  });

  it('sin adjuntos no escribe la columna (unset) y devuelve []', async () => {
    const result = await sendMessage({
      channelId: CHANNEL, authorId: AUTHOR, content: 'hola', clientMsgId: 'client-noattach', mentions: [],
    });

    expect(insertParams().at(-3)).toBe(types.unset);
    expect(result.message.attachments).toEqual([]);
  });

  it('un reenvío guarda la marca como JSON y la devuelve', async () => {
    const forwarded = { source: { channelId: CHANNEL, messageId: REPLIED, serverName: 'Discordia' } };
    const result = await sendMessage({
      channelId: CHANNEL, authorId: AUTHOR, content: 'hola', clientMsgId: 'client-fwd', mentions: [], forwarded,
    });

    expect(state.executed.find((cql) => cql.includes('INSERT INTO') && cql.includes('messages_by_channel')))
      .toContain('forwarded');
    expect(JSON.parse(insertParams().at(-2) as string)).toEqual(forwarded);
    expect(result.message.forwarded).toEqual(forwarded);
  });

  it('un mensaje común no escribe la columna forwarded ni la devuelve', async () => {
    const result = await sendMessage({
      channelId: CHANNEL, authorId: AUTHOR, content: 'hola', clientMsgId: 'client-plain', mentions: [],
    });

    expect(insertParams().at(-2)).toBe(types.unset);
    expect(result.message).not.toHaveProperty('forwarded');
  });

  it('los botones de un bot se guardan como JSON; sin botones la columna no se escribe', async () => {
    const components = [{ type: 'button' as const, id: 'music:skip', label: 'Saltar', emoji: '⏭️' }];
    const result = await sendMessage({
      channelId: CHANNEL, authorId: AUTHOR, content: 'sonando', clientMsgId: 'client-btn', mentions: [], components,
    });

    expect(JSON.parse(insertParams().at(-1) as string)).toEqual(components);
    expect(result.message.components).toEqual(components);

    await sendMessage({
      channelId: CHANNEL, authorId: AUTHOR, content: 'hola', clientMsgId: 'client-nobtn', mentions: [],
    });
    const inserts = state.executed
      .map((cql, index) => (cql.includes('INSERT INTO') && cql.includes('messages_by_channel') ? index : -1))
      .filter((index) => index >= 0);
    const lastInsert = inserts[inserts.length - 1]!;
    expect(state.params[lastInsert]!.at(-1)).toBe(types.unset);
  });

  it('el replay de un reenvío devuelve la marca guardada', async () => {
    state.idempotencyApplied = false;
    state.storedContextRaw = JSON.stringify({
      type: 'message.send', channelId: CHANNEL, bucket: 202609,
      messageId: MESSAGE_ID.toString(), status: 'persisted',
    });
    state.byChannelRow = {
      author_id: uuidRow(AUTHOR), content: 'hola', mentions: null,
      forwarded: JSON.stringify({ source: null }), edited: false, deleted: false,
    };

    const result = await sendMessage({
      channelId: CHANNEL, authorId: AUTHOR, content: 'hola', clientMsgId: 'client-fwd', mentions: [],
    });

    expect(result.message.forwarded).toEqual({ source: null });
  });

  it('el replay devuelve los adjuntos guardados', async () => {
    state.idempotencyApplied = false;
    state.storedContextRaw = JSON.stringify({
      type: 'message.send', channelId: CHANNEL, bucket: 202609,
      messageId: MESSAGE_ID.toString(), status: 'persisted',
    });
    state.byChannelRow = {
      author_id: uuidRow(AUTHOR), content: '', mentions: null,
      attachments: JSON.stringify([ATTACHMENT]), edited: false, deleted: false,
    };

    const result = await sendMessage({
      channelId: CHANNEL, authorId: AUTHOR, content: '', clientMsgId: 'client-attach', mentions: [],
    });

    expect(result.wasReplayed).toBe(true);
    expect(result.message.attachments).toEqual([ATTACHMENT]);
    // El reintento repara la galería si la indexación había fallado.
    expect(indexMessageMedia).toHaveBeenLastCalledWith({
      channelId: CHANNEL, messageId: MESSAGE_ID.toString(), attachments: [ATTACHMENT], deleted: false,
    });
  });

  it('un mensaje borrado se entrega sin adjuntos', async () => {
    state.idempotencyApplied = false;
    state.storedContextRaw = JSON.stringify({
      type: 'message.send', channelId: CHANNEL, bucket: 202609,
      messageId: MESSAGE_ID.toString(), status: 'persisted',
    });
    state.byChannelRow = {
      author_id: uuidRow(AUTHOR), content: '', mentions: null,
      attachments: JSON.stringify([ATTACHMENT]), edited: false, deleted: true,
    };

    const result = await sendMessage({
      channelId: CHANNEL, authorId: AUTHOR, content: '', clientMsgId: 'client-attach', mentions: [],
    });

    expect(result.message.attachments).toEqual([]);
  });

  it('persiste con LWT y devuelve el mensaje nuevo (wasReplayed=false)', async () => {
    const result = await sendMessage({
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'hola',
      clientMsgId: 'client-1',
      mentions: [OTHER_AUTHOR],
      mentionsEveryone: true,
    });

    expect(result.wasReplayed).toBe(false);
    expect(result.message).toMatchObject({
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'hola',
      mentions: [OTHER_AUTHOR],
      mentionsEveryone: true,
      edited: false,
      deleted: false,
      reactionsCount: 0,
      clientMsgId: 'client-1',
    });
    expect(result.message.createdAt).toMatch(/\.\d{3}Z$/);
    expect(state.executed.some((cql) => cql.includes('idempotency_store'))).toBe(true);
    expect(state.executed.some((cql) => cql.includes('messages_by_channel'))).toBe(true);
    expect(state.executed.some((cql) => cql.includes('mentions_everyone'))).toBe(true);
    expect(state.executed.some((cql) => cql.includes('messages_by_id'))).toBe(true);
    expect(indexSearchDocument).toHaveBeenLastCalledWith({ channelId: CHANNEL,
      messageId: result.message.messageId, authorId: AUTHOR, content: 'hola' });
    expect(indexMessageMedia).toHaveBeenLastCalledWith({
      channelId: CHANNEL, messageId: result.message.messageId, attachments: [],
    });
  });

  it('reproduce (wasReplayed=true) cuando el clientMsgId ya fue procesado', async () => {
    state.idempotencyApplied = false;
    const context = JSON.stringify({
      type: 'message.send',
      channelId: CHANNEL,
      bucket: 202609,
      messageId: MESSAGE_ID.toString(),
      status: 'persisted',
    });
    state.storedContextRaw = context;
    state.byChannelRow = {
      author_id: uuidRow(AUTHOR),
      content: 'previo',
      mentions: [uuidRow(OTHER_AUTHOR)],
      mentions_everyone: true,
      edited: true,
      deleted: false,
    };

    const result = await sendMessage({
      channelId: 'cualquier-canal',
      authorId: AUTHOR,
      content: 'ignored',
      clientMsgId: 'client-1',
      mentions: [],
    });

    expect(result.wasReplayed).toBe(true);
    expect(indexSearchDocument).toHaveBeenLastCalledWith({ channelId: CHANNEL,
      messageId: MESSAGE_ID.toString(), authorId: AUTHOR, content: 'previo', deleted: false });
    expect(result.message).toMatchObject({
      messageId: MESSAGE_ID.toString(),
      channelId: CHANNEL,
      content: 'previo',
      mentions: [OTHER_AUTHOR],
      mentionsEveryone: true,
      edited: true,
      deleted: false,
      clientMsgId: 'client-1',
    });
  });

  it('redacta el replay si el mensaje persistido tiene deleted=true', async () => {
    state.idempotencyApplied = false;
    const context = JSON.stringify({
      type: 'message.send',
      channelId: CHANNEL,
      bucket: 202609,
      messageId: MESSAGE_ID.toString(),
      status: 'persisted',
    });
    state.storedContextRaw = context;
    state.byChannelRow = {
      author_id: uuidRow(AUTHOR),
      content: 'contenido real que no debería salir',
      mentions: [uuidRow(OTHER_AUTHOR)],
      edited: true,
      deleted: true,
    };

    const result = await sendMessage({
      channelId: 'cualquier-canal',
      authorId: AUTHOR,
      content: 'ignored',
      clientMsgId: 'client-1',
      mentions: [],
    });

    expect(result.wasReplayed).toBe(true);
    expect(result.message).toMatchObject({
      content: '',
      mentions: [],
      reactionsCount: 0,
      deleted: true,
    });
  });

  it('falla si el idempotency row no tiene context (corrupción)', async () => {
    state.idempotencyApplied = false;
    state.storedContextRaw = undefined;

    await expect(
      sendMessage({
        channelId: CHANNEL,
        authorId: AUTHOR,
        content: 'hola',
        clientMsgId: 'client-x',
        mentions: [],
      }),
    ).rejects.toThrow('has no context');
  });
});

describe('editMessage', () => {
  beforeEach(() => {
    state.indexRow = undefined;
    state.currentRow = undefined;
    state.countRow = undefined;
    state.executed = [];
    vi.mocked(indexSearchDocument).mockClear();
  });

  it('authorizes using persisted history after ownership, before any write or indexing', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { content: 'histórico', deleted: false };
    const authorizeContent = vi.fn().mockRejectedValue(new Error('Premium unavailable'));
    const input = { channelId: CHANNEL, messageId: MESSAGE_ID.toString(), authorId: AUTHOR,
      newContent: 'nuevo', authorizeContent };
    await expect(editMessage(input)).rejects.toThrow('Premium unavailable');
    expect(authorizeContent).toHaveBeenCalledExactlyOnceWith('nuevo', 'histórico');
    expect(state.executed.every((cql) => cql.includes('SELECT'))).toBe(true);
    expect(indexSearchDocument).not.toHaveBeenCalled();
    authorizeContent.mockClear();
    await expect(editMessage({ ...input, authorId: OTHER_AUTHOR })).rejects.toBeInstanceOf(ForbiddenMessageActionError);
    expect(authorizeContent).not.toHaveBeenCalled();
  });

  it('devuelve null sin escribir si el mensaje es de otro canal, aun siendo el autor', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { content: 'original', deleted: false };

    await expect(
      editMessage({
        channelId: OTHER_CHANNEL,
        messageId: MESSAGE_ID.toString(),
        authorId: AUTHOR,
        newContent: 'x',
      }),
    ).resolves.toBeNull();
    expect(state.executed.every((cql) => cql.includes('SELECT'))).toBe(true);
    expect(indexSearchDocument).not.toHaveBeenCalled();
  });

  it('devuelve null si el mensaje no existe', async () => {
    state.indexRow = undefined;
    await expect(
      editMessage({ channelId: CHANNEL, messageId: MESSAGE_ID.toString(), authorId: AUTHOR, newContent: 'x' }),
    ).resolves.toBeNull();
  });

  it('rechaza si el autor no coincide', async () => {
    state.indexRow = {
      channel_id: uuidRow(CHANNEL),
      bucket: 202609,
      author_id: uuidRow(AUTHOR),
    };
    await expect(
      editMessage({
        channelId: CHANNEL,
        messageId: MESSAGE_ID.toString(),
        authorId: OTHER_AUTHOR,
        newContent: 'x',
      }),
    ).rejects.toBeInstanceOf(ForbiddenMessageActionError);
  });

  it('no edita una encuesta', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { has_poll: true, deleted: false };

    await expect(
      editMessage({ channelId: CHANNEL, messageId: MESSAGE_ID.toString(), authorId: AUTHOR, newContent: 'x' }),
    ).rejects.toBeInstanceOf(PollNotEditableError);
    expect(state.executed.some((cql) => cql.includes('UPDATE'))).toBe(false);
  });

  it('no edita un aviso del sistema', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { system_type: 'pin', deleted: false };

    await expect(
      editMessage({ channelId: CHANNEL, messageId: MESSAGE_ID.toString(), authorId: AUTHOR, newContent: 'x' }),
    ).rejects.toBeInstanceOf(SystemMessageNotEditableError);
    expect(state.executed.some((cql) => cql.includes('UPDATE'))).toBe(false);
  });

  it('no edita un mensaje reenviado', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { forwarded: JSON.stringify({ source: null }), deleted: false };

    await expect(
      editMessage({ channelId: CHANNEL, messageId: MESSAGE_ID.toString(), authorId: AUTHOR, newContent: 'x' }),
    ).rejects.toBeInstanceOf(ForwardedNotEditableError);
    expect(state.executed.some((cql) => cql.includes('UPDATE'))).toBe(false);
  });

  it('actualiza el contenido y devuelve el mensaje editado con reactionsCount', async () => {
    state.indexRow = {
      channel_id: uuidRow(CHANNEL),
      bucket: 202609,
      author_id: uuidRow(AUTHOR),
    };
    state.currentRow = {
      deleted: false,
      mentions: [uuidRow(OTHER_AUTHOR)],
      mentions_everyone: true,
    };
    state.countRow = { count: types.Long.fromNumber(5) };

    const result = await editMessage({
      channelId: CHANNEL,
      messageId: MESSAGE_ID.toString(),
      authorId: AUTHOR,
      newContent: 'nuevo texto',
    });
    expect(result?.replyTo).toBeNull();

    expect(result).toMatchObject({
      messageId: MESSAGE_ID.toString(),
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'nuevo texto',
      mentions: [OTHER_AUTHOR],
      mentionsEveryone: true,
      edited: true,
      deleted: false,
      reactionsCount: 5,
    });
    expect(state.executed.some((cql) => cql.includes('UPDATE') && cql.includes('content'))).toBe(true);
    expect(indexSearchDocument).toHaveBeenLastCalledWith({ channelId: CHANNEL,
      messageId: MESSAGE_ID.toString(), authorId: AUTHOR, content: 'nuevo texto', deleted: false });
  });

  it('does not commit an edit when its new search postings cannot be persisted', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { deleted: false };
    vi.mocked(indexSearchDocument).mockRejectedValueOnce(new Error('index unavailable'));
    await expect(editMessage({ channelId: CHANNEL, messageId: MESSAGE_ID.toString(), authorId: AUTHOR, newContent: 'nuevo' }))
      .rejects.toThrow('index unavailable');
    expect(state.executed.some((cql) => cql.includes('UPDATE') && cql.includes('content'))).toBe(false);
  });

  it('redacta la respuesta si el mensaje ya estaba deleted=true (permite editar igual)', async () => {
    state.indexRow = {
      channel_id: uuidRow(CHANNEL),
      bucket: 202609,
      author_id: uuidRow(AUTHOR),
    };
    state.currentRow = { deleted: true, mentions: [uuidRow(OTHER_AUTHOR)] };
    state.countRow = { count: types.Long.fromNumber(3) };

    const result = await editMessage({
      channelId: CHANNEL,
      messageId: MESSAGE_ID.toString(),
      authorId: AUTHOR,
      newContent: 'nuevo texto',
    });

    expect(result).toMatchObject({
      content: '',
      mentions: [],
      reactionsCount: 0,
      deleted: true,
      edited: true,
    });
    expect(state.executed.some((cql) => cql.includes('UPDATE') && cql.includes('content'))).toBe(true);
  });
});

describe('deleteMessage', () => {
  const target = {
    channelId: CHANNEL,
    messageId: MESSAGE_ID.toString(),
    canManageMessages: false,
  };
  /** Parámetros del UPDATE que marca el borrado. */
  const deletedParams = () =>
    state.params[state.executed.findIndex((cql) => cql.includes('deleted = true'))];
  beforeEach(() => {
    state.indexRow = undefined;
    state.currentRow = undefined;
    state.executed = [];
    state.params = [];
  });

  it('devuelve null sin escribir si el mensaje es de otro canal, aun siendo el autor', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { content: 'original', edited: false };

    await expect(
      deleteMessage({ ...target, channelId: OTHER_CHANNEL, userId: AUTHOR, canManageMessages: true }),
    ).resolves.toBeNull();
    expect(state.executed.every((cql) => cql.includes('SELECT'))).toBe(true);
  });

  it('devuelve null si el mensaje no existe', async () => {
    state.indexRow = undefined;
    await expect(deleteMessage({ ...target, userId: AUTHOR })).resolves.toBeNull();
  });

  it('rechaza si el autor no coincide', async () => {
    state.indexRow = {
      channel_id: uuidRow(CHANNEL),
      bucket: 202609,
      author_id: uuidRow(AUTHOR),
    };
    await expect(
      deleteMessage({ ...target, userId: OTHER_AUTHOR }),
    ).rejects.toBeInstanceOf(ForbiddenMessageActionError);
    expect(deletedParams()).toBeUndefined();
  });

  it('quien gestiona mensajes elimina uno ajeno sin cambiar el autor', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { content: 'ajeno', edited: true, deleted: false };

    await expect(
      deleteMessage({ ...target, userId: OTHER_AUTHOR, canManageMessages: true }),
    ).resolves.toEqual({
      channelId: CHANNEL,
      authorId: AUTHOR,
      deletedBy: OTHER_AUTHOR,
      edited: true,
      attachments: [],
    });
    expect(deletedParams()).toEqual([OTHER_AUTHOR, CHANNEL, 202609, MESSAGE_ID.toString()]);
  });

  it.each([
    ['con deleted_by guardado', uuidRow(OTHER_AUTHOR), OTHER_AUTHOR],
    ['eliminado antes de la columna: fue su autor', null, AUTHOR],
  ])('repetir el borrado no pisa quién lo eliminó (%s)', async (_name, deletedBy, expected) => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { content: 'x', edited: false, deleted: true, deleted_by: deletedBy };

    const result = await deleteMessage({ ...target, userId: AUTHOR });
    expect(result?.deletedBy).toBe(expected);
    expect(deletedParams()).toBeUndefined();
  });

  it('hace soft delete y devuelve el resultado', async () => {
    state.indexRow = {
      channel_id: uuidRow(CHANNEL),
      bucket: 202609,
      author_id: uuidRow(AUTHOR),
    };
    state.currentRow = { content: 'a borrar', edited: false };

    const result = await deleteMessage({ ...target, userId: AUTHOR });

    expect(result).toEqual({
      channelId: CHANNEL,
      authorId: AUTHOR,
      deletedBy: AUTHOR,
      edited: false,
      attachments: [],
    });
    expect(deletedParams()).toEqual([AUTHOR, CHANNEL, 202609, MESSAGE_ID.toString()]);
  });

  it('saca el mensaje de la galería con los adjuntos que tenía', async () => {
    const ATTACHMENT = {
      url: 'http://media/attachment/a.png', name: 'a.png', contentType: 'image/png', sizeBytes: 10,
    };
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { content: '', edited: false, attachments: JSON.stringify([ATTACHMENT]) };

    await deleteMessage({ ...target, userId: AUTHOR });

    expect(unindexMessageMedia).toHaveBeenLastCalledWith({
      channelId: CHANNEL, messageId: MESSAGE_ID.toString(), attachments: [ATTACHMENT],
    });
  });

  it('si sacarlo de la galería falla, el borrado igual responde', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { content: 'x', edited: false };
    vi.mocked(unindexMessageMedia).mockRejectedValueOnce(new Error('cassandra down'));

    await expect(deleteMessage({ ...target, userId: AUTHOR })).resolves.toMatchObject({
      deletedBy: AUTHOR,
    });
  });
});

describe('getMessageForReport', () => {
  beforeEach(() => {
    state.indexRow = undefined;
    state.currentRow = undefined;
    state.executed = [];
  });

  it('devuelve null si el mensaje no existe', async () => {
    await expect(getMessageForReport(MESSAGE_ID.toString())).resolves.toBeNull();
  });

  it('devuelve canal, autor y contenido vigente', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { author_id: uuidRow(AUTHOR), content: 'texto editado', deleted: false };
    await expect(getMessageForReport(MESSAGE_ID.toString())).resolves.toEqual({
      messageId: MESSAGE_ID.toString(),
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: 'texto editado',
      attachments: [],
      createdAt: '2026-09-01T00:00:00.000Z',
    });
  });

  it('incluye los adjuntos (imágenes, GIFs y archivos) del mensaje', async () => {
    const ATTACHMENT = {
      url: 'https://media.example/attachment/a.png',
      name: 'a.png',
      contentType: 'image/png',
      sizeBytes: 10,
    };
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = {
      author_id: uuidRow(AUTHOR),
      content: '',
      attachments: JSON.stringify([ATTACHMENT]),
      deleted: false,
    };
    await expect(getMessageForReport(MESSAGE_ID.toString())).resolves.toMatchObject({
      content: '',
      attachments: [ATTACHMENT],
    });
  });

  it('trata un mensaje borrado como inexistente', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = { author_id: uuidRow(AUTHOR), content: 'x', deleted: true };
    await expect(getMessageForReport(MESSAGE_ID.toString())).resolves.toBeNull();
  });
});

describe('editMessage de una respuesta', () => {
  it('devuelve la cita vigente', async () => {
    state.indexRow = { channel_id: uuidRow(CHANNEL), bucket: 202609, author_id: uuidRow(AUTHOR) };
    state.currentRow = {
      deleted: false,
      mentions: null,
      reply_to_message_id: types.TimeUuid.fromString(REPLIED),
    };
    state.countRow = { count: types.Long.fromNumber(0) };

    const result = await editMessage({
      channelId: CHANNEL,
      messageId: MESSAGE_ID.toString(),
      authorId: AUTHOR,
      newContent: 'editada',
    });

    expect(result?.replyTo).toEqual({ ...replyRef, messageId: REPLIED });
  });
});

describe('createSystemMessage', () => {
  beforeEach(() => {
    state.executed = [];
    state.params = [];
  });

  it('guarda el aviso sin texto en el canal y en el índice por id, sin indexarlo para buscar', async () => {
    vi.mocked(indexSearchDocument).mockClear();
    const message = await createSystemMessage({
      channelId: CHANNEL,
      authorId: AUTHOR,
      system: { type: 'pin', pinnedMessageId: REPLIED },
    });

    expect(message).toMatchObject({
      channelId: CHANNEL,
      authorId: AUTHOR,
      content: '',
      deleted: false,
      system: { type: 'pin', pinnedMessageId: REPLIED },
    });
    const insert = state.executed.findIndex((cql) => cql.includes('INSERT INTO') && cql.includes('messages_by_channel'));
    expect(state.params[insert]!.slice(4)).toEqual(['pin', REPLIED]);
    expect(state.executed.some((cql) => cql.includes('INSERT INTO') && cql.includes('messages_by_id'))).toBe(true);
    expect(indexSearchDocument).not.toHaveBeenCalled();
  });
});
