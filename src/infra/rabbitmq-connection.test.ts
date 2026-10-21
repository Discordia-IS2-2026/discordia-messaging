import { EventEmitter } from 'node:events';

import type { Channel, connect } from 'amqplib';
import type { Logger } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RabbitMQConnection } from './rabbitmq-connection.js';

type FakeChannel = EventEmitter & {
  closed: boolean;
  prefetchCount?: number;
  prefetch: (count: number) => Promise<void>;
  close: () => Promise<void>;
};

type FakeModel = EventEmitter & {
  closed: boolean;
  channels: FakeChannel[];
  createChannel: () => Promise<FakeChannel>;
  close: () => Promise<void>;
};

const fakeModel = (): FakeModel => {
  const model: FakeModel = Object.assign(new EventEmitter(), {
    closed: false,
    channels: [] as FakeChannel[],
    createChannel: async () => {
      if (model.closed) throw new Error('Connection closed');
      const channel: FakeChannel = Object.assign(new EventEmitter(), {
        closed: false,
        prefetch: async (count: number) => {
          channel.prefetchCount = count;
        },
        close: async () => {
          channel.closed = true;
        },
      });
      model.channels.push(channel);
      return channel;
    },
    close: async () => {
      if (model.closed) return;
      model.closed = true;
      model.emit('close');
    },
  });
  return model;
};

/** Broker falso: cada connect() sigue el guion ('fail' = ECONNREFUSED); después, siempre 'ok'. */
const fakeBroker = (script: Array<'ok' | 'fail'> = []) => {
  const models: FakeModel[] = [];
  let calls = 0;
  let down = false;
  const connector = vi.fn(async () => {
    const outcome = script[calls++] ?? (down ? 'fail' : 'ok');
    if (outcome === 'fail') throw new Error('connect ECONNREFUSED 127.0.0.1:5672');
    const model = fakeModel();
    models.push(model);
    return model;
  }) as unknown as typeof connect;
  return {
    connector,
    models,
    calls: () => calls,
    last: () => models[models.length - 1]!,
    setDown: (value: boolean) => {
      down = value;
    },
  };
};

const fakeLogger = () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return logger as typeof logger & Logger;
};

