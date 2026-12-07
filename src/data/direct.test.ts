import { types } from 'cassandra-driver';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { config } from '../config/index.js';

const state = vi.hoisted(() => ({
  conversations: new Map<string, Record<string, unknown>>(),
  inboxes: new Map<string, Record<string, unknown>>(),
  messages: new Map<string, Record<string, unknown>>(),
  keys: new Map<string, Record<string, unknown>>(),
  outbox: new Map<string, Record<string, unknown>>(),
  reactions: new Map<string, Record<string, unknown>>(),
  blocks: new Set<string>(),
  pins: new Map<string, Record<string, unknown>>(),
  failBlockCheck: false,
  failInbox: false,
  failOutbox: false,
  failMessage: false,
  failReceipt: false,
  failRemoval: false,
  executed: [] as string[],
}));

const media = vi.hoisted(() => ({ deleteMediaObjects: vi.fn() }));
vi.mock('../infra/media.js', () => ({ deleteMediaObjects: media.deleteMediaObjects }));

vi.mock('../infra/cassandra.js', () => {
  const row = (values: Record<string, unknown>) => ({ get: (column: string) => values[column] });
  const result = (values: Record<string, unknown>[] = [], applied = false) => ({
    first: () => values[0] ? row(values[0]) : null,
    rows: values.map(row), wasApplied: () => applied,
  });
  const uuid = (value: unknown) => ({ toString: () => String(value) });
  const timeuuid = (value: unknown) => ({ toString: () => String(value) });
  // types.unset no se escribe: la columna queda null, como en Cassandra.
  const column = (value: unknown) => (typeof value === 'string' ? value : null);
  return {
    getCassandraClient: () => ({
      execute: async (rawCql: string, params: unknown[]) => {
        const cql = rawCql.replace(/\s+/g, ' ').trim();
        state.executed.push(cql);
        if (cql.includes('.direct_event_outbox')) {
          const key = params.slice(0, 2).join(':');
          if (cql.startsWith('INSERT')) {
            if (state.failOutbox) { state.failOutbox = false; throw new Error('outbox unavailable'); }
            if (!state.outbox.has(key)) state.outbox.set(key, {
              shard: params[0], message_id: timeuuid(params[1]), conversation_id: uuid(params[2]),
              author_id: uuid(params[3]), recipient_id: uuid(params[4]), client_msg_id: params[5],
            });
            return result([], true);
          }
          if (cql.startsWith('DELETE')) {
            if (state.failRemoval) { state.failRemoval = false; throw new Error('outbox delete failed'); }
            state.outbox.delete(key); return result();
          }
          return result([...state.outbox.values()].filter((value) => value.shard === params[0] &&
            (params.length === 1 || String(value.message_id) > String(params[1]))).slice(0, 50));
        }
        if (cql.includes('.direct_blocks')) {
          const key = params.join(':');
          if (cql.startsWith('INSERT')) { state.blocks.add(key); return result(); }
          if (cql.startsWith('DELETE')) { state.blocks.delete(key); return result(); }
          if (state.failBlockCheck) throw new Error('block lookup unavailable');
          return result(state.blocks.has(key) ? [{ blocked_id: uuid(params[1]) }] : []);
        }
        if (cql.includes('.direct_send_keys')) {
          const insert = cql.startsWith('INSERT');
          const key = params.slice(0, 3).join(':');
          const existing = state.keys.get(key);
          if (insert) {
            if (existing) return result([existing]);
            state.keys.set(key, {
              message_id: timeuuid(params[3]), content: params[4], attachments: column(params[5]),
              forwarded: column(params[6]), persisted: false,
            });
            return result([], true);
          }
          if (cql.startsWith('SELECT')) return result(existing ? [existing] : []);
          if (cql.includes('event_published = true')) {
            if (state.failReceipt) { state.failReceipt = false; throw new Error('receipt unavailable'); }
            existing!.event_published = true;
          } else existing!.persisted = true;
          return result();
        }
        if (cql.includes('.direct_conversations_by_user')) {
          if (state.failInbox) { state.failInbox = false; throw new Error('projection unavailable'); }
          if (cql.startsWith('INSERT')) {
            state.inboxes.set(`${params[0]}:${params[1]}`, {
              user_id: uuid(params[0]), conversation_id: uuid(params[1]),
              first_user_id: uuid(params[2]), second_user_id: uuid(params[3]), created_at: params[4],
            });
            return result();
          }
          let rows = [...state.inboxes.values()].filter((value) => String(value.user_id) === params[0]);
          if (cql.includes('conversation_id >')) rows = rows.filter((value) => String(value.conversation_id) > String(params[1]));
          rows.sort((a, b) => String(a.conversation_id).localeCompare(String(b.conversation_id)));
          return result(rows.slice(0, Number(params.at(-1))));
        }
        if (cql.includes('.direct_conversations')) {
          if (cql.startsWith('UPDATE')) {
            const current = state.conversations.get(String(params[1]));
            const earlier = current && (current.created_at as Date) > (params[0] as Date);
            if (earlier) current.created_at = params[0];
            return result([], Boolean(earlier));
          }
          const existing = state.conversations.get(String(params[0]));
          if (cql.startsWith('INSERT')) {
            if (existing) return result([existing]);
            state.conversations.set(String(params[0]), {
              conversation_id: uuid(params[0]), first_user_id: uuid(params[1]),
              second_user_id: uuid(params[2]), created_at: params[3],
            });
            return result([], true);
          }
          return result(existing ? [existing] : []);
        }
        if (cql.includes('.direct_reactions')) {
          const key = params.join(':');
          if (cql.startsWith('INSERT')) {
            if (state.reactions.has(key)) return result();
            state.reactions.set(key, { message_id: timeuuid(params[0]), emoji: params[1], user_id: uuid(params[2]) });
            return result([], true);
          }
          if (cql.startsWith('DELETE')) return result([], state.reactions.delete(key));
          return result([...state.reactions.values()].filter((value) => String(value.message_id) === params[0]));
        }
        if (cql.includes('.direct_messages')) {
          if (cql.startsWith('INSERT')) {
            if (state.failMessage) { state.failMessage = false; throw new Error('message write failed'); }
            const key = params.slice(0, 3).join(':');
            if (state.messages.has(key)) return result();
            if (cql.includes('system_type')) {
              state.messages.set(key, {
                conversation_id: uuid(params[0]), bucket: params[1], message_id: timeuuid(params[2]),
                author_id: uuid(params[3]), content: '', attachments: null,
                system_type: params[4], system_ref: timeuuid(params[5]), edited: false, deleted: false,
              });
              return result([], true);
            }
            state.messages.set(key, {
              conversation_id: uuid(params[0]), bucket: params[1], message_id: timeuuid(params[2]),
              author_id: uuid(params[3]), content: params[4], attachments: column(params[5]),
              forwarded: column(params[6]), edited: false, deleted: false,
            });
            return result([], true);
          }
          if (cql.startsWith('UPDATE')) {
            const editing = cql.includes('SET content');
            const key = (editing ? params.slice(1, 4) : params.slice(0, 3)).join(':');
            const existing = state.messages.get(key);
            if (!existing || (editing && existing.deleted)) return result();
            if (editing) { existing.content = params[0]; existing.edited = true; }
            else existing.deleted = true;
            return result([], true);
          }
          const rows = [...state.messages.values()].filter((value) =>
            String(value.conversation_id) === params[0] && value.bucket === params[1]);
          if (cql.includes('message_id =')) return result(rows.filter((value) => String(value.message_id) === String(params[2])));
          const millis = (value: unknown) => types.TimeUuid.fromString(String(value)).getDate().getTime();
          let filtered = rows;
          if (cql.includes('message_id <')) filtered = rows.filter((value) => millis(value.message_id) < millis(params[2]));
          if (cql.includes('message_id >')) filtered = rows.filter((value) => millis(value.message_id) > millis(params[2]));
          filtered.sort((a, b) => (millis(a.message_id) - millis(b.message_id)) * (cql.includes(' ASC') ? 1 : -1));
          return result(filtered.slice(0, Number(params.at(-1))));
        }
        if (cql.includes('.direct_pins_by_conversation')) {
          if (cql.startsWith('INSERT')) {
            state.pins.set(`${params[0]}:${params[1]}`, {
              conversation_id: uuid(params[0]), message_id: timeuuid(params[1]),
              pinned_by: uuid(params[2]), pinned_at: params[3],
            });
            return result();
          }
          if (cql.startsWith('DELETE')) { state.pins.delete(`${params[0]}:${params[1]}`); return result(); }
          const rows = [...state.pins.values()].filter((value) => String(value.conversation_id) === params[0]);
          return result(cql.includes('message_id = ?')
            ? rows.filter((value) => String(value.message_id) === params[1]) : rows);
        }
        throw new Error(`unexpected CQL ${cql}`);
      },
    }),
  };
});

