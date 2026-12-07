import { types } from 'cassandra-driver';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../config/index.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const CONVERSATION = '33333333-4444-5555-6666-777777777777';
const SERVER = '99999999-8888-4777-8666-555555555555';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MESSAGE_ID = '581d3c50-bccb-11f1-8de9-0242ac120002';
const BASE = 'http://storage.test/discordia-media';
const FILE_KEY = 'attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png';
const COPY_KEY = 'attachment/1e2d3c4b-5a69-4788-9a0b-c1d2e3f4a5b6.png';
const IMAGE = { url: `${BASE}/${FILE_KEY}`, name: 'foto.png', contentType: 'image/png', sizeBytes: 10 };
const GIF = {
  kind: 'gif', provider: 'giphy', providerId: 'abc', url: 'https://media2.giphy.com/media/abc/giphy.mp4',
  name: 'gif', contentType: 'video/mp4', sizeBytes: 5,
};

const state = vi.hoisted(() => ({
  channelRow: null as Record<string, unknown> | null,
  directRow: null as Record<string, unknown> | null,
  conversation: null as Record<string, unknown> | null,
}));
const mocks = vi.hoisted(() => ({
  isChannelDeleted: vi.fn(),
  checkChannelMembership: vi.fn(),
  copyMediaObject: vi.fn(),
  deleteMediaObjects: vi.fn(),
}));

vi.mock('../infra/cassandra.js', () => {
  const result = (row: Record<string, unknown> | null) => ({
    first: () => (row ? { get: (column: string) => row[column] } : null),
  });
  return {
    getCassandraClient: () => ({
      execute: vi.fn(async (cql: string) => {
        if (cql.includes('messages_by_channel')) return result(state.channelRow);
        if (cql.includes('direct_messages')) return result(state.directRow);
        if (cql.includes('direct_conversations')) return result(state.conversation);
        return result(null);
      }),
    }),
  };
});
vi.mock('./channels.js', () => ({ isChannelDeleted: mocks.isChannelDeleted }));
vi.mock('../infra/membership.js', () => ({ checkChannelMembership: mocks.checkChannelMembership }));
vi.mock('../infra/media.js', () => ({
  copyMediaObject: mocks.copyMediaObject,
  deleteMediaObjects: mocks.deleteMediaObjects,
  MediaUnavailableError: class MediaUnavailableError extends Error {},
}));

import { MediaUnavailableError } from '../infra/media.js';
import {
  copyForwardAttachments,
  ForwardError,
  forwardedColumn,
  forwardedFromColumn,
  loadForwardSource,
  parseForwardRef,
} from './forward.js';

const originalBase = config.mediaPublicBaseUrl;

beforeEach(() => {
  vi.resetAllMocks();
  config.mediaPublicBaseUrl = BASE;
  state.channelRow = { content: 'hola', attachments: JSON.stringify([IMAGE]), deleted: false };
  state.directRow = { content: 'secreto', attachments: null, deleted: false };
  state.conversation = { first_user_id: USER, second_user_id: OTHER };
  mocks.isChannelDeleted.mockResolvedValue(false);
  mocks.checkChannelMembership.mockResolvedValue({
    allowed: true,
    permissions: ['VIEW_CHANNEL'],
    blockedWords: [],
    serverId: SERVER,
    serverName: 'Discordia',
    channelName: 'general',
  });
  mocks.copyMediaObject.mockResolvedValue(COPY_KEY);
});

afterEach(() => {
  config.mediaPublicBaseUrl = originalBase;
});

const expectForwardError = async (promise: Promise<unknown>, status: number, code: string) => {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ForwardError);
  expect(error).toMatchObject({ status, code });
};

describe('parseForwardRef', () => {
  it('ausente o null: no es un reenvío', () => {
    expect(parseForwardRef(undefined, false)).toBeNull();
    expect(parseForwardRef(null, true)).toBeNull();
  });

  it('normaliza ids y showSource (default false)', () => {
    expect(parseForwardRef({ messageId: MESSAGE_ID.toUpperCase(), channelId: CHANNEL.toUpperCase() }, false))
      .toEqual({ messageId: MESSAGE_ID, channelId: CHANNEL, showSource: false });
    expect(parseForwardRef({ messageId: MESSAGE_ID, conversationId: CONVERSATION, showSource: true }, false))
      .toEqual({ messageId: MESSAGE_ID, conversationId: CONVERSATION, showSource: true });
  });

  it.each([
    ['no es un objeto', 'x'],
    ['messageId inválido', { messageId: 'nope', channelId: CHANNEL }],
    ['sin origen', { messageId: MESSAGE_ID }],
    ['canal y chat a la vez', { messageId: MESSAGE_ID, channelId: CHANNEL, conversationId: CONVERSATION }],
    ['channelId inválido', { messageId: MESSAGE_ID, channelId: 'x' }],
    ['conversationId inválido', { messageId: MESSAGE_ID, conversationId: 3 }],
    ['showSource no booleano', { messageId: MESSAGE_ID, channelId: CHANNEL, showSource: 'yes' }],
  ])('%s → invalid_forward', (_label, raw) => {
    expect(() => parseForwardRef(raw, false)).toThrow(ForwardError);
  });

  it('un reenvío no lleva contenido propio', () => {
    expect(() => parseForwardRef({ messageId: MESSAGE_ID, channelId: CHANNEL }, true))
      .toThrow(/cannot have its own content/);
  });
});

