import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
const permissions = new Map<string, string[]>();
const serversResponse = async (url: URL) => {
  const match = url.pathname.match(
    /^\/internal\/channels\/([^/]+)\/membership$/,
  );
  if (match) {
    const effective = permissions.get(match[1]!) ?? [];
    return new Response(
      JSON.stringify({
        allowed: effective.includes("VIEW_CHANNEL"),
        serverId: SERVER,
        channelType: match[1] === "voice" ? "VOICE" : "TEXT",
        permissions: effective,
      }),
    );
  }
  if (url.pathname !== `/servers/${SERVER}/channels`)
    throw new Error("unexpected Servers route");
  return new Response(
    JSON.stringify([
      { id: CHANNEL, serverId: SERVER, type: "TEXT" },
      { id: OTHER, serverId: SERVER, type: "TEXT" },
      { id: "voice", serverId: SERVER, type: "VOICE" },
    ]),
  );
};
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
  config.skipMembershipCheck = false;
  vi.stubGlobal("fetch", mocks.fetch);
  candidates.length = 0;
  messages.clear();
  permissions.clear();
  permissions.set(CHANNEL, ["VIEW_CHANNEL", "SEND_MESSAGES"]);
  permissions.set(OTHER, ["VIEW_CHANNEL"]);
  mocks.fetch.mockImplementation(serversResponse);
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("server message search", () => {
  it.each([
    { q: "entrega" },
    { authorId: AUTHOR },
    { q: "entrega", authorId: AUTHOR },
  ])(
    "excludes VIEW_CHANNEL-denied channels before reading the index: %j",
    async (filters) => {
      add("public", "2026-10-16T10:00:00.000Z");
      add("restricted", "2026-10-16T11:00:00.000Z", "entrega", AUTHOR, OTHER);
      permissions.set(OTHER, ["SEND_MESSAGES"]);
      const result = await searchMessages(
        { serverId: SERVER, limit: 25, ...filters },
        AUTHOR,
      );
      expect(result.items.map((item) => item.messageId)).toEqual(["public"]);
      expect(mocks.buckets.mock.calls.map(([id]) => id)).toEqual([CHANNEL]);
      expect(
        mocks.read.mock.calls.map(([item]) => item.channelId),
      ).not.toContain(OTHER);
    },
  );
  it("checks effective permissions even when SKIP_MEMBERSHIP_CHECK is enabled", async () => {
    config.skipMembershipCheck = true;
    permissions.set(OTHER, []);
    expect(await accessibleSearchChannels(SERVER, AUTHOR)).toEqual([CHANNEL]);
  });
  it("rechecks VIEW_CHANNEL before responding when an override changes during the search", async () => {
    add("public", "2026-10-16T10:00:00.000Z");
    add("revoked", "2026-10-16T11:00:00.000Z", "entrega", AUTHOR, OTHER);
    mocks.read.mockImplementation(async (item: SearchCandidate) => {
      permissions.set(OTHER, []);
      return messages.get(item.messageId);
    });
    const result = await searchMessages(input, AUTHOR);
    expect(result.items.map((item) => item.messageId)).toEqual(["public"]);
  });
  it("drops a revoked channel on the next page without trusting the cursor", async () => {
    add("public", "2026-10-16T10:00:00.000Z");
    add("restricted", "2026-10-16T11:00:00.000Z", "entrega", AUTHOR, OTHER);
    const first = await searchMessages({ ...input, limit: 1 }, AUTHOR);
    expect(first.items[0]?.messageId).toBe("restricted");
    permissions.set(OTHER, []);
    mocks.buckets.mockClear();
    const second = await searchMessages(
      { ...input, limit: 1, cursor: first.nextCursor! },
      AUTHOR,
    );
    expect(second.items.map((item) => item.messageId)).toEqual(["public"]);
    expect(mocks.buckets.mock.calls.map(([id]) => id)).toEqual([CHANNEL]);
  });
  it.each([403, 404])(
    "excludes an individually forbidden or deleted channel (%i)",
    async (status) => {
      mocks.fetch.mockImplementation((url: URL) =>
        url.pathname.includes(`/channels/${OTHER}/`)
          ? Promise.resolve(new Response(null, { status }))
          : serversResponse(url),
      );
      expect(await accessibleSearchChannels(SERVER, AUTHOR)).toEqual([CHANNEL]);
    },
  );
  it.each([401, 500])(
    "fails closed when channel permissions cannot be verified (%i)",
    async (status) => {
      mocks.fetch.mockImplementation((url: URL) =>
        url.pathname.startsWith("/internal/")
          ? Promise.resolve(new Response(null, { status }))
          : serversResponse(url),
      );
      await expect(searchMessages(input, AUTHOR)).rejects.toMatchObject({
        status: 503,
      });
      expect(mocks.buckets).not.toHaveBeenCalled();
      expect(mocks.read).not.toHaveBeenCalled();
    },
  );
  it.each([
    { allowed: true },
    {
      allowed: "true",
      serverId: SERVER,
      channelType: "TEXT",
      permissions: ["VIEW_CHANNEL"],
    },
    {
      allowed: true,
      serverId: "another-server",
      channelType: "TEXT",
      permissions: ["VIEW_CHANNEL"],
    },
    {
      allowed: true,
      serverId: SERVER,
      channelType: "VOICE",
      permissions: ["VIEW_CHANNEL"],
    },
  ])("fails closed on an incompatible access response: %j", async (body) => {
    mocks.fetch.mockImplementation((url: URL) =>
      url.pathname.startsWith("/internal/")
        ? Promise.resolve(new Response(JSON.stringify(body)))
        : serversResponse(url),
    );
    await expect(searchMessages(input, AUTHOR)).rejects.toMatchObject({
      status: 503,
    });
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it("requires both allowed and VIEW_CHANNEL, and uses the searcher's identity for internal checks", async () => {
    const userId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    vi.stubEnv("INTERNAL_SERVICE_TOKEN", "search-test-internal-token");
    mocks.fetch.mockImplementation((url: URL) =>
      url.pathname.includes(`/channels/${OTHER}/`)
        ? Promise.resolve(
            new Response(
              JSON.stringify({
                allowed: true,
                serverId: SERVER,
                channelType: "TEXT",
                permissions: [],
              }),
            ),
          )
        : serversResponse(url),
    );
    expect(await accessibleSearchChannels(SERVER, userId)).toEqual([CHANNEL]);
    const internalCalls = mocks.fetch.mock.calls.filter(([url]) =>
      (url as URL).pathname.startsWith("/internal/"),
    );
    // Los dos canales de texto y el de voz (su chat también se busca).
    expect(internalCalls).toHaveLength(3);
    for (const [url, options] of internalCalls) {
      expect((url as URL).searchParams.get("userId")).toBe(userId);
      expect(options.headers["x-internal-token"]).toBe(
        "search-test-internal-token",
      );
    }
  });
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
  it("also searches the text chat of voice channels the user can view", async () => {
    permissions.set("voice", [
      "VIEW_CHANNEL",
      "CONNECT_VOICE",
      "SEND_MESSAGES",
    ]);
    add("text", "2026-10-16T10:00:00.000Z", "entrega en texto");
    add(
      "in-voice",
      "2026-10-16T11:00:00.000Z",
      "entrega en voz",
      AUTHOR,
      "voice",
    );
    const page = await searchMessages(input, AUTHOR);
    expect(page.items.map((item) => item.messageId)).toEqual([
      "in-voice",
      "text",
    ]);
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
