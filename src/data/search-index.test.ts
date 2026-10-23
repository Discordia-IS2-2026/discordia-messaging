import { types } from "cassandra-driver";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), batch: vi.fn() }));
vi.mock("../infra/cassandra.js", () => ({ getCassandraClient: () => mocks }));
import {
  indexSearchDocument,
  readSearchMessage,
  searchBuckets,
  searchCandidates,
  searchKey,
  searchKeys,
} from "./search-index.js";

const id = types.TimeUuid.fromDate(new Date("2026-01-31T23:59:59Z")).toString();
const document = {
  channelId: "channel",
  messageId: id,
  authorId: "AUTHOR",
  content: "La Entrega",
};
const row = (values: Record<string, unknown>) => ({
  get: (key: string) => values[key],
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.execute.mockResolvedValue({ rows: [], first: () => null });
});

describe("search index", () => {
  it("indexes literal substrings of 1–3 Unicode codepoints and author, without duplicates", () => {
    const keys = searchKeys("A😊Aa", "AUTHOR");
    expect(keys).toEqual(
      expect.arrayContaining([
        "text:a",
        "text:😊",
        "text:a😊",
        "text:a😊a",
        "author:author",
      ]),
    );
    expect(new Set(keys).size).toBe(keys.length);
    expect(searchKey("ENTREGA", undefined)).toBe("text:ent");
    expect(searchKey(undefined, "author")).toBe("author:author");
  });
  it("writes bounded, retryable batches and derives the original calendar month", async () => {
    await indexSearchDocument(document);
    expect(mocks.batch).toHaveBeenCalled();
    const [queries, options] = mocks.batch.mock.calls[0]!;
    expect(queries.length).toBeLessThanOrEqual(32);
    expect(queries[0].params).toEqual([
      "channel",
      202601,
      "author:author",
      new Date("2026-01-31T23:59:59Z"),
      id,
    ]);
    expect(options).toEqual({ prepare: true, logged: false });
    expect(mocks.execute.mock.calls[0]![1]).toEqual(["channel", 202601]);
    mocks.batch.mockClear();
    await indexSearchDocument({
      ...document,
      content: Array.from({ length: 100 }, (_, i) =>
        String.fromCodePoint(1000 + i),
      ).join(""),
    });
    expect(mocks.batch.mock.calls.length).toBeGreaterThan(1);
    expect(mocks.batch.mock.calls.every(([batch]) => batch.length <= 32)).toBe(
      true,
    );
  });
  it("does not index deleted messages or acknowledge a failed posting write", async () => {
    await indexSearchDocument({ ...document, deleted: true });
    expect(mocks.batch).not.toHaveBeenCalled();
    mocks.batch.mockRejectedValue(new Error("Cassandra unavailable"));
    await expect(indexSearchDocument(document)).rejects.toThrow("Cassandra");
    expect(mocks.execute).not.toHaveBeenCalled();
  });
  it("uses bounded partition queries and tuple pagination, never ALLOW FILTERING", async () => {
    mocks.execute.mockResolvedValue({
      rows: [
        row({ created_at: new Date("2026-01-31T23:59:59Z"), message_id: id }),
      ],
    });
    const candidates = await searchCandidates(
      "channel",
      202601,
      "text:ent",
      25,
    );
    expect(candidates[0]).toMatchObject({ bucket: 202601, messageId: id });
    await searchCandidates("channel", 202601, "text:ent", 25, candidates[0]);
    expect(mocks.execute.mock.calls[1]![0]).toContain(
      "(created_at, message_id) < (?, ?)",
    );
    expect(mocks.execute.mock.calls[1]![1]).toEqual([
      "channel",
      202601,
      "text:ent",
      new Date("2026-01-31T23:59:59Z"),
      id,
      25,
    ]);
    expect(
      mocks.execute.mock.calls.some(([query]) =>
        query.includes("ALLOW FILTERING"),
      ),
    ).toBe(false);
    mocks.execute.mockResolvedValue({ rows: [row({ bucket: 202601 })] });
    expect(await searchBuckets("channel")).toEqual([202601]);
  });
  it("reads live content and suppresses deleted or missing rows", async () => {
    const candidate = {
      channelId: "channel",
      bucket: 202601,
      messageId: id,
      createdAt: "2026-01-31T23:59:59.000Z",
    };
    mocks.execute.mockResolvedValue({
      first: () =>
        row({
          author_id: "author",
          content: "Nueva entrega",
          edited: true,
          deleted: false,
        }),
    });
    expect(await readSearchMessage(candidate)).toMatchObject({
      content: "Nueva entrega",
      edited: true,
    });
    mocks.execute.mockResolvedValue({ first: () => row({ deleted: true }) });
    expect(await readSearchMessage(candidate)).toBeNull();
    mocks.execute.mockResolvedValue({ first: () => null });
    expect(await readSearchMessage(candidate)).toBeNull();
  });
});