describe('loadForwardSource', () => {
  it('desde un canal, con el origen: guarda ids y nombres', async () => {
    const snapshot = await loadForwardSource(
      { messageId: MESSAGE_ID, channelId: CHANNEL, showSource: true },
      USER,
    );

    expect(mocks.checkChannelMembership).toHaveBeenCalledWith(USER, CHANNEL);
    expect(snapshot).toEqual({
      content: 'hola',
      attachments: [IMAGE],
      forwarded: {
        source: {
          serverId: SERVER,
          serverName: 'Discordia',
          channelId: CHANNEL,
          channelName: 'general',
          messageId: MESSAGE_ID,
        },
      },
    });
  });

  it('desde un canal, sin mostrar el origen: source null', async () => {
    const snapshot = await loadForwardSource(
      { messageId: MESSAGE_ID, channelId: CHANNEL, showSource: false },
      USER,
    );

    expect(snapshot.forwarded).toEqual({ source: null });
  });

  it('desde un chat privado nunca muestra el origen, aunque se pida', async () => {
    const snapshot = await loadForwardSource(
      { messageId: MESSAGE_ID, conversationId: CONVERSATION, showSource: true },
      USER,
    );

    expect(snapshot).toEqual({ content: 'secreto', attachments: [], forwarded: { source: null } });
    expect(mocks.checkChannelMembership).not.toHaveBeenCalled();
  });

  it('un chat ajeno responde como si no existiera', async () => {
    state.conversation = { first_user_id: OTHER, second_user_id: CHANNEL };

    await expectForwardError(
      loadForwardSource({ messageId: MESSAGE_ID, conversationId: CONVERSATION, showSource: false }, USER),
      404,
      'forward_source_not_found',
    );
  });

  it('sin VIEW_CHANNEL en el canal de origen responde como si no existiera', async () => {
    mocks.checkChannelMembership.mockResolvedValue({ allowed: false, permissions: [], blockedWords: [] });

    await expectForwardError(
      loadForwardSource({ messageId: MESSAGE_ID, channelId: CHANNEL, showSource: true }, USER),
      404,
      'forward_source_not_found',
    );
  });

  it('canal borrado, mensaje inexistente o borrado → 404', async () => {
    const ref = { messageId: MESSAGE_ID, channelId: CHANNEL, showSource: false };
    mocks.isChannelDeleted.mockResolvedValueOnce(true);
    await expectForwardError(loadForwardSource(ref, USER), 404, 'forward_source_not_found');

    state.channelRow = null;
    await expectForwardError(loadForwardSource(ref, USER), 404, 'forward_source_not_found');

    state.channelRow = { content: '', deleted: true };
    await expectForwardError(loadForwardSource(ref, USER), 404, 'forward_source_not_found');
  });

  it('no reenvía avisos del sistema ni encuestas', async () => {
    const ref = { messageId: MESSAGE_ID, channelId: CHANNEL, showSource: false };
    state.channelRow = { content: '', deleted: false, system_type: 'pin' };
    await expectForwardError(loadForwardSource(ref, USER), 400, 'message_not_forwardable');

    state.channelRow = { content: '¿Pizza?', deleted: false, has_poll: true };
    await expectForwardError(loadForwardSource(ref, USER), 400, 'message_not_forwardable');
  });
});

describe('copyForwardAttachments', () => {
  const snapshot = (attachments: unknown[], content = 'hola') => ({
    content,
    attachments: attachments as never[],
    forwarded: { source: null },
  });

  it('copia los archivos de media y reusa los GIF de GIPHY', async () => {
    const copied = await copyForwardAttachments(snapshot([IMAGE, GIF]));

    expect(mocks.copyMediaObject).toHaveBeenCalledTimes(1);
    expect(mocks.copyMediaObject).toHaveBeenCalledWith(FILE_KEY);
    expect(copied.attachments).toEqual([{ ...IMAGE, url: `${BASE}/${COPY_KEY}` }, GIF]);
  });

  it('omite un archivo que ya no está en el storage', async () => {
    mocks.copyMediaObject.mockResolvedValue(null);

    expect((await copyForwardAttachments(snapshot([IMAGE]))).attachments).toEqual([]);
  });

  it('sin texto y sin archivos que copiar no hay nada que reenviar', async () => {
    mocks.copyMediaObject.mockResolvedValue(null);

    await expectForwardError(copyForwardAttachments(snapshot([IMAGE], '')), 400, 'message_not_forwardable');
  });

  it('si media falla a la mitad, borra las copias hechas y responde 503', async () => {
    mocks.copyMediaObject
      .mockResolvedValueOnce(COPY_KEY)
      .mockRejectedValueOnce(new MediaUnavailableError('down'));

    await expectForwardError(copyForwardAttachments(snapshot([IMAGE, IMAGE])), 503, 'media_unavailable');
    expect(mocks.deleteMediaObjects).toHaveBeenCalledWith([COPY_KEY]);
  });
});

describe('columna forwarded', () => {
  it('ida y vuelta', () => {
    const forwarded = { source: { channelId: CHANNEL, messageId: MESSAGE_ID, serverName: 'Discordia' } };
    expect(forwardedFromColumn(forwardedColumn(forwarded))).toEqual(forwarded);
    expect(forwardedFromColumn(forwardedColumn({ source: null }))).toEqual({ source: null });
  });

  it('sin reenvío va unset; null, vacío o corrupto no es reenvío', () => {
    expect(forwardedColumn(null)).toBe(types.unset);
    expect(forwardedFromColumn(null)).toBeUndefined();
    expect(forwardedFromColumn('')).toBeUndefined();
    expect(forwardedFromColumn('{nope')).toBeUndefined();
    expect(forwardedFromColumn('{}')).toBeUndefined();
  });
});
