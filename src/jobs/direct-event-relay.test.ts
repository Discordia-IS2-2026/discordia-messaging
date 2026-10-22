import { afterEach, describe, expect, it, vi } from "vitest";
import type { DirectMessage } from "../data/direct.js";
import type { PendingDirectEvent } from "../data/direct-outbox.js";
import { DirectEventRelay } from "./direct-event-relay.js";

const intent: PendingDirectEvent = {
  messageId: "581d3c50-bccb-11f1-8de9-0242ac120002",
  conversationId: "dddddddd-dddd-5ddd-8ddd-dddddddddddd",
  authorId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  recipientId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  clientMsgId: "send-1",
};
const message: DirectMessage = {
  messageId: intent.messageId,
  conversationId: intent.conversationId,
  authorId: intent.authorId,
  content: "private",
  createdAt: "2026-10-21T12:00:00Z",
  edited: false,
  deleted: false,
  reactionsCount: 0,
};
function setup() {
  const deps = {
    list: vi.fn<
      (shard: number, after?: string) => Promise<PendingDirectEvent[]>
    >(async (shard) => (shard === 0 ? [intent] : [])),
    recover: vi.fn<
      (intent: PendingDirectEvent) => Promise<DirectMessage | null>
    >(async () => message),
    publish: vi.fn<
      (message: DirectMessage, recipientId: string) => Promise<void>
    >(async () => undefined),
    complete: vi.fn<(intent: PendingDirectEvent) => Promise<void>>(
      async () => undefined,
    ),
  };
  return { deps, relay: new DirectEventRelay(deps, 1000) };
}
afterEach(() => vi.useRealTimers());

describe("DM outbox relay scheduling", () => {
  it("does not complete a pending publication until the confirm promise resolves", async () => {
    const { deps, relay } = setup();
    let confirm = () => {};
    deps.publish.mockImplementation(
      () =>
        new Promise((resolve) => {
          confirm = resolve;
        }),
    );
    const running = relay.runOnce();
    await vi.waitFor(() => expect(deps.publish).toHaveBeenCalledTimes(1));
    expect(deps.complete).not.toHaveBeenCalled();
    confirm();
    await running;
    expect(deps.complete).toHaveBeenCalledWith(intent);
  });
  it("does not let one failing repair prevent delivery of a later pending message", async () => {
    const { deps, relay } = setup();
    const next = { ...intent, clientMsgId: "send-2" };
    deps.list.mockImplementation(async (shard) =>
      shard === 0 ? [intent, next] : [],
    );
    deps.recover.mockRejectedValueOnce(new Error("partial persistence"));
    await relay.runOnce();
    expect(deps.complete.mock.calls).toEqual([[next]]);
  });
  it("retries later without dropping rows on a Cassandra or broker failure", async () => {
    const { deps, relay } = setup();
    deps.list.mockRejectedValueOnce(new Error("database offline"));
    await relay.runOnce();
    expect(deps.complete).not.toHaveBeenCalled();
    deps.publish.mockRejectedValueOnce(new Error("broker offline"));
    await relay.runOnce();
    expect(deps.complete).not.toHaveBeenCalled();
    await relay.runOnce();
    expect(deps.complete).toHaveBeenCalledTimes(1);
  });
  it("keyset pagination reaches later work even when a full page fails repeatedly", async () => {
    const { deps, relay } = setup();
    const page = Array.from({ length: 50 }, (_, index) => ({
      ...intent,
      messageId: `id-${index}`,
    }));
    const later = { ...intent, messageId: "later" };
    deps.list.mockImplementation(async (shard, after) =>
      shard === 0 ? (after ? [later] : page) : [],
    );
    deps.recover.mockImplementation(async (row) => {
      if (row !== later) throw new Error("temporarily unavailable");
      return message;
    });
    await relay.runOnce();
    expect(deps.complete).not.toHaveBeenCalled();
    await relay.runOnce();
    expect(deps.list).toHaveBeenCalledWith(0, "id-49");
    expect(deps.complete).toHaveBeenCalledWith(later);
    deps.list.mockClear();
    await relay.runOnce();
    expect(deps.list).toHaveBeenCalledWith(0, undefined);
  });
  it("automatically retries after failure and cancels its timer when stopped", async () => {
    vi.useFakeTimers();
    const { deps, relay } = setup();
    deps.publish.mockRejectedValueOnce(new Error("broker offline"));
    relay.start();
    await relay.runOnce();
    expect(deps.complete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(deps.complete).toHaveBeenCalledTimes(1);
    await relay.stop();
    const attempts = deps.list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(deps.list.mock.calls).toHaveLength(attempts);
  });
});