import {
  changeDirectReaction, deleteDirectMessage, directConversationId, editDirectMessage,
  getDirectConversation, getDirectHistory, getDirectMessage, getDirectReactions,
  listDirectConversations, sendDirectMessage,
  recoverDirectSend, completeDirectEvent, pinDirectMessage, createDirectSystemMessage,
} from './direct.js';
import { deleteDirectPin, listDirectPins } from './direct-pins.js';
import { isDirectBlocked, setDirectBlock } from './direct-blocks.js';
import { pendingDirectEvents } from './direct-outbox.js';
import { DirectEventRelay } from '../jobs/direct-event-relay.js';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ATTACHMENT = {
  url: 'http://storage.test/discordia-media/attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png',
  name: 'foto.png', contentType: 'image/png', sizeBytes: 2048,
};
const send = (clientMsgId = '1', content = 'hola', authorId = A, recipientId = B) =>
  sendDirectMessage({ authorId, recipientId, content, clientMsgId });
beforeEach(() => {
  state.conversations.clear(); state.inboxes.clear(); state.messages.clear();
  state.keys.clear(); state.reactions.clear(); state.executed = []; state.failInbox = false;
  state.outbox.clear(); state.failOutbox = false; state.failMessage = false;
  state.failReceipt = false; state.failRemoval = false;
  state.blocks.clear(); state.failBlockCheck = false; state.pins.clear();
});

