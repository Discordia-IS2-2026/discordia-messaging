import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { config } from "../config/index.js";
import { isChannelDeleted } from "./channels.js";
import {
  readSearchMessage,
  searchBuckets,
  searchCandidates,
  searchKey,
} from "./search-index.js";
import type { SearchCandidate, SearchMessage } from "./search-index.js";

export class SearchError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface SearchInput {
  serverId: string;
  q?: string;
  authorId?: string;
  limit: number;
  cursor?: string;
}

interface Cursor extends SearchCandidate {
  filter: string;
}
const signature = (value: string) =>
  createHmac("sha256", config.jwtSecret).update(value).digest();
const encodeCursor = (cursor: Cursor): string => {
  const value = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return `${value}.${signature(value).toString("base64url")}`;
};
const decodeCursor = (value: string, filter: string): Cursor => {
  try {
    const [body, mac, extra] = value.split(".");
    if (!body || !mac || extra || value.length > 1024) throw new Error();
    const expected = signature(body);
    const actual = Buffer.from(mac, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new Error();
    const cursor = JSON.parse(
      Buffer.from(body, "base64url").toString(),
    ) as Cursor;
    if (
      cursor.filter !== filter ||
      !Number.isInteger(cursor.bucket) ||
      typeof cursor.createdAt !== "string" ||
      !Number.isFinite(Date.parse(cursor.createdAt)) ||
      typeof cursor.messageId !== "string"
    )
      throw new Error();
    return cursor;
  } catch {
    throw new SearchError(
      400,
      "invalid_cursor",
      "cursor is invalid for this search",
    );
  }
};

export async function accessibleSearchChannels(
  serverId: string,
  userId: string,
): Promise<string[]> {
  try {
    if (!config.serversServiceUrl)
      throw new Error("SERVERS_SERVICE_URL is not configured");
    const headers = {
      "x-user-id": userId,
      ...(process.env.INTERNAL_SERVICE_TOKEN
        ? { "x-internal-token": process.env.INTERNAL_SERVICE_TOKEN }
        : {}),
    };
    const response = await fetch(
      new URL(`/servers/${serverId}/channels`, config.serversServiceUrl),
      {
        headers,
        signal: AbortSignal.timeout(5000),
      },
    );
    if (response.status === 403 || response.status === 404) {
      throw new SearchError(
        response.status,
        "forbidden",
        "server is not accessible",
      );
    }
    if (!response.ok) throw new Error(`servers returned ${response.status}`);
    const channels: unknown = await response.json();
    if (
      !Array.isArray(channels) ||
      channels.some(
        (channel: unknown) =>
          !channel ||
          typeof channel !== "object" ||
          !("id" in channel) ||
          typeof channel.id !== "string" ||
          !("serverId" in channel) ||
          channel.serverId !== serverId ||
          !("type" in channel) ||
          (channel.type !== "TEXT" && channel.type !== "VOICE"),
      )
    ) {
      throw new Error("invalid channel list");
    }
    // Los canales de voz también tienen chat de texto: se buscan igual.
    const types = new Map(
      (channels as { id: string; type: string }[]).map((channel) => [
        channel.id,
        channel.type,
      ]),
    );
    const ids = [...types.keys()];
    const accessible: string[] = [];
    // The list authorizes server membership, not access to each channel. Always
    // consult effective VIEW_CHANNEL, even if dev skips ordinary history checks.
    // Bound concurrency so large servers do not flood the permissions service.
    for (let offset = 0; offset < ids.length; offset += 10) {
      const batch = ids.slice(offset, offset + 10);
      const allowed = await Promise.all(
        batch.map(async (channelId) => {
          if (await isChannelDeleted(channelId)) return false;
          const url = new URL(
            `/internal/channels/${encodeURIComponent(channelId)}/membership`,
            config.serversServiceUrl,
          );
          url.searchParams.set("userId", userId);
          const response = await fetch(url, {
            headers,
            signal: AbortSignal.timeout(5000),
          });
          // A channel can disappear or lose access after the list was read.
          if (response.status === 403 || response.status === 404) return false;
          if (!response.ok)
            throw new Error(`channel access returned ${response.status}`);
          const access: unknown = await response.json();
          if (
            !access ||
            typeof access !== "object" ||
            !("allowed" in access) ||
            typeof access.allowed !== "boolean" ||
            !("serverId" in access) ||
            access.serverId !== serverId ||
            !("channelType" in access) ||
            access.channelType !== types.get(channelId) ||
            !("permissions" in access) ||
            !Array.isArray(access.permissions) ||
            access.permissions.some(
              (permission: unknown) => typeof permission !== "string",
            )
          )
            throw new Error("invalid channel access response");
          return access.allowed && access.permissions.includes("VIEW_CHANNEL");
        }),
      );
      accessible.push(...batch.filter((_, index) => allowed[index]));
    }
    return accessible;
  } catch (error) {
    if (error instanceof SearchError) throw error;
    throw new SearchError(
      503,
      "search_unavailable",
      "cannot verify channel access right now",
    );
  }
}

const compare = (left: SearchCandidate, right: SearchCandidate): number =>
  right.createdAt > left.createdAt
    ? 1
    : right.createdAt < left.createdAt
      ? -1
      : right.messageId > left.messageId
        ? 1
        : right.messageId < left.messageId
          ? -1
          : 0;

export async function searchMessages(
  input: SearchInput,
  userId: string,
): Promise<{
  items: SearchMessage[];
  nextCursor: string | null;
}> {
  const filter = createHash("sha256")
    .update(
      JSON.stringify([
        userId,
        input.serverId,
        input.q?.toLowerCase() ?? "",
        input.authorId ?? "",
      ]),
    )
    .digest("hex");
  const cursor = input.cursor ? decodeCursor(input.cursor, filter) : undefined;
  const channels = await accessibleSearchChannels(input.serverId, userId);
  const perChannelBuckets = await Promise.all(channels.map(searchBuckets));
  const buckets = [...new Set(perChannelBuckets.flat())]
    .filter((bucket) => !cursor || bucket <= cursor.bucket)
    .sort((a, b) => b - a);
  const key = searchKey(input.q, input.authorId);
  const items: SearchMessage[] = [];
  let scanned = 0;
  let last: SearchCandidate | undefined;
  let hasMore = false;
  // Work per request is bounded even with obsolete postings or very broad terms.
  search: for (const bucket of buckets) {
    const partitions = channels.filter((_, index) =>
      perChannelBuckets[index]!.includes(bucket),
    );
    let before = cursor?.bucket === bucket ? cursor : undefined;
    for (;;) {
      const pages = await Promise.all(
        partitions.map((channelId) =>
          searchCandidates(channelId, bucket, key, 50, before),
        ),
      );
      const merged = pages.flat().sort(compare);
      const candidates = merged.slice(0, 50);
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index]!;
        last = candidate;
        scanned += 1;
        const message = await readSearchMessage(candidate);
        if (
          message &&
          (!input.authorId || message.authorId === input.authorId) &&
          (!input.q ||
            message.content.toLowerCase().includes(input.q.toLowerCase()))
        ) {
          items.push(message);
        }
        if (items.length === input.limit || scanned >= 500) {
          hasMore =
            index < candidates.length - 1 ||
            merged.length > candidates.length ||
            pages.some((page) => page.length === 50) ||
            buckets.indexOf(bucket) < buckets.length - 1;
          break search;
        }
      }
      if (candidates.length < 50) break;
      before = last ? { ...last, filter } : undefined;
    }
  }
  // Recheck effective VIEW_CHANNEL, membership and deleted channels as well.
  const current = new Set(
    await accessibleSearchChannels(input.serverId, userId),
  );
  return {
    items: items.filter((item) => current.has(item.channelId)),
    nextCursor: hasMore && last ? encodeCursor({ ...last, filter }) : null,
  };
}
