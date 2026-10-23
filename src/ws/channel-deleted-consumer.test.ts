import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsumeMessage } from 'amqplib';
import type { Server as SocketIOServer } from 'socket.io';

import { config } from '../config/index.js';
import type * as RabbitMqModule from '../infra/rabbitmq.js';

const mocks = vi.hoisted(() => ({
  getRabbitMQChannel: vi.fn(),
  parseEventMessage: vi.fn(),
  isEventProcessed: vi.fn(),
  tryClaimEventId: vi.fn(),
  markChannelDeleted: vi.fn(),
  purgeChannel: vi.fn(),
  order: [] as string[],
}));

vi.mock('../infra/rabbitmq.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RabbitMqModule>();
  return {
    ...actual,
    getRabbitMQChannel: mocks.getRabbitMQChannel,
    // El setup se aplica en el acto sobre el channel falso (como con el broker conectado).
    addRabbitMQSetup: async (setup: (channel: unknown) => Promise<void>) => setup(mocks.getRabbitMQChannel()),
    parseEventMessage: mocks.parseEventMessage,
    isEventProcessed: mocks.isEventProcessed,
    tryClaimEventId: mocks.tryClaimEventId,
  };
});

vi.mock('../data/channels.js', () => ({
  markChannelDeleted: mocks.markChannelDeleted,
}));

vi.mock('../data/purge.js', () => ({
  purgeChannel: mocks.purgeChannel,
}));

import { initChannelDeletedConsumer } from './channel-deleted-consumer.js';

const EVENT_ID = 'event-1';
const CHANNEL_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CREATED_AT = '2026-09-20T10:00:00.000Z';

const msgWithRoutingKey = (routingKey: string): ConsumeMessage =>
  ({ fields: { routingKey } }) as ConsumeMessage;

describe('channel-deleted-consumer', () => {
  const channel = {
    assertQueue: vi.fn().mockResolvedValue(undefined),
    bindQueue: vi.fn().mockResolvedValue(undefined),
    consume: vi.fn().mockResolvedValue(undefined),
    ack: vi.fn(),
    nack: vi.fn(),
  };
  const disconnectSockets = vi.fn(() => mocks.order.push('disconnect'));
  const ioIn = vi.fn().mockReturnValue({ disconnectSockets });
  const io = { in: ioIn } as unknown as SocketIOServer;
  let onMessage: (msg: ConsumeMessage | null) => void;
  // vitest limpia el historial de llamadas entre tests: capturo los
  // argumentos de bindQueue apenas ocurren (mismo motivo que en
  // membership-consumer.test.ts).
  let bindQueueCalls: unknown[][];

  beforeAll(async () => {
    mocks.getRabbitMQChannel.mockReturnValue(channel);
    await initChannelDeletedConsumer(io);
    onMessage = channel.consume.mock.calls[0]![1] as typeof onMessage;
    bindQueueCalls = channel.bindQueue.mock.calls.map((call) => [...call]);
  });

  beforeEach(() => {
    mocks.order.length = 0;
    channel.ack.mockClear();
    channel.nack.mockClear();
    ioIn.mockClear();
    disconnectSockets.mockClear();
    mocks.parseEventMessage.mockReset();
    mocks.isEventProcessed.mockReset();
    mocks.isEventProcessed.mockResolvedValue(false);
    mocks.tryClaimEventId.mockReset();
    mocks.tryClaimEventId.mockImplementation(async () => {
      mocks.order.push('claim');
      return true;
    });
    mocks.markChannelDeleted.mockReset();
    mocks.markChannelDeleted.mockImplementation(async () => {
      mocks.order.push('mark');
    });
    mocks.purgeChannel.mockReset();
    mocks.purgeChannel.mockImplementation(async () => {
      mocks.order.push('purge');
      return { buckets: 2, messages: 3 };
    });
  });

  it('bindea la cola a channel.deleted y server.deleted', () => {
    expect(bindQueueCalls).toEqual([
      ['discordia-messaging.channel-deleted', config.rabbitmq.serversExchange, 'channel.deleted'],
      ['discordia-messaging.channel-deleted', config.rabbitmq.serversExchange, 'server.deleted'],
    ]);
  });

  it('descarta un mensaje malformado sin reencolar', async () => {
    mocks.parseEventMessage.mockReturnValue(undefined);
    const msg = msgWithRoutingKey('channel.deleted');

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
  });

  it('hace ack sin reprocesar si el eventId ya se procesó', async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelId: CHANNEL_ID },
    });
    mocks.isEventProcessed.mockResolvedValue(true);
    const msg = msgWithRoutingKey('channel.deleted');

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(mocks.markChannelDeleted).not.toHaveBeenCalled();
    expect(mocks.purgeChannel).not.toHaveBeenCalled();
    expect(ioIn).not.toHaveBeenCalled();
  });

  it('channel.deleted: marca, desconecta, purga y recién después registra el eventId', async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelId: CHANNEL_ID, payload: { channelCreatedAt: CREATED_AT } },
    });
    const msg = msgWithRoutingKey('channel.deleted');

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(mocks.markChannelDeleted).toHaveBeenCalledWith(CHANNEL_ID);
    expect(ioIn).toHaveBeenCalledWith(CHANNEL_ID);
    expect(disconnectSockets).toHaveBeenCalledWith(true);
    expect(mocks.purgeChannel).toHaveBeenCalledWith(CHANNEL_ID, new Date(CREATED_AT));
    // La marca va antes de la purga (bloquea escrituras nuevas) y el claim al final.
    expect(mocks.order).toEqual(['mark', 'disconnect', 'purge', 'claim']);
    expect(channel.ack).toHaveBeenCalledWith(msg);
  });

  it('channel.deleted toma el channelId del payload y tolera eventos sin channelCreatedAt', async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { payload: { channelId: CHANNEL_ID, channelCreatedAt: 'no es una fecha' } },
    });
    const msg = msgWithRoutingKey('channel.deleted');

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(mocks.purgeChannel).toHaveBeenCalledWith(CHANNEL_ID, undefined);
  });

  it('channel.deleted sin channelId en el payload: descarta sin reencolar', async () => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: {} });
    const msg = msgWithRoutingKey('channel.deleted');

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(mocks.markChannelDeleted).not.toHaveBeenCalled();
  });

  it('si la purga falla reencola SIN registrar el eventId, así el reintento la repite', async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelId: CHANNEL_ID },
    });
    mocks.purgeChannel.mockRejectedValue(new Error('cassandra down'));
    const msg = msgWithRoutingKey('channel.deleted');

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
    expect(mocks.tryClaimEventId).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
  });

  it('server.deleted: hace ack sin efecto propio (lo cubre el channel.deleted de cada canal)', async () => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: { serverId: 'x' } });
    const msg = msgWithRoutingKey('server.deleted');

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(mocks.markChannelDeleted).not.toHaveBeenCalled();
    expect(mocks.purgeChannel).not.toHaveBeenCalled();
    expect(ioIn).not.toHaveBeenCalled();
  });

  it('reencola ante un error inesperado al consultar la idempotencia', async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelId: CHANNEL_ID },
    });
    mocks.isEventProcessed.mockRejectedValue(new Error('cassandra down'));
    const msg = msgWithRoutingKey('channel.deleted');

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
  });
});
