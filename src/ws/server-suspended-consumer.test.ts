import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsumeMessage } from "amqplib";
import type { Server as SocketIOServer } from "socket.io";

import { config } from "../config/index.js";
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
    // El setup se aplica en el acto sobre el channel falso (como con el broker conectado).
    addRabbitMQSetup: async (setup: (channel: unknown) => Promise<void>) => setup(mocks.getRabbitMQChannel()),
    parseEventMessage: mocks.parseEventMessage,
    tryClaimEventId: mocks.tryClaimEventId,
  };
});

import { initServerSuspendedConsumer } from "./server-suspended-consumer.js";

const EVENT_ID = "event-1";
const SERVER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHANNEL_IDS = [
  "dddddddd-dddd-4ddd-8ddd-000000000001",
  "dddddddd-dddd-4ddd-8ddd-000000000002",
];
const msg = { fields: { routingKey: "server.suspended" } } as ConsumeMessage;

describe("server-suspended-consumer", () => {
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
  let setupCalls: { assertQueue: unknown[][]; bindQueue: unknown[][] };

  beforeAll(async () => {
    mocks.getRabbitMQChannel.mockReturnValue(channel);
    await initServerSuspendedConsumer(io);
    onMessage = channel.consume.mock.calls[0]![1] as typeof onMessage;
    setupCalls = {
      assertQueue: channel.assertQueue.mock.calls.map((call) => [...call]),
      bindQueue: channel.bindQueue.mock.calls.map((call) => [...call]),
    };
  });

  beforeEach(() => {
    channel.ack.mockClear();
    channel.nack.mockClear();
    ioIn.mockClear();
    disconnectSockets.mockClear();
    mocks.parseEventMessage.mockReset();
    mocks.tryClaimEventId.mockReset();
  });

  it("usa una cola durable propia bindeada a server.suspended", () => {
    expect(setupCalls.assertQueue).toEqual([
      ["discordia-messaging.server-suspended", { durable: true }],
    ]);
    expect(setupCalls.bindQueue).toEqual([
      [
        "discordia-messaging.server-suspended",
        config.rabbitmq.serversExchange,
        "server.suspended",
      ],
    ]);
  });

  it("desconecta solo los sockets de los canales del servidor y hace ack", async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { serverId: SERVER_ID, channelIds: CHANNEL_IDS },
    });
    mocks.tryClaimEventId.mockResolvedValue(true);

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledWith(msg));

    // Una sola llamada con las rooms de canal; nunca la room user:{id}.
    expect(ioIn).toHaveBeenCalledTimes(1);
    expect(ioIn).toHaveBeenCalledWith(CHANNEL_IDS);
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });

  it("acepta channelIds dentro de payload (envelope de servers)", async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { payload: { serverId: SERVER_ID, channelIds: CHANNEL_IDS } },
    });
    mocks.tryClaimEventId.mockResolvedValue(true);

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(ioIn).toHaveBeenCalledWith(CHANNEL_IDS);
  });

  it("un servidor sin canales hace ack sin tocar sockets", async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelIds: [] },
    });
    mocks.tryClaimEventId.mockResolvedValue(true);

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(ioIn).not.toHaveBeenCalled();
  });

  it("hace ack sin reprocesar si el eventId ya se vio", async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelIds: CHANNEL_IDS },
    });
    mocks.tryClaimEventId.mockResolvedValue(false);

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(ioIn).not.toHaveBeenCalled();
  });

  it.each([
    ["mensaje malformado", undefined],
    ["sin channelIds", { eventId: EVENT_ID, event: { serverId: SERVER_ID } }],
    [
      "channelIds no UUID",
      { eventId: EVENT_ID, event: { channelIds: ["general"] } },
    ],
  ])("%s: descarta sin reencolar", async (_name, parsed) => {
    mocks.parseEventMessage.mockReturnValue(parsed);

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(mocks.tryClaimEventId).not.toHaveBeenCalled();
    expect(ioIn).not.toHaveBeenCalled();
  });

  it("reencola ante un error inesperado", async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelIds: CHANNEL_IDS },
    });
    mocks.tryClaimEventId.mockRejectedValue(new Error("cassandra down"));

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
  });
});
