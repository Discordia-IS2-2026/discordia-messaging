import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsumeMessage } from 'amqplib';
import type { Server as SocketIOServer } from 'socket.io';

import { config } from '../config/index.js';
import type * as RabbitMqModule from '../infra/rabbitmq.js';

const mocks = vi.hoisted(() => ({
  getRabbitMQChannel: vi.fn(),
  parseEventMessage: vi.fn(),
  tryClaimEventId: vi.fn(),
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

import { initMembershipRevokedConsumer } from './membership-consumer.js';

const EVENT_ID = 'event-1';
const USER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

describe('membership-consumer', () => {
  const channel = {
    assertQueue: vi.fn().mockResolvedValue(undefined),
    bindQueue: vi.fn().mockResolvedValue(undefined),
    consume: vi.fn().mockResolvedValue(undefined),
    ack: vi.fn(),
    nack: vi.fn(),
  };
  const disconnectSockets = vi.fn();
  const ioIn = vi.fn().mockReturnValue({ disconnectSockets });
  const io = { in: ioIn } as unknown as SocketIOServer;
  let onMessage: (msg: ConsumeMessage | null) => void;
  // vitest limpia el historial de llamadas de los mocks entre tests, así que
  // las llamadas hechas acá en beforeAll no sobreviven hasta el primer it();
  // se capturan los argumentos apenas ocurren en vez de inspeccionar
  // channel.assertQueue/bindQueue.mock.calls más tarde.
  let assertQueueArgs: unknown[];
  let bindQueueArgs: unknown[];

  beforeAll(async () => {
    mocks.getRabbitMQChannel.mockReturnValue(channel);
    await initMembershipRevokedConsumer(io);
    onMessage = channel.consume.mock.calls[0]![1] as typeof onMessage;
    assertQueueArgs = channel.assertQueue.mock.calls[0]!;
    bindQueueArgs = channel.bindQueue.mock.calls[0]!;
  });

  beforeEach(() => {
    channel.ack.mockClear();
    channel.nack.mockClear();
    ioIn.mockClear();
    disconnectSockets.mockClear();
    mocks.parseEventMessage.mockReset();
    mocks.tryClaimEventId.mockReset();
  });

  it('bindea la cola al routing key y exchange correctos', () => {
    expect(assertQueueArgs).toEqual(['discordia-messaging.membership-revoked', { durable: true }]);
    expect(bindQueueArgs).toEqual([
      'discordia-messaging.membership-revoked',
      config.rabbitmq.serversExchange,
      'membership.revoked',
    ]);
  });

  it('descarta un mensaje malformado sin reencolar', async () => {
    mocks.parseEventMessage.mockReturnValue(undefined);
    const msg = {} as ConsumeMessage;

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(channel.ack).not.toHaveBeenCalled();
  });

  it('descarta si falta userId en el payload', async () => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: {} });
    const msg = {} as ConsumeMessage;

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
  });

  it('hace ack sin desconectar si el eventId ya se procesó', async () => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: { userId: USER_ID } });
    mocks.tryClaimEventId.mockResolvedValue(false);
    const msg = {} as ConsumeMessage;

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(ioIn).not.toHaveBeenCalled();
    expect(channel.ack).toHaveBeenCalledWith(msg);
  });

  it('desconecta los sockets del usuario y hace ack', async () => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: { userId: USER_ID } });
    mocks.tryClaimEventId.mockResolvedValue(true);
    const msg = {} as ConsumeMessage;

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(ioIn).toHaveBeenCalledWith(`user:${USER_ID}`);
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });

  it('un ack/nack sobre un channel ya cerrado (reconexión) no deja una promesa rechazada sin manejar', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const closed = (): never => {
      throw new Error('IllegalOperationError: Channel closed');
    };
    channel.ack.mockImplementationOnce(closed);
    channel.nack.mockImplementationOnce(closed);
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: { userId: USER_ID } });
    mocks.tryClaimEventId.mockResolvedValue(true);

    try {
      onMessage({} as ConsumeMessage);
      await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('reencola ante un error inesperado', async () => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: { userId: USER_ID } });
    mocks.tryClaimEventId.mockRejectedValue(new Error('cassandra down'));
    const msg = {} as ConsumeMessage;

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
  });
});
