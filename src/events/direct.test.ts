import { types } from 'cassandra-driver';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectMessage } from '../data/direct.js';

const mocks = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('amqplib', () => ({
  connect: async () => ({
    on: vi.fn(), close: vi.fn(),
    createChannel: async () => ({
      on: vi.fn(), assertExchange: vi.fn(), prefetch: vi.fn(), close: vi.fn(), publish: mocks.publish,
    }),
  }),
}));
import { closeRabbitMQ, initRabbitMQ } from '../infra/rabbitmq.js';
import { publishDmCreated } from './direct.js';

const senderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const recipientId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const message: DirectMessage = {
  conversationId: 'dddddddd-dddd-5ddd-8ddd-dddddddddddd',
  messageId: types.TimeUuid.now().toString(), authorId: senderId,
  content: 'PRIVATE TEXT MUST NEVER APPEAR IN NOTIFICATIONS',
  createdAt: '2026-10-09T12:34:56.000Z', edited: false, deleted: false, reactionsCount: 0,
};
beforeEach(async () => {
  mocks.publish.mockReset().mockReturnValue(true);
  await initRabbitMQ();
});
afterEach(() => closeRabbitMQ());

describe('dm.created RabbitMQ notification contract', () => {
  it('publishes the exact JSON contract on a separate routing key, with no content', async () => {
    await publishDmCreated(message, recipientId);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    const [exchange, routingKey, body, options] = mocks.publish.mock.calls[0]!;
    expect(exchange).toBe('discordia.messaging');
    expect(routingKey).toBe('dm.created');
    expect(options).toMatchObject({ contentType: 'application/json', persistent: true });
    const event = JSON.parse((body as Buffer).toString('utf8'));
    expect(event).toEqual({
      eventId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      type: 'dm.created', conversationId: message.conversationId, messageId: message.messageId,
      senderId, recipientId, createdAt: message.createdAt,
    });
    expect((body as Buffer).toString('utf8')).not.toContain(message.content);
  });
  it('does not turn a completed send into a failure when RabbitMQ is unavailable', async () => {
    mocks.publish.mockImplementation(() => { throw new Error('broker offline'); });
    await expect(publishDmCreated(message, recipientId)).resolves.toBeUndefined();
  });
});