describe('durable DM event delivery', () => {
  const publisher = () => vi.fn<(...args: [unknown, string]) => Promise<void>>(async () => undefined);
  const relay = (publish = publisher()) => ({ publish,
    worker: new DirectEventRelay({ list: pendingDirectEvents, recover: recoverDirectSend, publish, complete: completeDirectEvent }),
  });
  it('persists an intent before messages and refuses acknowledgement when that write fails', async () => {
    state.failOutbox = true;
    await expect(send()).rejects.toThrow('outbox unavailable');
    expect(state.messages.size).toBe(0);
    expect(state.inboxes.size).toBe(0);
    const sent = await send();
    expect(state.outbox.size).toBe(1);
    expect(state.executed.findIndex((query) => query.includes('INSERT INTO') && query.includes('.direct_event_outbox')))
      .toBeLessThan(state.executed.findIndex((query) => query.includes('INSERT INTO') && query.includes('.direct_messages')));
    expect(String([...state.outbox.values()][0]!.message_id)).toBe(sent.message.messageId);
  });
  it('keeps a completed send pending during broker failure and recovers without client retry', async () => {
    const sent = await send();
    const { worker, publish } = relay();
    publish.mockRejectedValueOnce(new Error('broker offline'));
    await worker.runOnce();
    expect(state.outbox.size).toBe(1);
    expect([...state.keys.values()][0]!.event_published).not.toBe(true);
    await worker.runOnce();
    expect(state.outbox.size).toBe(0);
    expect(publish.mock.calls.map(([message]) => (message as { messageId: string }).messageId))
      .toEqual([sent.message.messageId, sent.message.messageId]);
  });
  it.each(['message', 'inbox'])('recovers a partial %s write after restart without client retry', async (failure) => {
    state.failMessage = failure === 'message'; state.failInbox = failure === 'inbox';
    await expect(send()).rejects.toThrow();
    expect(state.outbox.size).toBe(1);
    const { worker, publish } = relay();
    await worker.runOnce();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(state.messages.size).toBe(1);
    expect(state.inboxes.size).toBe(2);
    expect(state.outbox.size).toBe(0);
    expect((await send()).wasReplayed).toBe(true);
    expect(state.outbox.size).toBe(0);
  });
  it('preserves identity when receipt persistence fails after broker confirmation', async () => {
    const sent = await send();
    const { worker, publish } = relay();
    state.failReceipt = true;
    await worker.runOnce();
    expect(state.outbox.size).toBe(1);
    await relay(publish).worker.runOnce();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls.every(([message]) => (message as { messageId: string }).messageId === sent.message.messageId)).toBe(true);
    expect(state.messages.size).toBe(1);
    expect(state.outbox.size).toBe(0);
  });
  it('repairs cleanup after restart without republishing a confirmed event', async () => {
    await send();
    const { worker, publish } = relay();
    state.failRemoval = true;
    await worker.runOnce();
    expect(state.outbox.size).toBe(1);
    expect([...state.keys.values()][0]!.event_published).toBe(true);
    await relay(publish).worker.runOnce();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(state.outbox.size).toBe(0);
  });
  it('preserves edits/deletions and cleans stale concurrent intents', async () => {
    const { message } = await send();
    await editDirectMessage(message.conversationId, message.messageId, A, 'edited');
    const intent = [...state.outbox.values()][0]!;
    await relay().worker.runOnce();
    expect((await getDirectMessage(message.conversationId, message.messageId)).content).toBe('edited');
    state.outbox.set(`${intent.shard}:${message.messageId}`, intent);
    await deleteDirectMessage(message.conversationId, message.messageId, A);
    const { worker, publish } = relay();
    await worker.runOnce();
    expect(publish).not.toHaveBeenCalled();
    expect((await getDirectMessage(message.conversationId, message.messageId)).deleted).toBe(true);
    expect(state.outbox.size).toBe(0);
  });
  it('concurrent retries leave one intent, message and pair of inboxes', async () => {
    const sent = await Promise.all([send(), send(), send()]);
    expect(new Set(sent.map(({ message }) => message.messageId)).size).toBe(1);
    expect(state.outbox.size).toBe(1);
    const { worker, publish } = relay();
    await Promise.all([worker.runOnce(), worker.runOnce()]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(state.messages.size).toBe(1);
    expect(state.inboxes.size).toBe(2);
  });
});

