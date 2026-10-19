import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as SearchModule from "../data/search.js";

const mocks = vi.hoisted(() => ({ search: vi.fn(), revoked: vi.fn() }));
vi.mock("../data/search.js", async (original) => ({
  ...(await original<typeof SearchModule>()),
  searchMessages: mocks.search,
}));
vi.mock("../infra/revocation.js", () => ({ isTokenRevoked: mocks.revoked }));
import { config } from "../config/index.js";
import { SearchError } from "../data/search.js";
import { createApp } from "./server.js";

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SERVER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AUTHOR = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const token = (payload = {}) =>
  jwt.sign(
    { sub: USER, type: "access", ...payload },
    config.jwtSecret,
    "exp" in payload ? {} : { expiresIn: "1h" },
  );
const app = createApp();
const url = `/messages/search?serverId=${SERVER}`;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.search.mockResolvedValue({ items: [], nextCursor: null });
});

describe("GET /messages/search", () => {
  it("derives identity from JWT, trims text and keeps author separate", async () => {
    const result = await request(app)
      .get(`${url}&q=%20ENTREGA%20&authorId=${AUTHOR}`)
      .set("Authorization", `Bearer ${token()}`)
      .set("x-user-id", AUTHOR);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ items: [], nextCursor: null });
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(mocks.search).toHaveBeenCalledWith(
      {
        serverId: SERVER,
        q: "ENTREGA",
        authorId: AUTHOR,
        limit: 25,
        cursor: undefined,
      },
      USER,
    );
  });
  it("allows author-only searches and passes validated pagination", async () => {
    expect(
      (
        await request(app)
          .get(`${url}&authorId=${AUTHOR}&limit=10&cursor=opaque`)
          .set("Authorization", `Bearer ${token()}`)
      ).status,
    ).toBe(200);
    expect(mocks.search.mock.calls[0]![0]).toMatchObject({
      authorId: AUTHOR,
      limit: 10,
      cursor: "opaque",
    });
  });
  it.each([
    "",
    "&q=",
    "&q=%20",
    "&q=a&q=b",
    "&q[x]=a",
    "&q=a&limit=0",
    "&q=a&limit=101",
    "&q=a&limit=1.5",
    "&authorId=bad",
    "&q=a&cursor=",
    "&q=a&channelIds=private",
    `&q=${"a".repeat(201)}`,
  ])("rejects invalid query %s", async (query) => {
    expect(
      (
        await request(app)
          .get(url + query)
          .set("Authorization", `Bearer ${token()}`)
      ).status,
    ).toBe(400);
    expect(mocks.search).not.toHaveBeenCalled();
  });
  it("rejects missing/invalid server IDs", async () => {
    expect(
      (
        await request(app)
          .get("/messages/search?q=test")
          .set("Authorization", `Bearer ${token()}`)
      ).status,
    ).toBe(400);
  });
  it.each([
    undefined,
    "invalid",
    token({ type: "refresh" }),
    token({ exp: 1 }),
    token({ sub: "bad" }),
  ])("rejects missing, invalid, refresh and expired tokens", async (value) => {
    const req = request(app).get(`${url}&q=test`).set("x-user-id", USER);
    if (value) req.set("Authorization", `Bearer ${value}`);
    expect((await req).status).toBe(401);
    expect(mocks.search).not.toHaveBeenCalled();
  });
  it("rejects revoked tokens and surfaces failures instead of empty results", async () => {
    mocks.revoked.mockResolvedValueOnce(true);
    expect(
      (
        await request(app)
          .get(`${url}&q=test`)
          .set("Authorization", `Bearer ${token()}`)
      ).status,
    ).toBe(401);
    mocks.search.mockRejectedValueOnce(
      new SearchError(403, "forbidden", "not a member"),
    );
    expect(
      (
        await request(app)
          .get(`${url}&q=test`)
          .set("Authorization", `Bearer ${token()}`)
      ).status,
    ).toBe(403);
    mocks.search.mockRejectedValueOnce(new Error("Cassandra unavailable"));
    expect(
      (
        await request(app)
          .get(`${url}&q=test`)
          .set("Authorization", `Bearer ${token()}`)
      ).status,
    ).toBe(503);
  });
});
