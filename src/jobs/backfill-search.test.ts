import type { Client } from "cassandra-driver";
import { beforeEach, describe, expect, it, vi } from "vitest";

const index = vi.hoisted(() => vi.fn());
vi.mock("../data/search-index.js", () => ({ indexSearchDocument: index }));
import { backfillSearch, backfillSearchOnce } from "./backfill-search.js";

describe("search backfill", () => {
  beforeEach(() => index.mockReset());

  it("loads old messages page by page, excludes deleted rows and supports reruns", async () => {
    const row = (id: string, deleted = false) => ({
      get: (key: string) =>
        ({
          channel_id: "channel",
          message_id: id,
          author_id: "author",
          content: "entrega",
          deleted,
        } as Record<string, unknown>)[key],
    });
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [row("one"), row("deleted", true)],
        pageState: "next-page",
      })
      .mockResolvedValueOnce({ rows: [row("two")], pageState: undefined });
    expect(await backfillSearch({ execute } as unknown as Client)).toBe(2);
    expect(execute.mock.calls[1]![2]).toEqual({
      fetchSize: 100,
      pageState: "next-page",
    });
    expect(index).toHaveBeenCalledTimes(2);
    expect(index).toHaveBeenCalledWith({
      channelId: "channel",
      messageId: "one",
      authorId: "author",
      content: "entrega",
    });
    execute.mockResolvedValueOnce({ rows: [row("one")], pageState: undefined });
    expect(await backfillSearch({ execute } as unknown as Client)).toBe(1);
  });

  it("skips the history when this database already completed the job", async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [{}] });
    expect(await backfillSearchOnce({ execute } as unknown as Client)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(index).not.toHaveBeenCalled();
  });

  it("marks an empty history as completed too", async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [] });
    expect(await backfillSearchOnce({ execute } as unknown as Client)).toBe(0);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[2]).toEqual([
      expect.stringContaining("INSERT INTO discordia_messaging.message_search_jobs"),
      ["message-search-v1", expect.any(Date)],
      { prepare: true },
    ]);
  });

  it("leaves failed indexing unmarked and retries successfully", async () => {
    const row = {
      get: (key: string) =>
        ({ channel_id: "channel", message_id: "one", author_id: "author", content: "hello" } as Record<string, unknown>)[key],
    };
    const execute = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [] });
    const client = { execute } as unknown as Client;
    index.mockRejectedValueOnce(new Error("index unavailable"));
    await expect(backfillSearchOnce(client)).rejects.toThrow("index unavailable");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls.some(([query]) => String(query).includes("INSERT INTO"))).toBe(false);
    expect(await backfillSearchOnce(client)).toBe(1);
    expect(execute.mock.calls[4]![0]).toContain("INSERT INTO");
  });
});
