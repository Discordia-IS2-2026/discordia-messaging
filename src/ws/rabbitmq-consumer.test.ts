import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import type { ConsumeMessage } from "amqplib";
import { io as ioClient } from "socket.io-client";
import type { Socket as ClientSocket } from "socket.io-client";
import { Server as SocketIOServer } from "socket.io";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type * as RabbitMqModule from "../infra/rabbitmq.js";

const mocks = vi.hoisted(() => ({
  getRabbitMQChannel: vi.fn(),
  parseEventMessage: vi.fn(),
  tryClaimEventId: vi.fn(),
}));

vi.mock("../infra/rabbitmq.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RabbitMqModule>();
  return {
    ...actual,
    getRabbitMQChannel: mocks.getRabbitMQChannel,
    parseEventMessage: mocks.parseEventMessage,
    tryClaimEventId: mocks.tryClaimEventId,
  };
});

import { initWsFanoutConsumer } from "./rabbitmq-consumer.js";

const EVENT_ID = "event-1";
const CHANNEL_ID = "11111111-2222-3333-4444-555555555555";

const msgWithRoutingKey = (routingKey: string): ConsumeMessage =>
  ({ fields: { routingKey } }) as ConsumeMessage;

describe("initWsFanoutConsumer", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: SocketIOServer;
  let port: number;
  let channel: {
    assertQueue: ReturnType<typeof vi.fn>;
    bindQueue: ReturnType<typeof vi.fn>;
    consume: ReturnType<typeof vi.fn>;
    ack: ReturnType<typeof vi.fn>;
    nack: ReturnType<typeof vi.fn>;
  };
  let onMessage: (msg: ConsumeMessage | null) => void;
  const clients: ClientSocket[] = [];

  beforeAll(async () => {
    // Servidor de socket.io real, sin el middleware de auth de ws/server.ts
    // (eso ya se prueba aparte en server.test.ts) — acá solo hace falta un
    // socket ya unido a la room del canal, para verificar la entrega real.
    httpServer = createServer();
    io = new SocketIOServer(httpServer);
    io.on("connection", (socket) => {
      socket.join(CHANNEL_ID);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as AddressInfo).port;

    channel = {
      assertQueue: vi.fn().mockResolvedValue(undefined),
      bindQueue: vi.fn().mockResolvedValue(undefined),
      consume: vi.fn().mockResolvedValue(undefined),
      ack: vi.fn(),
      nack: vi.fn(),
    };
    mocks.getRabbitMQChannel.mockReturnValue(channel);

    await initWsFanoutConsumer(io);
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
      client.once("connect", () => resolve(client));
      client.once("connect_error", reject);
    });

  it("emite message.created por socket.io y un cliente conectado a la room lo recibe", async () => {
    const client = await connectToRoom();
    const received = new Promise((resolve) =>
      client.once("message.created", resolve),
    );

    const event = { eventId: EVENT_ID, channelId: CHANNEL_ID, content: "hola" };
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event });
    mocks.tryClaimEventId.mockResolvedValue(true);

    onMessage(msgWithRoutingKey("message.created"));

    await expect(received).resolves.toEqual(event);
    expect(channel.ack).toHaveBeenCalled();
  });

  it("no reemite un eventId duplicado", async () => {
    const client = await connectToRoom();
    const receivedEvents: unknown[] = [];
    client.on("message.created", (payload: unknown) =>
      receivedEvents.push(payload),
    );

    const event = { eventId: EVENT_ID, channelId: CHANNEL_ID, content: "hola" };
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event });

    // Primera entrega: eventId nuevo, se emite y se ackea.
    mocks.tryClaimEventId.mockResolvedValueOnce(true);
    onMessage(msgWithRoutingKey("message.created"));
    await vi.waitFor(() => expect(receivedEvents).toHaveLength(1));

    // Redelivery (misma clave): ya visto, se ackea sin reprocesar.
    mocks.tryClaimEventId.mockResolvedValueOnce(false);
    onMessage(msgWithRoutingKey("message.created"));
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledTimes(2));

    expect(receivedEvents).toHaveLength(1);
  });
});
