import { types } from 'cassandra-driver';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../config/index.js';

const CHANNEL = '11111111-2222-3333-4444-555555555555';
const OTHER_CHANNEL = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const SERVER_ID = '99999999-8888-4777-8666-555555555555';
const AUTHOR = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const MESSAGE_ID = types.TimeUuid.fromDate(new Date('2026-09-01T00:00:00.000Z'), 0).toString();
const BUCKET = 202609;

/**
 * Las dos tablas de mensajes en memoria, con los UPDATE aplicados de verdad: estos
 * tests miran cómo quedó el mensaje, no solo el código de respuesta.
 */
const db = vi.hoisted(() => ({
  byId: new Map<string, Record<string, unknown>>(),
  byChannel: new Map<string, Record<string, unknown>>(),
  /** Toda sentencia que no sea un SELECT. */
  writes: [] as string[],
}));
const mocks = vi.hoisted(() => ({
  publishEvent: vi.fn(),
  indexSearchDocument: vi.fn(),
  deleteMediaObjects: vi.fn(),
}));

vi.mock('../infra/cassandra.js', () => {
  const result = (row: Record<string, unknown> | undefined) => ({
    rows: [],
    first: () => (row ? { get: (column: string) => row[column] ?? null } : null),
    wasApplied: () => true,
  });
  const key = (params: unknown[]) => params.map(String).join('|');
  return {
    getCassandraClient: () => ({
      execute: async (cql: string, params: unknown[] = []) => {
        const statement = cql.replace(/\s+/g, ' ').trim();
        if (!statement.startsWith('SELECT')) db.writes.push(statement);
        if (statement.startsWith('UPDATE') && statement.includes('messages_by_channel')) {
          const isContent = statement.includes('SET content');
          const target = key(isContent ? params.slice(1) : params);
          // Como en Cassandra: un UPDATE a una fila que no existe la crea.
          const row = db.byChannel.get(target) ?? {};
          db.byChannel.set(target, {
            ...row,
            ...(isContent ? { content: params[0], edited: true } : { deleted: true }),
          });
          return result(undefined);
        }
        if (statement.includes('messages_by_id')) return result(db.byId.get(String(params[0])));
        if (statement.includes('messages_by_channel')) return result(db.byChannel.get(key(params)));
        return result(undefined);
      },
    }),
  };
});
vi.mock('../infra/rabbitmq.js', () => ({ publishEvent: mocks.publishEvent }));
vi.mock('../data/search-index.js', () => ({ indexSearchDocument: mocks.indexSearchDocument }));
vi.mock('../infra/media.js', () => ({ deleteMediaObjects: mocks.deleteMediaObjects }));

import { createApp } from './server.js';

const app = createApp();
const rowKey = [CHANNEL, BUCKET, MESSAGE_ID].join('|');
const original = () => ({ content: 'texto original', edited: false, deleted: false });
const stored = () => db.byChannel.get(rowKey);

const edit = (channelId: string, content = 'cambiado') =>
  request(app)
    .patch(`/channels/${channelId}/messages/${MESSAGE_ID}`)
    .set('x-user-id', AUTHOR)
    .send({ content });
const remove = (channelId: string) =>
  request(app).delete(`/channels/${channelId}/messages/${MESSAGE_ID}`).set('x-user-id', AUTHOR);

const expectUntouched = (res: request.Response) => {
  expect(res.status).toBe(404);
  expect(res.body.error.code).toBe('not_found');
  expect(stored()).toEqual(original());
  // Ni una fila nueva en el canal de la URL, ni índice de búsqueda, adjuntos o eventos.
  expect([...db.byChannel.keys()]).toEqual([rowKey]);
  expect(db.writes).toEqual([]);
  expect(mocks.indexSearchDocument).not.toHaveBeenCalled();
  expect(mocks.deleteMediaObjects).not.toHaveBeenCalled();
  expect(mocks.publishEvent).not.toHaveBeenCalled();
};

describe('editar y borrar un mensaje usando la URL de otro canal', () => {
  const originalUrl = config.serversServiceUrl;
  const originalSkip = config.skipMembershipCheck;
  /** Lo que responde servers (check-membership) por canal. */
  const membership = new Map<string, object>();
  const member = {
    allowed: true,
    serverId: SERVER_ID,
    permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
    blockedWords: [] as string[],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    db.writes.length = 0;
    db.byId.clear();
    db.byChannel.clear();
    db.byId.set(MESSAGE_ID, {
      channel_id: types.Uuid.fromString(CHANNEL),
      bucket: BUCKET,
      author_id: types.Uuid.fromString(AUTHOR),
    });
    db.byChannel.set(rowKey, original());
    membership.clear();
    membership.set(CHANNEL, member);
    membership.set(OTHER_CHANNEL, member);
    config.serversServiceUrl = 'http://servers:4020';
    config.skipMembershipCheck = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = membership.get(/channels\/([^/]+)\//.exec(url)![1]!);
        return { status: body ? 200 : 403, json: async () => body };
      }),
    );
  });

  afterEach(() => {
    config.serversServiceUrl = originalUrl;
    config.skipMembershipCheck = originalSkip;
    vi.unstubAllGlobals();
  });

  it('editar: 404 y el mensaje queda igual', async () => {
    expectUntouched(await edit(OTHER_CHANNEL));
  });

  it('borrar: 404 y el mensaje no queda borrado', async () => {
    expectUntouched(await remove(OTHER_CHANNEL));
  });

  it('sin acceso al canal del mensaje tampoco se puede desde otro canal', async () => {
    membership.delete(CHANNEL);
    expectUntouched(await edit(OTHER_CHANNEL));
    expectUntouched(await remove(OTHER_CHANNEL));
  });

  it('un aislado no edita su mensaje con la URL de un canal donde no está aislado', async () => {
    membership.set(CHANNEL, {
      ...member,
      permissions: ['VIEW_CHANNEL'],
      timedOutUntil: '2099-01-01T00:00:00.000Z',
    });
    expectUntouched(await edit(OTHER_CHANNEL));
    // Por el canal correcto, el rechazo de siempre, también sin tocar nada.
    const direct = await edit(CHANNEL);
    expect(direct.status).toBe(403);
    expect(direct.body.error.code).toBe('member_timed_out');
    expect(stored()).toEqual(original());
  });

  it('las palabras prohibidas del canal del mensaje no se saltean con otro canal', async () => {
    membership.set(CHANNEL, { ...member, blockedWords: ['troll'] });
    expectUntouched(await edit(OTHER_CHANNEL, 'sos un troll'));
    expect((await edit(CHANNEL, 'sos un troll')).status).toBe(422);
    expect(stored()).toEqual(original());
  });

  it('por su propio canal se edita y se borra como siempre', async () => {
    expect((await edit(CHANNEL)).status).toBe(200);
    expect(stored()).toEqual({ content: 'cambiado', edited: true, deleted: false });
    expect((await remove(CHANNEL)).status).toBe(204);
    expect(stored()).toMatchObject({ deleted: true });
    expect(mocks.publishEvent.mock.calls.map(([type]) => type)).toEqual([
      'message.updated',
      'message.deleted',
    ]);
    // Lo que sale al canal al borrar no lleva el texto, ni el editado ni el original.
    expect(mocks.publishEvent.mock.calls[1]![1]).toEqual({
      channelId: CHANNEL,
      bucket: BUCKET,
      messageId: MESSAGE_ID,
      authorId: AUTHOR,
      content: '',
      edited: true,
      deleted: true,
      createdAt: '2026-09-01T00:00:00.000Z',
      serverId: SERVER_ID,
    });
  });
});