const waitFor = async (condition: () => boolean, timeoutMs = 1000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

const fast = { initialReconnectDelayMs: 1, maxReconnectDelayMs: 5 };

const connections: RabbitMQConnection[] = [];
const create = (broker: ReturnType<typeof fakeBroker>, logger = fakeLogger(), options = {}) => {
  const connection = new RabbitMQConnection('amqp://test', logger, {
    ...fast,
    connector: broker.connector,
    ...options,
  });
  connections.push(connection);
  return { connection, logger };
};

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

describe('RabbitMQConnection', () => {
  it('conecta, fija el prefetch y aplica los setups en orden', async () => {
    const broker = fakeBroker();
    const { connection, logger } = create(broker);
    const order: string[] = [];
    await connection.addSetup(async () => {
      order.push('exchanges');
    });
    await connection.addSetup(async () => {
      order.push('consumer');
    });

    await connection.start();

    expect(connection.isConnected()).toBe(true);
    expect(order).toEqual(['exchanges', 'consumer']);
    expect(broker.last().channels[0]!.prefetchCount).toBe(10);
    expect(connection.getChannel()).toBe(broker.last().channels[0]);
    expect(logger.info).toHaveBeenCalledWith('connected to RabbitMQ');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('arranca con el broker caído sin tirar y reintenta en segundo plano hasta conectar', async () => {
    const broker = fakeBroker(['fail', 'fail', 'fail']);
    const { connection, logger } = create(broker);
    const setup = vi.fn(async () => undefined);
    await connection.addSetup(setup);

    await expect(connection.start()).resolves.toBeUndefined();
    expect(connection.isConnected()).toBe(false);
    await expect(connection.ping()).rejects.toThrow('RabbitMQ is not connected');

    await waitFor(() => connection.isConnected());
    expect(broker.calls()).toBe(4);
    expect(setup).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: expect.any(Number) }),
      'could not connect to RabbitMQ; will retry',
    );
    expect(logger.info).toHaveBeenCalledWith({ attempt: 3 }, 'reconnected to RabbitMQ');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('espera con backoff exponencial y tope entre intentos', async () => {
    const broker = fakeBroker(['fail', 'fail', 'fail', 'fail', 'fail']);
    const { connection, logger } = create(broker, fakeLogger(), {
      initialReconnectDelayMs: 1,
      maxReconnectDelayMs: 4,
    });

    await connection.start();
    await waitFor(() => connection.isConnected());

    const delays = logger.info.mock.calls
      .filter(([, message]) => message === 'scheduling RabbitMQ reconnection')
      .map(([fields]) => (fields as { delayMs: number }).delayMs);
    expect(delays).toEqual([1, 2, 4, 4, 4]);
  });

  it('una conexión cerrada por el broker (CONNECTION_FORCED) reconecta y reaplica topología y consumers', async () => {
    const broker = fakeBroker();
    const { connection, logger } = create(broker);
    const applied: Channel[] = [];
    await connection.addSetup(async (channel) => {
      applied.push(channel);
    });
    await connection.start();
    const first = broker.last();

    // amqplib emite 'error' (CONNECTION_FORCED - broker forced connection closure) y después 'close'.
    first.emit('error', new Error("CONNECTION_FORCED - broker forced connection closure with reason 'shutdown'"));
    first.closed = true;
    first.emit('close');

    expect(connection.isConnected()).toBe(false);
    expect(connection.getChannel()).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith('RabbitMQ connection lost; reconnecting');

    await waitFor(() => connection.isConnected());
    expect(broker.models).toHaveLength(2);
    expect(applied).toHaveLength(2);
    expect(applied[1]).toBe(broker.last().channels[0]);
    expect(applied[1]).not.toBe(applied[0]);
    expect(connection.getChannel()).toBe(applied[1]);
    expect(logger.info).toHaveBeenCalledWith({ attempt: 1 }, 'reconnected to RabbitMQ');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('sigue reintentando mientras el broker tarda en volver (sin límite de intentos)', async () => {
    const broker = fakeBroker();
    const { connection } = create(broker);
    await connection.start();

    broker.setDown(true);
    await broker.last().close();
    await waitFor(() => broker.calls() >= 8);
    expect(connection.isConnected()).toBe(false);

    broker.setDown(false);
    await waitFor(() => connection.isConnected());
  });

  it('un channel cerrado por el broker reconstruye la conexión', async () => {
    const broker = fakeBroker();
    const { connection } = create(broker);
    const setup = vi.fn(async () => undefined);
    await connection.addSetup(setup);
    await connection.start();
    const first = broker.last();

    // Ej. PRECONDITION_FAILED: el broker cierra el channel pero no la conexión.
    first.channels[0]!.emit('error', new Error('PRECONDITION_FAILED'));
    first.channels[0]!.emit('close');

    await waitFor(() => broker.models.length === 2 && connection.isConnected());
    expect(first.closed).toBe(true);
    expect(setup).toHaveBeenCalledTimes(2);
  });

  it('si un setup falla al conectar, cierra y reintenta todo', async () => {
    const broker = fakeBroker();
    const { connection, logger } = create(broker);
    const setup = vi
      .fn<(channel: Channel) => Promise<void>>()
      .mockRejectedValueOnce(new Error('assertQueue failed'))
      .mockResolvedValue(undefined);
    await connection.addSetup(setup);

    await connection.start();
    expect(connection.isConnected()).toBe(false);
    expect(broker.models[0]!.closed).toBe(true);

    await waitFor(() => connection.isConnected());
    expect(setup).toHaveBeenCalledTimes(2);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('no cuenta como conectada si la conexión se cae mientras se aplican los setups', async () => {
    const broker = fakeBroker();
    const { connection } = create(broker);
    let dropped = false;
    await connection.addSetup(async () => {
      if (!dropped) {
        dropped = true;
        await broker.last().close();
      }
    });

    await connection.start();
    expect(connection.isConnected()).toBe(false);

    await waitFor(() => connection.isConnected());
    expect(broker.models).toHaveLength(2);
  });

  it('addSetup con conexión: lo aplica en el acto; si falla, no tira y reconstruye la conexión', async () => {
    const broker = fakeBroker();
    const { connection } = create(broker);
    await connection.start();

    const ok = vi.fn(async () => undefined);
    await connection.addSetup(ok);
    expect(ok).toHaveBeenCalledWith(broker.last().channels[0]);

    const flaky = vi
      .fn<(channel: Channel) => Promise<void>>()
      .mockRejectedValueOnce(new Error('channel closed'))
      .mockResolvedValue(undefined);
    await expect(connection.addSetup(flaky)).resolves.toBeUndefined();

    await waitFor(() => broker.models.length === 2 && connection.isConnected());
    expect(ok).toHaveBeenCalledTimes(2);
    expect(flaky).toHaveBeenCalledTimes(2);
  });

  it('close() corta los reintentos', async () => {
    const broker = fakeBroker();
    broker.setDown(true);
    const { connection } = create(broker, fakeLogger(), { initialReconnectDelayMs: 20, maxReconnectDelayMs: 20 });
    await connection.start();
    const calls = broker.calls();

    await connection.close();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(broker.calls()).toBe(calls);
    expect(connection.isConnected()).toBe(false);
  });

  it('close() con conexión: la cierra, no reconecta y no loguea la pérdida', async () => {
    const broker = fakeBroker();
    const { connection, logger } = create(broker);
    await connection.start();

    await connection.close();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(broker.last().closed).toBe(true);
    expect(broker.models).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalledWith('RabbitMQ connection lost; reconnecting');
  });

  it('close() durante un connect() en curso descarta la conexión que llega tarde', async () => {
    let release: (model: FakeModel) => void = () => undefined;
    const pending = fakeModel();
    const connector = vi.fn(
      () => new Promise<FakeModel>((resolve) => (release = resolve)),
    ) as unknown as typeof connect;
    const connection = new RabbitMQConnection('amqp://test', fakeLogger(), { ...fast, connector });
    connections.push(connection);

    const started = connection.start();
    await connection.close();
    release(pending);
    await started;

    expect(pending.closed).toBe(true);
    expect(connection.isConnected()).toBe(false);
  });

  it('ping hace un round trip real y falla sin conexión', async () => {
    const broker = fakeBroker();
    const { connection } = create(broker);
    await expect(connection.ping()).rejects.toThrow('RabbitMQ is not connected');

    await connection.start();
    await expect(connection.ping()).resolves.toBeUndefined();
    // El canal de prueba se abre y se cierra (además del compartido).
    expect(broker.last().channels).toHaveLength(2);
    expect(broker.last().channels[1]!.closed).toBe(true);
  });

  it('start() dos veces no abre dos conexiones', async () => {
    const broker = fakeBroker();
    const { connection } = create(broker);
    await connection.start();
    await connection.start();
    expect(broker.calls()).toBe(1);
  });

  it('el error de close() al apagar se loguea en warn y no tira', async () => {
    const broker = fakeBroker();
    const { connection, logger } = create(broker);
    await connection.start();
    broker.last().close = async () => {
      throw new Error('socket hang up');
    };

    await expect(connection.close()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.anything(), 'error closing RabbitMQ connection');
  });
});