describe('DM delivery and recipient blocks', () => {
  it('persists blocks and rejects a blocked sender before creating any message or conversation', async () => {
    await setDirectBlock(B, A, true);
    expect(await isDirectBlocked(B, A)).toBe(true);
    await expect(send()).rejects.toMatchObject({ status: 403, code: 'direct_message_blocked' });
    expect(state.messages.size).toBe(0);
    expect(state.conversations.size).toBe(0);
    expect(state.inboxes.size).toBe(0);
    expect(state.keys.size).toBe(0);
  });
  it('blocks later sends in an existing conversation and allows sends after unblocking', async () => {
    const first = await send();
    await setDirectBlock(B, A, true);
    await expect(send('2')).rejects.toMatchObject({ status: 403 });
    expect(state.messages.size).toBe(1);
    await setDirectBlock(B, A, false);
    await setDirectBlock(B, A, false);
    expect(await isDirectBlocked(B, A)).toBe(false);
    expect((await send('2')).conversation.conversationId).toBe(first.conversation.conversationId);
    expect(state.messages.size).toBe(2);
  });
  it('prevents sends in both directions without affecting other pairs', async () => {
    await setDirectBlock(B, A, true);
    await expect(send('1', 'respuesta', B, A)).rejects.toMatchObject({ status: 403 });
    expect((await send('1', 'otro destinatario', A, C)).wasCreated).toBe(true);
    await expect(send('2')).rejects.toMatchObject({ status: 403 });
  });
  it('fails closed when block storage cannot be consulted', async () => {
    state.failBlockCheck = true;
    await expect(send()).rejects.toThrow('block lookup unavailable');
    expect(state.messages.size).toBe(0);
    expect(state.keys.size).toBe(0);
  });
  it('requires both owners to remove their own blocks before sending again', async () => {
    await setDirectBlock(A, B, true);
    await setDirectBlock(B, A, true);
    await setDirectBlock(A, B, false);
    await expect(send()).rejects.toMatchObject({ status: 403 });
    expect(state.messages.size).toBe(0);
    expect(state.conversations.size).toBe(0);
    expect(state.keys.size).toBe(0);
    await setDirectBlock(B, A, false);
    expect((await send()).wasCreated).toBe(true);
  });
  it('only one concurrent request can claim a new message for notification', async () => {
    const results = await Promise.all([send(), send()]);
    expect(results.filter((result) => result.wasCreated)).toHaveLength(1);
    expect(results[0]!.message.messageId).toBe(results[1]!.message.messageId);
    expect((await send()).wasCreated).toBe(false);
    expect(state.messages.size).toBe(1);
  });
});
afterEach(() => vi.useRealTimers());

