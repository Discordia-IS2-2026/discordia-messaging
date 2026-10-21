import { EventEmitter } from 'node:events';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('amqplib', () => ({ connect: mocks.connect }));
vi.mock('../logging/logger.js', () => ({ loggerFor: () => mocks.logger }));

const { closeRabbitMQ, initRabbitMQ, pingRabbitMQ, publishEvent, addRabbitMQSetup } = await import(
  './rabbitmq.js'
);
const { createHealthServer } = await import('../http/health.js');

type Fn = ReturnType<typeof vi.fn>;
type FakeChannel = EventEmitter & { assertExchange: Fn; prefetch: Fn; publish: Fn; close: Fn };

const brokerModel = () => {
  const channels: FakeChannel[] = [];
  const model = Object.assign(new EventEmitter(), {
    closed: false,
    channels,
    createChannel: vi.fn(async () => {
      const channel = Object.assign(new EventEmitter(), {
        assertExchange: vi.fn(async () => undefined),
        prefetch: vi.fn(async () => undefined),
        publish: vi.fn(() => true),
        close: vi.fn(async () => undefined),
      }) as unknown as FakeChannel;
      channels.push(channel);
      return channel;
    }),
    close: vi.fn(async () => {
      if (model.closed) return;
      model.closed = true;
      model.emit('close');
    }),
  });
  return model;
};

/** Lo que hace amqplib cuando el broker se reinicia: 'error' (CONNECTION_FORCED) y 'close'. */
const brokerRestart = (model: ReturnType<typeof brokerModel>) => {
  model.emit('error', new Error("CONNECTION_FORCED - broker forced connection closure with reason 'shutdown'"));
  model.closed = true;
  model.emit('close');
};

const refused = () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5672'));

const payload = {
  channelId: '11111111-2222-3333-4444-555555555555',
  messageId: '581d3c50-bccb-11f1-8de9-0242ac120002',
  content: 'TEXTO PRIVADO QUE NUNCA VA A LOS LOGS',
};

const readyz = () => request(createHealthServer({ rabbitmq: pingRabbitMQ })).get('/readyz');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  mocks.connect.mockReset();
  Object.values(mocks.logger).forEach((fn) => fn.mockReset());
});

afterEach(async () => {
  await closeRabbitMQ();
  vi.useRealTimers();
});

describe('RabbitMQ de messaging (reconexión)', () => {
  it('arranca con el broker caído sin tirar, publica sin colgarse y /readyz da 503 hasta reconectar', async () => {
    const model = brokerModel();
    mocks.connect.mockImplementationOnce(refused).mockResolvedValueOnce(model);

    await expect(initRabbitMQ()).resolves.toBeUndefined();
    expect(mocks.logger.warn).toHaveBeenCalledWith('RabbitMQ not available at startup; retrying in the background');

    // Publicar desconectado: resuelve, warn con ids y nunca el contenido.
    await expect(publishEvent('message.created', payload)).resolves.toBeUndefined();
    const [fields, message] = mocks.logger.warn.mock.calls.at(-1)!;
    expect(message).toBe('RabbitMQ is not connected; event not published');
    expect(fields).toEqual({
      type: 'message.created',
      eventId: expect.any(String),
      channelId: payload.channelId,
      messageId: payload.messageId,
    });
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain(payload.content);

    const down = await readyz();
    expect(down.status).toBe(503);
    expect(down.body.checks).toEqual({ rabbitmq: 'unavailable' });

    // Pasa el backoff: reconecta y vuelve a declarar los exchanges.
    await vi.advanceTimersByTimeAsync(1000);
    const channel = model.channels[0]!;
    expect(channel.assertExchange).toHaveBeenCalledWith('discordia.messaging', 'topic', { durable: true });
    expect(mocks.logger.info).toHaveBeenCalledWith({ attempt: 1 }, 'reconnected to RabbitMQ');

    const up = await readyz();
    expect(up.status).toBe(200);

    await publishEvent('message.created', payload);
    expect(channel.publish).toHaveBeenCalledTimes(1);
    expect(channel.publish.mock.calls[0]!.slice(0, 2)).toEqual(['discordia.messaging', 'message.created']);
  });

  it('después de un reinicio del broker: 503 mientras está caído, y al reconectar 200 con todo reaplicado', async () => {
    const first = brokerModel();
    const second = brokerModel();
    mocks.connect
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(refused)
      .mockResolvedValueOnce(second);
    const consumerSetup = vi.fn(async () => undefined);

    await initRabbitMQ();
    await addRabbitMQSetup(consumerSetup);
    expect(consumerSetup).toHaveBeenCalledWith(first.channels[0]);
    expect((await readyz()).status).toBe(200);

    brokerRestart(first);
    expect(mocks.logger.warn).toHaveBeenCalledWith('RabbitMQ connection lost; reconnecting');
    expect((await readyz()).status).toBe(503);
    await expect(publishEvent('dm.created', { conversationId: 'c1', messageId: 'm1' })).resolves.toBeUndefined();
    expect(first.channels[0]!.publish).not.toHaveBeenCalled();

    // 1er reintento (1 s): el broker sigue caído. 2do (2 s más): vuelve.
    await vi.advanceTimersByTimeAsync(1000);
    expect((await readyz()).status).toBe(503);
    await vi.advanceTimersByTimeAsync(2000);

    const channel = second.channels[0]!;
    expect(channel.assertExchange).toHaveBeenCalledTimes(2);
    expect(consumerSetup).toHaveBeenLastCalledWith(channel);
    expect(mocks.logger.info).toHaveBeenCalledWith({ attempt: 2 }, 'reconnected to RabbitMQ');
    expect((await readyz()).status).toBe(200);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('un publish que falla porque el channel se está cerrando no tira', async () => {
    const model = brokerModel();
    mocks.connect.mockResolvedValueOnce(model);
    await initRabbitMQ();
    model.channels[0]!.publish.mockImplementation(() => {
      throw new Error('Channel closed');
    });

    await expect(publishEvent('message.deleted', payload)).resolves.toBeUndefined();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'message.deleted', messageId: payload.messageId }),
      'RabbitMQ publish failed; event not published',
    );
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain(payload.content);
  });

  it('closeRabbitMQ corta los reintentos', async () => {
    mocks.connect.mockImplementation(refused);
    await initRabbitMQ();
    const attempts = mocks.connect.mock.calls.length;

    await closeRabbitMQ();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.connect.mock.calls.length).toBe(attempts);
  });
});
