import { EventEmitter } from "node:events";
import type { connect, Message } from "amqplib";
import type { Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmedEventPublisher } from "./confirmed-publisher.js";

const event = {
  eventId: "581d3c50-bccb-11f1-8de9-0242ac120002",
  type: "dm.created",
};
const instances: ConfirmedEventPublisher[] = [];
function publisher(
  options: { missingQueue?: boolean; timeoutMs?: number } = {},
) {
  const ch = Object.assign(new EventEmitter(), {
    prefetch: vi.fn(async () => undefined),
    assertExchange: vi.fn(async () => undefined),
    bindQueue: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {
      if (options.missingQueue) throw new Error("NOT_FOUND - queue missing");
    }),
    publish: vi.fn<(...args: unknown[]) => boolean>(() => true),
    close: vi.fn(async () => {
      ch.emit("close");
    }),
  });
  const model = Object.assign(new EventEmitter(), {
    createChannel: vi.fn(async () => {
      throw new Error("must use a confirm channel");
    }),
    createConfirmChannel: vi.fn(async () => ch),
    close: vi.fn(async () => {
      model.emit("close");
      ch.emit("close");
    }),
  });
  const logger = {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;
  const instance = new ConfirmedEventPublisher(
    "amqp://test",
    logger,
    {
      connector: vi.fn(async () => model) as unknown as typeof connect,
      initialReconnectDelayMs: 1000,
    },
    options.timeoutMs ?? 10_000,
  );
  instances.push(instance);
  const confirm = (error: Error | null = null) => {
    const callback = ch.publish.mock.calls.at(-1)![4] as (
      error: Error | null,
    ) => void;
    callback(error);
  };
  return { instance, ch, model, confirm };
}
afterEach(async () => {
  await Promise.all(instances.splice(0).map((instance) => instance.close()));
  vi.useRealTimers();
});

describe("confirmed DM publisher", () => {
  it("waits for broker ack instead of treating publish(true) as delivery", async () => {
    const { instance, ch, model, confirm } = publisher();
    await instance.start();
    const delivered = vi.fn();
    const pending = instance.publish(event).then(delivered);
    await Promise.resolve();
    expect(delivered).not.toHaveBeenCalled();
    expect(model.createConfirmChannel).toHaveBeenCalledTimes(1);
    expect(model.createChannel).not.toHaveBeenCalled();
    expect(ch.bindQueue.mock.calls.map(([queue]) => queue)).toEqual([
      "discordia-messaging.ws-fanout",
      "discordia-notifications.messaging",
    ]);
    expect(ch.publish).toHaveBeenCalledWith(
      "discordia.messaging",
      "dm.created",
      Buffer.from(JSON.stringify(event)),
      expect.objectContaining({
        persistent: true,
        mandatory: true,
        messageId: event.eventId,
      }),
      expect.any(Function),
    );
    confirm();
    await pending;
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(ch.listenerCount("return")).toBe(0);
  });
  it("accepts false backpressure only once the broker confirms", async () => {
    const { instance, ch, confirm } = publisher();
    await instance.start();
    ch.publish.mockReturnValue(false);
    const pending = instance.publish(event);
    confirm();
    await expect(pending).resolves.toBeUndefined();
  });
  it("rejects broker nack", async () => {
    const { instance, confirm } = publisher();
    await instance.start();
    const pending = instance.publish(event);
    confirm(new Error("broker nack"));
    await expect(pending).rejects.toThrow("broker nack");
  });
  it("rejects a synchronous write failure", async () => {
    const { instance, ch } = publisher();
    await instance.start();
    ch.publish.mockImplementation(() => {
      throw new Error("channel closed");
    });
    await expect(instance.publish(event)).rejects.toThrow("channel closed");
  });
  it("rejects an unroutable return even if the broker then acks", async () => {
    const { instance, ch, confirm } = publisher();
    await instance.start();
    const pending = instance.publish(event);
    ch.emit("return", { properties: { messageId: event.eventId } } as Message);
    confirm();
    await expect(pending).rejects.toThrow("unroutable");
  });
  it("rejects in-flight delivery when the connection closes", async () => {
    const { instance, model } = publisher();
    await instance.start();
    const pending = instance.publish(event);
    await model.close();
    await expect(pending).rejects.toThrow("closed before acknowledgement");
  });
  it("times out an ambiguous publish and rebuilds the channel", async () => {
    vi.useFakeTimers();
    const { instance, ch } = publisher({ timeoutMs: 50 });
    await instance.start();
    const pending = expect(instance.publish(event)).rejects.toThrow(
      "timed out",
    );
    await vi.advanceTimersByTimeAsync(50);
    await pending;
    expect(ch.close).toHaveBeenCalledTimes(1);
  });
  it("keeps events pending if consumer queues have not been provisioned", async () => {
    const { instance, ch } = publisher({ missingQueue: true });
    await instance.start();
    await expect(instance.publish(event)).rejects.toThrow("not connected");
    expect(ch.publish).not.toHaveBeenCalled();
  });
  it("fails explicitly while disconnected", async () => {
    const { instance } = publisher();
    await expect(instance.publish(event)).rejects.toThrow("not connected");
  });
});