describe('direct conversation persistence', () => {
  it('uses one stable UUID for a pair regardless of order or case', () => {
    expect(directConversationId(A, B)).toBe(directConversationId(B, A.toUpperCase()));
    expect(directConversationId(A, B)).not.toBe(directConversationId(A, C));
    expect(directConversationId(A, B)).toMatch(/^[a-f0-9-]{14}5[a-f0-9-]{21}$/);
  });
  it('the first message creates the same conversation in both inboxes', async () => {
    const { conversation, message } = await send();
    expect(conversation.participantIds).toEqual([A, B]);
    expect(message.conversationId).toBe(conversation.conversationId);
    expect(message).not.toHaveProperty('channelId');
    expect(message).not.toHaveProperty('mentions');
    expect((await listDirectConversations(A, 10)).items).toEqual([conversation]);
    expect((await listDirectConversations(B, 10)).items).toEqual([conversation]);
    expect((await listDirectConversations(C, 10)).items).toEqual([]);
    expect(state.executed.some((query) => query.includes('messages_by_channel'))).toBe(false);
  });
  it('simultaneous first sends from both participants create a single conversation', async () => {
    const [first, second] = await Promise.all([send('1'), send('1', 'respuesta', B, A)]);
    expect(first.conversation.conversationId).toBe(second.conversation.conversationId);
    expect(state.conversations.size).toBe(1);
    expect(state.messages.size).toBe(2);
  });
  it('retries reuse the original message and do not overwrite edits or deletion', async () => {
    const first = await send();
    const { conversationId, messageId } = first.message;
    await editDirectMessage(conversationId, messageId, A, 'editado');
    const replay = await send();
    expect(replay.wasReplayed).toBe(true);
    expect(replay.message).toMatchObject({ messageId, content: 'editado', edited: true });
    await deleteDirectMessage(conversationId, messageId, A);
    expect((await send()).message).toMatchObject({ messageId, content: '', deleted: true, reactionsCount: 0 });
    expect(state.messages.size).toBe(1);
  });
  it('same clientMsgId is scoped to the sender and conversation', async () => {
    await send(); await send('1', 'respuesta', B, A); await send('1', 'otra', A, C);
    expect(state.messages.size).toBe(3);
  });
  it('persists attachments and returns them in the message', async () => {
    const sent = await sendDirectMessage({
      authorId: A, recipientId: B, content: '', clientMsgId: 'att', attachments: [ATTACHMENT],
    });
    expect(sent.message.attachments).toEqual([ATTACHMENT]);
    const replay = await sendDirectMessage({
      authorId: A, recipientId: B, content: '', clientMsgId: 'att', attachments: [ATTACHMENT],
    });
    expect(replay.wasReplayed).toBe(true);
    expect(replay.message.attachments).toEqual([ATTACHMENT]);
  });
  it('rejects a retry with different attachments', async () => {
    await sendDirectMessage({ authorId: A, recipientId: B, content: '', clientMsgId: 'att', attachments: [ATTACHMENT] });
    await expect(sendDirectMessage({ authorId: A, recipientId: B, content: '', clientMsgId: 'att' }))
      .rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
  });
  it('deleting a message hides its attachments and deletes their files', async () => {
    const originalBase = config.mediaPublicBaseUrl;
    config.mediaPublicBaseUrl = 'http://storage.test/discordia-media';
    onTestFinished(() => { config.mediaPublicBaseUrl = originalBase; });
    const sent = await sendDirectMessage({
      authorId: A, recipientId: B, content: '', clientMsgId: 'att', attachments: [ATTACHMENT],
    });
    const deleted = await deleteDirectMessage(sent.message.conversationId, sent.message.messageId, A);
    expect(deleted.attachments).toEqual([]);
    expect(media.deleteMediaObjects).toHaveBeenCalledWith([
      'attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png',
    ]);
    expect((await getDirectMessage(sent.message.conversationId, sent.message.messageId)).attachments).toEqual([]);
  });
  it('a forward persists its mark and a retry keeps the stored copies', async () => {
    const forwarded = { source: { channelId: C, messageId: '581d3c50-bccb-11f1-8de9-0242ac120002' } };
    const sent = await sendDirectMessage({
      authorId: A, recipientId: B, content: 'hola', clientMsgId: 'fwd', attachments: [ATTACHMENT], forwarded,
    });
    expect(sent.message.forwarded).toEqual(forwarded);
    expect((await getDirectMessage(sent.message.conversationId, sent.message.messageId)).forwarded).toEqual(forwarded);
    // El reintento trae otra copia del archivo (otra URL): no es un conflicto.
    const retryCopy = { ...ATTACHMENT, url: ATTACHMENT.url.replace('0f8fad5b', '1f8fad5b') };
    const replay = await sendDirectMessage({
      authorId: A, recipientId: B, content: 'hola', clientMsgId: 'fwd', attachments: [retryCopy], forwarded,
    });
    expect(replay.wasReplayed).toBe(true);
    expect(replay.message.attachments).toEqual([ATTACHMENT]);
    expect(state.messages.size).toBe(1);
  });
  it('a plain send and a forward cannot share a clientMsgId', async () => {
    await send('mix');
    await expect(sendDirectMessage({
      authorId: A, recipientId: B, content: 'hola', clientMsgId: 'mix', forwarded: { source: null },
    })).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
  });
  it('a forwarded message cannot be edited and a deleted one drops the mark', async () => {
    const { message } = await sendDirectMessage({
      authorId: A, recipientId: B, content: 'hola', clientMsgId: 'fwd', forwarded: { source: null },
    });
    await expect(editDirectMessage(message.conversationId, message.messageId, A, 'otro'))
      .rejects.toMatchObject({ status: 400, code: 'forwarded_message_not_editable' });
    await deleteDirectMessage(message.conversationId, message.messageId, A);
    expect(await getDirectMessage(message.conversationId, message.messageId)).not.toHaveProperty('forwarded');
  });
  it('rejects conflicting content on a retry', async () => {
    await send();
    await expect(send('1', 'otro')).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
    expect(state.messages.size).toBe(1);
  });
  it('repairs a partial persistence failure without duplicating the message', async () => {
    state.failInbox = true;
    await expect(send()).rejects.toThrow('projection unavailable');
    const repaired = await send();
    expect(state.messages.size).toBe(1);
    expect((await listDirectConversations(A, 10)).items).toEqual([repaired.conversation]);
    expect((await listDirectConversations(B, 10)).items).toEqual([repaired.conversation]);
  });
  it('an older delayed send remains reachable when another send creates the conversation first', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-12-31T10:00:00Z'));
    state.failInbox = true;
    await expect(send('old')).rejects.toThrow();
    // Simulate a failure before the conversation row was persisted.
    state.conversations.clear(); state.inboxes.clear();
    vi.setSystemTime(new Date('2026-01-02T10:00:00Z'));
    await send('new', 'nuevo', B, A);
    const repaired = await send('old');
    expect(repaired.conversation.createdAt).toBe('2025-12-31T10:00:00.000Z');
    const history = await getDirectHistory({ conversation: repaired.conversation, direction: 'before', limit: 10 });
    expect(history.items.map((message) => message.content)).toEqual(['hola', 'nuevo']);
  });
  it('rejects an outsider and distinguishes a missing conversation', async () => {
    const { conversation } = await send();
    await expect(getDirectConversation(conversation.conversationId, C)).rejects.toMatchObject({ status: 403 });
    await expect(getDirectConversation(C, A)).rejects.toMatchObject({ status: 404 });
  });
  it('paginates inboxes without repeating conversations', async () => {
    await send(); await send('2', 'otra', A, C);
    const first = await listDirectConversations(A, 1);
    expect(first.nextCursor).not.toBeNull();
    const second = await listDirectConversations(A, 1, first.nextCursor!);
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(second.items[0]!.conversationId).not.toBe(first.items[0]!.conversationId);
  });
});

