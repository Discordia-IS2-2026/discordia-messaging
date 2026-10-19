import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buckets: vi.fn(),
  candidates: vi.fn(),
  read: vi.fn(),
  deleted: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("./search-index.js", () => ({
  searchBuckets: mocks.buckets,
  searchCandidates: mocks.candidates,
  readSearchMessage: mocks.read,
  searchKey: (q: string | undefined, author: string) =>
    q ? `text:${q.slice(0, 3).toLowerCase()}` : `author:${author}`,
}));
vi.mock("./channels.js", () => ({ isChannelDeleted: mocks.deleted }));

import { accessibleSearchChannels, searchMessages } from "./search.js";
import { config } from "../config/index.js";
import type { SearchCandidate, SearchMessage } from "./search-index.js";

const SERVER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHANNEL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUTHOR = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const input = { serverId: SERVER, q: "entrega", limit: 25 };
const candidates: SearchCandidate[] = [];
const messages = new Map<string, SearchMessage | null>();
const candidate = (id: string, date: string, channelId = CHANNEL) => ({
  channelId,
  bucket: Number(date.slice(0, 7).replace("-", "")),
  messageId: id,
  createdAt: date,
});
const add = (
  id: string,
  date: string,
  content = "La entrega es mañana",
  authorId = AUTHOR,
  channelId = CHANNEL,
) => {
  const item = candidate(id, date, channelId);
  candidates.push(item);
  messages.set(id, { ...item, content, authorId, edited: false });
};

beforeEach(() => {
  vi.resetAllMocks();
  config.serversServiceUrl = "http://servers:4020";
  vi.stubGlobal("fetch", mocks.fetch);
  candidates.length = 0;
  messages.clear();
  mocks.fetch.mockImplementation(
    async () =>
      new Response(
        JSON.stringify([
          { id: CHANNEL, serverId: SERVER, type: "TEXT" },
          { id: OTHER, serverId: SERVER, type: "TEXT" },
          { id: "voice", serverId: SERVER, type: "VOICE" },
        ]),
        { status: 200 },
      ),
  );
  mocks.deleted.mockResolvedValue(false);
  mocks.buckets.mockImplementation(async (channel: string) => [
    ...new Set(
      candidates
        .filter((item) => item.channelId === channel)
        .map((item) => item.bucket),
    ),
  ]);
  mocks.candidates.mockImplementation(
    async (
      channel: string,
      bucket: number,
      _key: string,
      limit: number,
      before?: SearchCandidate,
    ) =>
      candidates
        .filter(
          (item) =>
            item.channelId === channel &&
            item.bucket === bucket &&
            (!before ||
              item.createdAt < before.createdAt ||
              (item.createdAt === before.createdAt &&
                item.messageId < before.messageId)),
        )
        .sort(
          (a, b) =>
            b.createdAt.localeCompare(a.createdAt) ||
            b.messageId.localeCompare(a.messageId),
        )
        .slice(0, limit),
  );
  mocks.read.mockImplementation(
    async (item: SearchCandidate) => messages.get(item.messageId) ?? null,
  );
});

