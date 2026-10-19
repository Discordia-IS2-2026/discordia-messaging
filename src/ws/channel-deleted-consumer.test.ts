import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsumeMessage } from "amqplib";
import type { Server as SocketIOServer } from "socket.io";

import { config } from "../config/index.js";
import type * as RabbitMqModule from "../infra/rabbitmq.js";

const mocks = vi.hoisted(() => ({
  getRabbitMQChannel: vi.fn(),
  parseEventMessage: vi.fn(),
  tryClaimEventId: vi.fn(),
  markChannelDeleted: vi.fn(),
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

vi.mock("../data/channels.js", () => ({
  markChannelDeleted: mocks.markChannelDeleted,
}));

import { initChannelDeletedConsumer } from "./channel-deleted-consumer.js";

const EVENT_ID = "event-1";
const CHANNEL_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const msgWithRoutingKey = (routingKey: string): ConsumeMessage =>
  ({ fields: { routingKey } }) as ConsumeMessage;

describe("channel-deleted-consumer", () => {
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
    channel.ack.mockClear();
    channel.nack.mockClear();
    ioIn.mockClear();
    disconnectSockets.mockClear();
    mocks.parseEventMessage.mockReset();
    mocks.tryClaimEventId.mockReset();
    mocks.markChannelDeleted.mockReset();
    mocks.markChannelDeleted.mockResolvedValue(undefined);
  });

  it("bindea la cola a channel.deleted y server.deleted", () => {
    expect(bindQueueCalls).toEqual([
      [
        "discordia-messaging.channel-deleted",
        config.rabbitmq.serversExchange,
        "channel.deleted",
      ],
      [
        "discordia-messaging.channel-deleted",
        config.rabbitmq.serversExchange,
        "server.deleted",
      ],
    ]);
  });

  it("descarta un mensaje malformado sin reencolar", async () => {
    mocks.parseEventMessage.mockReturnValue(undefined);
    const msg = msgWithRoutingKey("channel.deleted");

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
  });

  it("hace ack sin reprocesar si el eventId ya se vio", async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelId: CHANNEL_ID },
    });
    mocks.tryClaimEventId.mockResolvedValue(false);
    const msg = msgWithRoutingKey("channel.deleted");

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(mocks.markChannelDeleted).not.toHaveBeenCalled();
    expect(ioIn).not.toHaveBeenCalled();
  });

  it("channel.deleted: marca el canal, desconecta la room y hace ack", async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelId: CHANNEL_ID },
    });
    mocks.tryClaimEventId.mockResolvedValue(true);
    const msg = msgWithRoutingKey("channel.deleted");

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(mocks.markChannelDeleted).toHaveBeenCalledWith(CHANNEL_ID);
    expect(ioIn).toHaveBeenCalledWith(CHANNEL_ID);
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });

  it("channel.deleted sin channelId en el payload: descarta sin reencolar", async () => {
    mocks.parseEventMessage.mockReturnValue({ eventId: EVENT_ID, event: {} });
    mocks.tryClaimEventId.mockResolvedValue(true);
    const msg = msgWithRoutingKey("channel.deleted");

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(mocks.markChannelDeleted).not.toHaveBeenCalled();
  });

  it("server.deleted: hace ack sin ningún efecto (bloqueante documentado)", async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { serverId: "x" },
    });
    mocks.tryClaimEventId.mockResolvedValue(true);
    const msg = msgWithRoutingKey("server.deleted");

    onMessage(msg);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalled());

    expect(mocks.markChannelDeleted).not.toHaveBeenCalled();
    expect(ioIn).not.toHaveBeenCalled();
  });

  it("reencola ante un error inesperado", async () => {
    mocks.parseEventMessage.mockReturnValue({
      eventId: EVENT_ID,
      event: { channelId: CHANNEL_ID },
    });
    mocks.tryClaimEventId.mockRejectedValue(new Error("cassandra down"));
    const msg = msgWithRoutingKey("channel.deleted");

    onMessage(msg);
    await vi.waitFor(() => expect(channel.nack).toHaveBeenCalled());

    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
  });
});