describe('private message operations', () => {
  it('authorizes edits against persisted history after author checks and before writes', async () => {
    const { message } = await send();
    const authorize = vi.fn().mockRejectedValue(new Error('Premium unavailable'));
    const executedBefore = state.executed.length;
    await expect(editDirectMessage(message.conversationId, message.messageId, A, 'nuevo', authorize))
      .rejects.toThrow('Premium unavailable');
    expect(authorize).toHaveBeenCalledExactlyOnceWith('nuevo', 'hola');
    expect(state.executed.slice(executedBefore).every((cql) => cql.startsWith('SELECT'))).toBe(true);
    expect((await getDirectMessage(message.conversationId, message.messageId)).content).toBe('hola');
    authorize.mockClear();
    await expect(editDirectMessage(message.conversationId, message.messageId, B, 'nuevo', authorize))
      .rejects.toMatchObject({ status: 403 });
    expect(authorize).not.toHaveBeenCalled();
    authorize.mockResolvedValue('autorizado');
    expect((await editDirectMessage(message.conversationId, message.messageId, A, 'nuevo', authorize)).content)
      .toBe('autorizado');
  });
  it('only the author may edit or delete, even when the other user participates', async () => {
    const { message } = await send();
    await expect(editDirectMessage(message.conversationId, message.messageId, B, 'bad')).rejects.toMatchObject({ status: 403 });
    await expect(deleteDirectMessage(message.conversationId, message.messageId, B)).rejects.toMatchObject({ status: 403 });
    expect((await getDirectMessage(message.conversationId, message.messageId)).content).toBe('hola');
  });
  it('cannot edit, delete or react to a message through another conversation', async () => {
    const { message } = await send();
    const { conversation } = await send('2', 'otra', A, C);
    await expect(editDirectMessage(conversation.conversationId, message.messageId, A, 'bad')).rejects.toMatchObject({ status: 404 });
    await expect(deleteDirectMessage(conversation.conversationId, message.messageId, A)).rejects.toMatchObject({ status: 404 });
    await expect(changeDirectReaction(conversation.conversationId, message.messageId, A, '👍', true)).rejects.toMatchObject({ status: 404 });
    expect((await getDirectMessage(message.conversationId, message.messageId)).content).toBe('hola');
  });
  it('soft delete is idempotent, redacts content and prevents edits and new reactions', async () => {
    const { message } = await send();
    await deleteDirectMessage(message.conversationId, message.messageId, A);
    await deleteDirectMessage(message.conversationId, message.messageId, A);
    expect((await getDirectMessage(message.conversationId, message.messageId))).toMatchObject({ content: '', deleted: true });
    await expect(editDirectMessage(message.conversationId, message.messageId, A, 'new')).rejects.toMatchObject({ status: 404 });
    await expect(changeDirectReaction(message.conversationId, message.messageId, B, '👍', true)).rejects.toMatchObject({ status: 404 });
  });
  it('reactions are per user and add/remove is idempotent', async () => {
    const { message } = await send();
    const args = [message.conversationId, message.messageId, B, '👍'] as const;
    expect(await changeDirectReaction(...args, true)).toBe(true);
    expect(await changeDirectReaction(...args, true)).toBe(false);
    expect((await getDirectReactions(message.conversationId, message.messageId)).reactions).toEqual([{ emoji: '👍', count: 1, userIds: [B] }]);
    expect((await getDirectMessage(message.conversationId, message.messageId)).reactionsCount).toBe(1);
    expect(await changeDirectReaction(...args, false)).toBe(true);
    expect(await changeDirectReaction(...args, false)).toBe(false);
  });
  it('history crosses December/January and catches up in ascending order with a continuation cursor', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-12-31T10:00:00Z'));
    const first = await send('1');
    vi.setSystemTime(new Date('2026-01-02T10:00:00Z'));
    const second = await send('2', 'segundo');
    vi.setSystemTime(new Date('2026-01-03T10:00:00Z'));
    await send('3', 'tercero');
    const latest = await getDirectHistory({ conversation: first.conversation, direction: 'before', limit: 3 });
    expect(latest.items.map((message) => message.content)).toEqual(['hola', 'segundo', 'tercero']);
    const after = await getDirectHistory({ conversation: first.conversation, direction: 'after', limit: 1, cursor: first.message.messageId });
    expect(after.items.map((message) => message.content)).toEqual(['segundo']);
    expect(after.nextCursor).toBe(second.message.messageId);
    const rest = await getDirectHistory({ conversation: first.conversation, direction: 'after', limit: 10, cursor: after.nextCursor! });
    expect(rest.items.map((message) => message.content)).toEqual(['tercero']);
  });
  it('rejects invalid history cursors and an after query without a cursor', async () => {
    const { conversation } = await send();
    await expect(getDirectHistory({ conversation, direction: 'after', limit: 10 })).rejects.toThrow('requires a cursor');
    await expect(getDirectHistory({ conversation, direction: 'before', limit: 10, cursor: 'bad' })).rejects.toThrow('invalid cursor');
  });
});

