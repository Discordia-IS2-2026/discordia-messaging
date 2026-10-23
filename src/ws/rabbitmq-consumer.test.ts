import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ConsumeMessage } from 'amqplib';
import { io as ioClient } from 'socket.io-client';
import type { Socket as ClientSocket } from 'socket.io-client';
import { Server as SocketIOServer } from 'socket.io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as RabbitMqModule from '../infra/rabbitmq.js';
import type * as DirectModule from '../data/direct.js';

const mocks = vi.hoisted(() => ({
  getRabbitMQChannel: vi.fn(),
  parseEventMessage: vi.fn(),
  tryClaimEventId: vi.fn(),
  getDirectConversation: vi.fn(), getDirectMessage: vi.fn(),
}));
vi.mock('../data/direct.js', async (original) => ({
  ...await original<typeof DirectModule>(),
  getDirectConversation: mocks.getDirectConversation, getDirectMessage: mocks.getDirectMessage,
}));

vi.mock('../infra/rabbitmq.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RabbitMqModule>();
  return {
    ...actual,
    getRabbitMQChannel: mocks.getRabbitMQChannel,
    // El setup se aplica en el acto sobre el channel falso (como con el broker conectado).
    addRabbitMQSetup: async (setup: (channel: unknown) => Promise<void>) => setup(mocks.getRabbitMQChannel()),
    parseEventMessage: mocks.parseEventMessage,
    tryClaimEventId: mocks.tryClaimEventId,
  };
});

import { initWsFanoutConsumer } from './rabbitmq-consumer.js';
import { userRoom } from './rooms.js';
import { DirectError } from '../data/direct.js';

const EVENT_ID = 'event-1';
const CHANNEL_ID = '11111111-2222-3333-4444-555555555555';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MESSAGE_ID = '581d3c50-bccb-11f1-8de9-0242ac120002';
const CREATED_AT = '2026-10-09T15:00:00.000Z';
const conversation = { conversationId: CHANNEL_ID, participantIds: [A, B], createdAt: CREATED_AT };
const message = {
  conversationId: CHANNEL_ID, messageId: MESSAGE_ID, authorId: A, content: 'private stored message',
  createdAt: CREATED_AT, edited: false, deleted: false, reactionsCount: 0,
};
const dmEvent = {
  eventId: EVENT_ID, type: 'dm.created', conversationId: CHANNEL_ID, messageId: MESSAGE_ID,
  senderId: A, recipientId: B, createdAt: CREATED_AT,
};

const msgWithRoutingKey = (routingKey: string): ConsumeMessage =>
  ({ fields: { routingKey } }) as ConsumeMessage;

