import { types } from 'cassandra-driver';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectMessage } from '../data/direct.js';

const mocks = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('../infra/confirmed-publisher.js', () => ({ directEventPublisher: { publish: mocks.publish } }));
import { publishDmCreated } from './direct.js';

const senderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const recipientId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const message: DirectMessage = {
  conversationId: 'dddddddd-dddd-5ddd-8ddd-dddddddddddd',
  messageId: types.TimeUuid.now().toString(), authorId: senderId,
  content: 'PRIVATE TEXT MUST NEVER APPEAR IN NOTIFICATIONS',
  createdAt: '2026-10-09T12:34:56.000Z', edited: false, deleted: false, reactionsCount: 0,
};
beforeEach(() => {
  mocks.publish.mockReset().mockResolvedValue(undefined);
});

describe('dm.created RabbitMQ notification contract', () => {
  it('publishes the exact allowlist with stable identity and no private content', async () => {
    await publishDmCreated(message, recipientId);
    await publishDmCreated(message, recipientId);
    const event = {
      eventId: message.messageId,
      type: 'dm.created', conversationId: message.conversationId, messageId: message.messageId,
      senderId, recipientId, createdAt: message.createdAt,
    };
    expect(mocks.publish.mock.calls).toEqual([[event], [event]]);
    expect(JSON.stringify(event)).not.toContain(message.content);
  });
  it('propagates missing confirmation so the relay retains the pending publication', async () => {
    mocks.publish.mockRejectedValue(new Error('broker offline'));
    await expect(publishDmCreated(message, recipientId)).rejects.toThrow('broker offline');
  });
});