describe('direct pinned messages', () => {
  it('either participant pins a message by the other one, idempotently, and history marks it', async () => {
    const { conversation, message } = await send();
    const first = await pinDirectMessage(conversation, message.messageId, B);
    expect(first).toMatchObject({ created: true, pin: { messageId: message.messageId, pinnedBy: B } });
    const again = await pinDirectMessage(conversation, message.messageId, A);
    expect(again).toEqual({ created: false, pin: first.pin });
    expect((await listDirectPins(conversation.conversationId)).map((pin) => pin.pinnedBy)).toEqual([B]);

    const history = await getDirectHistory({ conversation, direction: 'before', limit: 10 });
    expect(history.items[0]).toMatchObject({ messageId: message.messageId, pinned: true });

    expect(await deleteDirectPin(conversation.conversationId, message.messageId)).toBe(true);
    expect(await deleteDirectPin(conversation.conversationId, message.messageId)).toBe(false);
  });

  it('rejects deleted messages, blocked conversations and the pin limit', async () => {
    const { conversation, message } = await send();
    await setDirectBlock(B, A, true);
    await expect(pinDirectMessage(conversation, message.messageId, A))
      .rejects.toMatchObject({ status: 403, code: 'direct_message_blocked' });
    await setDirectBlock(B, A, false);

    for (let i = 0; i < 50; i += 1) {
      state.pins.set(`${conversation.conversationId}:p${i}`, {
        conversation_id: { toString: () => conversation.conversationId },
        message_id: { toString: () => `p${i}` }, pinned_by: { toString: () => B },
        pinned_at: new Date('2026-01-01T00:00:00Z'),
      });
    }
    await expect(pinDirectMessage(conversation, message.messageId, A))
      .rejects.toMatchObject({ status: 409, code: 'pin_limit_reached' });

    state.pins.clear();
    await deleteDirectMessage(conversation.conversationId, message.messageId, A);
    await expect(pinDirectMessage(conversation, message.messageId, A)).rejects.toMatchObject({ status: 404 });
  });

  it('the pin notice is a system message: in history, never editable nor pinnable', async () => {
    const { conversation, message } = await send();
    const notice = await createDirectSystemMessage(
      conversation.conversationId, B, { type: 'pin', pinnedMessageId: message.messageId },
    );
    expect(notice).toMatchObject({ authorId: B, content: '', system: { type: 'pin', pinnedMessageId: message.messageId } });
    const history = await getDirectHistory({ conversation, direction: 'before', limit: 10 });
    expect(history.items.find((item) => item.messageId === notice.messageId))
      .toMatchObject({ content: '', system: notice.system });
    await expect(editDirectMessage(conversation.conversationId, notice.messageId, B, 'x'))
      .rejects.toMatchObject({ status: 400, code: 'system_message_not_editable' });
    await expect(pinDirectMessage(conversation, notice.messageId, A))
      .rejects.toMatchObject({ status: 400, code: 'system_message_not_pinnable' });
  });
});