describe("server message search", () => {
  it("matches literal case-insensitive text and author with AND, across accessible channels", async () => {
    add("one", "2026-10-16T10:00:00.000Z", "ENTREGA de mañana");
    add("two", "2026-10-16T11:00:00.000Z", "Otra entrega", AUTHOR, OTHER);
    add("three", "2026-10-16T12:00:00.000Z", "entrega", "other-author");
    add("four", "2026-10-16T13:00:00.000Z", "entrenamiento");
    const page = await searchMessages({ ...input, authorId: AUTHOR }, AUTHOR);
    expect(page.items.map((item) => item.messageId)).toEqual(["two", "one"]);
    expect(page.nextCursor).toBeNull();
    expect(mocks.fetch.mock.calls[0]![1].headers["x-user-id"]).toBe(AUTHOR);
  });
  it("allows author-only queries and returns normal empty pages for no match", async () => {
    add("one", "2026-10-16T10:00:00.000Z");
    expect(
      (
        await searchMessages(
          { serverId: SERVER, authorId: AUTHOR, limit: 25 },
          AUTHOR,
        )
      ).items,
    ).toHaveLength(1);
    expect(
      await searchMessages({ ...input, q: "inexistente" }, AUTHOR),
    ).toEqual({ items: [], nextCursor: null });
  });
  it("uses live snapshots after edits and excludes missing/deleted messages", async () => {
    add("one", "2026-10-16T10:00:00.000Z");
    add("two", "2026-10-16T11:00:00.000Z");
    messages.set("one", {
      ...messages.get("one")!,
      content: "Texto editado",
      edited: true,
    });
    messages.set("two", null);
    expect((await searchMessages(input, AUTHOR)).items).toEqual([]);
    expect(
      (await searchMessages({ ...input, q: "editado" }, AUTHOR)).items[0],
    ).toMatchObject({ content: "Texto editado", edited: true });
  });
  it("never consults other-server/deleted channels or trusts cursor permissions", async () => {
    add(
      "private",
      "2026-10-16T11:00:00.000Z",
      "entrega",
      AUTHOR,
      "private-channel",
    );
    add("deleted", "2026-10-16T12:00:00.000Z", "entrega", AUTHOR, OTHER);
    mocks.deleted.mockImplementation(async (id: string) => id === OTHER);
    expect((await searchMessages(input, AUTHOR)).items).toEqual([]);
    expect(mocks.buckets.mock.calls.map(([id]) => id)).toEqual([CHANNEL]);
  });
  it("paginates deterministically across channels/months and binds cursors to filters and user", async () => {
    add("a", "2026-09-30T10:00:00.000Z");
    add("b", "2026-10-16T10:00:00.000Z");
    add("c", "2026-10-16T10:00:00.000Z", "entrega", AUTHOR, OTHER);
    const first = await searchMessages({ ...input, limit: 1 }, AUTHOR);
    expect(first.items[0]?.messageId).toBe("c");
    const second = await searchMessages(
      { ...input, limit: 1, cursor: first.nextCursor! },
      AUTHOR,
    );
    expect(second.items[0]?.messageId).toBe("b");
    const third = await searchMessages(
      { ...input, limit: 1, cursor: second.nextCursor! },
      AUTHOR,
    );
    expect(third.items[0]?.messageId).toBe("a");
    expect(third.nextCursor).toBeNull();
    await expect(
      searchMessages(
        { ...input, q: "otro", cursor: first.nextCursor! },
        AUTHOR,
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      searchMessages({ ...input, cursor: first.nextCursor! }, "another-user"),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      searchMessages(
        { ...input, cursor: `${first.nextCursor!}tampered` },
        AUTHOR,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
  it("rejects revoked membership on following pages and rechecks access before returning", async () => {
    add("one", "2026-10-16T10:00:00.000Z");
    add("two", "2026-10-16T11:00:00.000Z");
    const first = await searchMessages({ ...input, limit: 1 }, AUTHOR);
    mocks.fetch.mockResolvedValue(new Response("", { status: 403 }));
    await expect(
      searchMessages({ ...input, cursor: first.nextCursor! }, AUTHOR),
    ).rejects.toMatchObject({ status: 403 });
    mocks.fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify([{ id: CHANNEL, serverId: SERVER, type: "TEXT" }]),
        { status: 200 },
      ),
    );
    await expect(searchMessages(input, AUTHOR)).rejects.toMatchObject({
      status: 403,
    });
  });
  it.each([50, 100])(
    "keeps a continuation at a %i-result boundary when remaining candidates span channels",
    async (limit) => {
      const total = limit + 20;
      for (let i = 0; i < total; i += 1)
        add(
          String(i).padStart(4, "0"),
          "2026-10-16T10:00:00.000Z",
          "entrega",
          AUTHOR,
          i % 2 === 0 ? CHANNEL : OTHER,
        );
      const first = await searchMessages({ ...input, limit }, AUTHOR);
      expect(first.items).toHaveLength(limit);
      expect(first.nextCursor).toEqual(expect.any(String));
      const second = await searchMessages(
        { ...input, limit, cursor: first.nextCursor! },
        AUTHOR,
      );
      expect(second.items).toHaveLength(20);
      expect(second.nextCursor).toBeNull();
      expect(
        new Set([...first.items, ...second.items].map((item) => item.messageId))
          .size,
      ).toBe(total);
    },
  );
  it("bounds stale candidate work and returns continuation instead of a false end", async () => {
    for (let i = 0; i < 501; i += 1)
      add(String(i).padStart(4, "0"), "2026-10-16T10:00:00.000Z", "obsoleto");
    const page = await searchMessages(input, AUTHOR);
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(mocks.read).toHaveBeenCalledTimes(500);
    expect(
      (await searchMessages({ ...input, cursor: page.nextCursor! }, AUTHOR))
        .nextCursor,
    ).toBeNull();
  });
  it.each([403, 404, 500])(
    "fails closed on Servers status %i",
    async (status) => {
      mocks.fetch.mockResolvedValue(new Response("", { status }));
      await expect(searchMessages(input, AUTHOR)).rejects.toMatchObject({
        status: status === 500 ? 503 : status,
      });
      expect(mocks.read).not.toHaveBeenCalled();
    },
  );
  it("rejects malformed or cross-server channel responses and dependency failures", async () => {
    mocks.fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          { id: CHANNEL, serverId: "another-server", type: "TEXT" },
        ]),
      ),
    );
    await expect(
      accessibleSearchChannels(SERVER, AUTHOR),
    ).rejects.toMatchObject({ status: 503 });
    mocks.fetch.mockRejectedValue(new Error("network unavailable"));
    await expect(
      accessibleSearchChannels(SERVER, AUTHOR),
    ).rejects.toMatchObject({ status: 503 });
  });
});