describe('initWsFanoutConsumer', () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: SocketIOServer;
  let port: number;
  let channel: {
    assertQueue: ReturnType<typeof vi.fn>;
    bindQueue: ReturnType<typeof vi.fn>;
    unbindQueue: ReturnType<typeof vi.fn>;
    consume: ReturnType<typeof vi.fn>;
    ack: ReturnType<typeof vi.fn>;
    nack: ReturnType<typeof vi.fn>;
  };
  let onMessage: (msg: ConsumeMessage | null) => void;
  let startupBindings: unknown[][];
  let startupUnbindings: unknown[][];
  const clients: ClientSocket[] = [];

  beforeAll(async () => {
    // Servidor de socket.io real, sin el middleware de auth de ws/server.ts
    // (eso ya se prueba aparte en server.test.ts) — acá solo hace falta un
    // socket ya unido a la room del canal, para verificar la entrega real.
    httpServer = createServer();
    io = new SocketIOServer(httpServer);
    io.on('connection', (socket) => {
      socket.join(CHANNEL_ID);
    });
    io.of('/direct').on('connection', (socket) => {
      void socket.join(userRoom(String(socket.handshake.query.userId)));
    });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as AddressInfo).port;

    channel = {
      assertQueue: vi.fn().mockResolvedValue(undefined),
      bindQueue: vi.fn().mockResolvedValue(undefined),
      unbindQueue: vi.fn().mockResolvedValue(undefined),
      consume: vi.fn().mockResolvedValue(undefined),
      ack: vi.fn(),
      nack: vi.fn(),
    };
    mocks.getRabbitMQChannel.mockReturnValue(channel);

    await initWsFanoutConsumer(io);
    startupBindings = channel.bindQueue.mock.calls.map((args) => [...args]);
    startupUnbindings = channel.unbindQueue.mock.calls.map((args) => [...args]);
    onMessage = channel.consume.mock.calls[0]![1] as typeof onMessage;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => io.close(() => resolve()));
  });

  beforeEach(() => {
    channel.ack.mockClear();
    channel.nack.mockClear();
    mocks.parseEventMessage.mockReset();
    mocks.tryClaimEventId.mockReset();
    mocks.getDirectConversation.mockReset().mockResolvedValue(conversation);
    mocks.getDirectMessage.mockReset().mockResolvedValue(message);
  });

  afterEach(() => {
    for (const client of clients.splice(0)) {
      client.close();
    }
  });

  const connectToRoom = (): Promise<ClientSocket> =>
    new Promise((resolve, reject) => {
      const client = ioClient(`http://localhost:${port}`, {
        reconnection: false,
        timeout: 2000,
        forceNew: true,
      });
      clients.push(client);
      client.once('connect', () => resolve(client));
      client.once('connect_error', reject);
    });

  it('emite message.created por socket.io y un cliente conectado a la room lo recibe', async () => {
    const client = await connectToRoom();
    const received = new Promise((resolve) => client.once('message.created', resolve));

    const event = { eventId: EVENT_ID, channelId: CHANNEL_ID, content: 'hola' };
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event });
    mocks.tryClaimEventId.mockResolvedValue(true);

    onMessage(msgWithRoutingKey('message.created'));

    await expect(received).resolves.toEqual(event);
    expect(channel.ack).toHaveBeenCalled();
  });

  it('no reemite un eventId duplicado', async () => {
    const client = await connectToRoom();
    const receivedEvents: unknown[] = [];
    client.on('message.created', (payload: unknown) => receivedEvents.push(payload));

    const event = { eventId: EVENT_ID, channelId: CHANNEL_ID, content: 'hola' };
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event });

    // Primera entrega: eventId nuevo, se emite y se ackea.
    mocks.tryClaimEventId.mockResolvedValueOnce(true);
    onMessage(msgWithRoutingKey('message.created'));
    await vi.waitFor(() => expect(receivedEvents).toHaveLength(1));

    // Redelivery (misma clave): ya visto, se ackea sin reprocesar.
    mocks.tryClaimEventId.mockResolvedValueOnce(false);
    onMessage(msgWithRoutingKey('message.created'));
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledTimes(2));

    expect(receivedEvents).toHaveLength(1);
  });
  const directClient = (userId: string): Promise<ClientSocket> => new Promise((resolve, reject) => {
    const client = ioClient(`http://localhost:${port}/direct`, { query: { userId }, forceNew: true, reconnection: false });
    clients.push(client);
    client.once('connect', () => resolve(client));
    client.once('connect_error', reject);
  });
  it('binds every dm event and removes all durable legacy bindings', () => {
    const names = {
      'direct.message.created': 'dm.created', 'direct.message.updated': 'dm.updated',
      'direct.message.deleted': 'dm.deleted', 'direct.reaction.added': 'dm.reaction.added',
      'direct.reaction.removed': 'dm.reaction.removed',
    };
    for (const [oldName, name] of Object.entries(names)) {
      expect(startupBindings).toContainEqual(['discordia-messaging.ws-fanout', 'discordia.messaging', name]);
      expect(startupBindings).not.toContainEqual(['discordia-messaging.ws-fanout', 'discordia.messaging', oldName]);
      expect(startupUnbindings).toContainEqual(['discordia-messaging.ws-fanout', 'discordia.messaging', oldName]);
    }
  });
  it('hydrates dm.created and delivers the stored message only to both participants and their tabs', async () => {
    const connected = await Promise.all([directClient(A), directClient(A), directClient(B), directClient(C), connectToRoom()]);
    const received = connected.map(() => [] as unknown[]);
    connected.forEach((client, index) => client.on('dm.created', (event) => received[index]!.push(event)));
    // Extra body fields cannot replace the persisted message or canonical recipients.
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: { ...dmEvent, type: 'untrusted', content: 'fake', conversation: { participantIds: [A, C] } } });
    mocks.tryClaimEventId.mockResolvedValue(true);
    onMessage(msgWithRoutingKey('dm.created'));
    await vi.waitFor(() => expect(received.slice(0, 3).map((events) => events.length)).toEqual([1, 1, 1]));
    expect(received[3]).toEqual([]);
    expect(received[4]).toEqual([]);
    expect(received[0]![0]).toEqual({ eventId: EVENT_ID, type: 'dm.created', conversation, message });
    expect(mocks.getDirectConversation).toHaveBeenCalledWith(CHANNEL_ID, A);
    expect(mocks.getDirectMessage).toHaveBeenCalledWith(CHANNEL_ID, MESSAGE_ID);
    mocks.tryClaimEventId.mockResolvedValue(false);
    onMessage(msgWithRoutingKey('dm.created'));
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledTimes(2));
    expect(received.slice(0, 3).map((events) => events.length)).toEqual([1, 1, 1]);
  });
  it('retries a database failure before claiming the event so delivery is still possible', async () => {
    const client = await directClient(B);
    const received: unknown[] = [];
    client.on('dm.created', (event) => received.push(event));
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: dmEvent });
    mocks.getDirectMessage.mockRejectedValueOnce(new Error('Cassandra temporarily unavailable'));
    mocks.tryClaimEventId.mockResolvedValue(true);
    onMessage(msgWithRoutingKey('dm.created'));
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalledWith(expect.anything(), false, true));
    expect(mocks.tryClaimEventId).not.toHaveBeenCalled();
    expect(received).toEqual([]);
    onMessage(msgWithRoutingKey('dm.created'));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(channel.ack).toHaveBeenCalledTimes(1);
  });
  it.each([
    { conversationId: 'bad' }, { senderId: 'bad' }, { recipientId: A },
    { messageId: CHANNEL_ID }, { createdAt: 'bad date' },
  ])('discards malformed dm.created before consulting storage (%j)', async (invalid) => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: { ...dmEvent, ...invalid } });
    onMessage(msgWithRoutingKey('dm.created'));
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalledWith(expect.anything(), false, false));
    expect(mocks.getDirectConversation).not.toHaveBeenCalled();
    expect(mocks.tryClaimEventId).not.toHaveBeenCalled();
  });
  it.each([
    { recipientId: C }, { senderId: B, recipientId: A }, { createdAt: '2026-10-09T15:01:00.000Z' },
  ])('rejects a DM event that disagrees with the persisted participants or message (%j)', async (invalid) => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: { ...dmEvent, ...invalid } });
    onMessage(msgWithRoutingKey('dm.created'));
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalledWith(expect.anything(), false, false));
    expect(mocks.tryClaimEventId).not.toHaveBeenCalled();
  });
  it('discards an event referencing a missing message', async () => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: dmEvent });
    mocks.getDirectMessage.mockRejectedValue(new DirectError(404, 'not_found', 'message not found'));
    onMessage(msgWithRoutingKey('dm.created'));
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalledWith(expect.anything(), false, false));
    expect(mocks.tryClaimEventId).not.toHaveBeenCalled();
  });
  it('normalizes an already-queued legacy creation event to dm.created for its participants', async () => {
    const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const c = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const connected = await Promise.all([directClient(a), directClient(a), directClient(b), directClient(c), connectToRoom()]);
    const received = connected.map(() => [] as unknown[]);
    connected.forEach((client, index) => client.on('dm.created', (event) => received[index]!.push(event)));
    const event = { eventId: EVENT_ID, type: 'untrusted.body.type', conversation: { conversationId: CHANNEL_ID, participantIds: [a, b] }, message: { content: 'private' } };
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event });
    mocks.tryClaimEventId.mockResolvedValue(true);
    onMessage(msgWithRoutingKey('direct.message.created'));
    await vi.waitFor(() => expect(received.slice(0, 3).map((events) => events.length)).toEqual([1, 1, 1]));
    expect(received[3]).toEqual([]);
    expect(received[4]).toEqual([]);
    expect(received[0]![0]).toEqual({ ...event, type: 'dm.created' });
    mocks.tryClaimEventId.mockResolvedValue(false);
    onMessage(msgWithRoutingKey('direct.message.created'));
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledTimes(2));
    expect(received.slice(0, 3).map((events) => events.length)).toEqual([1, 1, 1]);
  });
  it.each([undefined, { conversationId: CHANNEL_ID, participantIds: ['bad', 'also-bad'] },
    { conversationId: CHANNEL_ID, participantIds: [CHANNEL_ID, CHANNEL_ID] }])('discards private events with invalid recipients', async (conversation) => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: { eventId: EVENT_ID, conversation } });
    onMessage(msgWithRoutingKey('dm.updated'));
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalledWith(expect.anything(), false, false));
    expect(mocks.tryClaimEventId).not.toHaveBeenCalled();
  });
  it.each(['dm.updated', 'dm.deleted', 'dm.reaction.added', 'dm.reaction.removed'])(
    'forwards %s with the same name and only to its two participants', async (type) => {
      const [sender, recipient, outsider] = await Promise.all([directClient(A), directClient(B), directClient(C)]);
      const received = [sender, recipient, outsider].map(() => [] as unknown[]);
      [sender, recipient, outsider].forEach((client, index) => client.on(type, (event) => received[index]!.push(event)));
      const event = {
        eventId: EVENT_ID, type: 'untrusted', conversation,
        ...(type.startsWith('dm.reaction.')
          ? { messageId: MESSAGE_ID, userId: A, emoji: '👍', reactions: [] }
          : { message }),
      };
      mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event });
      mocks.tryClaimEventId.mockResolvedValue(true);
      onMessage(msgWithRoutingKey(type));
      await vi.waitFor(() => expect(received.slice(0, 2).map((events) => events.length)).toEqual([1, 1]));
      expect(received[2]).toEqual([]);
      expect(received[0]![0]).toEqual({ ...event, type });
      expect(mocks.getDirectMessage).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['direct.message.updated', 'dm.updated'], ['direct.message.deleted', 'dm.deleted'],
    ['direct.reaction.added', 'dm.reaction.added'], ['direct.reaction.removed', 'dm.reaction.removed'],
  ])('normalizes an already-queued %s event to %s', async (oldName, type) => {
    const client = await directClient(B);
    const received = new Promise((resolve) => client.once(type, resolve));
    const event = { eventId: EVENT_ID, type: oldName, conversation, message };
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event });
    mocks.tryClaimEventId.mockResolvedValue(true);
    onMessage(msgWithRoutingKey(oldName));
    await expect(received).resolves.toEqual({ ...event, type });
  });
});
