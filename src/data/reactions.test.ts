import { types } from "cassandra-driver";
import { beforeEach, describe, expect, it, vi } from "vitest";
const CHANNEL = "11111111-2222-3333-4444-555555555555";
const MESSAGE_ID = "22222222-3333-4444-5555-666666666666";
const OTHER_MESSAGE_ID = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
const USER_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const uuid = (value: string): types.Uuid => types.Uuid.fromString(value);

const state = vi.hoisted(() => ({
  idempotencyApplied: true as boolean,
  byIdChannel: undefined as string | undefined,
  deletedChannel: undefined as string | undefined,
  addApplied: false as boolean,
  removeApplied: false as boolean,
  reactionRows: [] as Array<Record<string, unknown>>,
  executed: [] as string[],
}));

vi.mock("../infra/cassandra.js", () => {
  const row = (raw: Record<string, unknown> | null) => ({
    first: (): { get: (c: string) => unknown } | null =>
      raw === null ? null : { get: (c: string) => raw[c] },
  });

  return {
    getCassandraClient: () => ({
      execute: vi.fn(async (cql: string) => {
        state.executed.push(cql);
        if (cql.includes("messages_by_id")) {
          return row(
            state.byIdChannel === undefined
              ? null
              : { channel_id: uuid(state.byIdChannel) },
          );
        }
        if (
          cql.includes("reactions_by_message") &&
          cql.includes("IF NOT EXISTS")
        ) {
          return { wasApplied: (): boolean => state.addApplied };
        }
        if (cql.includes("reactions_by_message") && cql.includes("IF EXISTS")) {
          return { wasApplied: (): boolean => state.removeApplied };
        }
        if (cql.includes("reactions_by_message")) {
          return {
            rows: state.reactionRows.map((r) => ({
              get: (c: string) => (c === "emoji" ? r.emoji : r.user_id),
            })),
          };
        }
        return { wasApplied: (): boolean => true, first: (): null => null };
      }),
    }),
  };
});

import { addReaction, getReactions, removeReaction } from "./reactions.js";

describe("addReaction", () => {
  beforeEach(() => {
    state.byIdChannel = CHANNEL;
    state.addApplied = false;
    state.executed = [];
  });

  it("inserta con LWT y reporta added=true cuando la reacción es nueva", async () => {
    state.addApplied = true;

    const result = await addReaction({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER_ID,
      emoji: "👍",
    });

    expect(result).toEqual({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER_ID,
      emoji: "👍",
      added: true,
    });
    expect(state.executed.some((cql) => cql.includes("messages_by_id"))).toBe(
      true,
    );
    expect(state.executed.some((cql) => cql.includes("IF NOT EXISTS"))).toBe(
      true,
    );
  });

  it("reporta added=false (no-op idempotente) si la reacción ya existía", async () => {
    state.addApplied = false;

    const result = await addReaction({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER_ID,
      emoji: "👍",
    });

    expect(result?.added).toBe(false);
  });

  it("devuelve null si el mensaje no existe (resolución de canal falla)", async () => {
    state.byIdChannel = undefined;

    const result = await addReaction({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER_ID,
      emoji: "👍",
    });

    expect(result).toBeNull();
  });

  it("devuelve null si el canal del path no coincide con el del mensaje", async () => {
    state.byIdChannel = OTHER_MESSAGE_ID.replace("7", "9");

    const result = await addReaction({
      channelId: "99999999-0000-1111-2222-333333333333",
      messageId: MESSAGE_ID,
      userId: USER_ID,
      emoji: "👍",
    });

    expect(result).toBeNull();
  });
});

describe("removeReaction", () => {
  beforeEach(() => {
    state.byIdChannel = CHANNEL;
    state.removeApplied = false;
    state.executed = [];
  });

  it("borra con LWT y reporta removed=true cuando la reacción existía", async () => {
    state.removeApplied = true;

    const result = await removeReaction({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER_ID,
      emoji: "👍",
    });

    expect(result).toEqual({ channelId: CHANNEL, removed: true });
    expect(state.executed.some((cql) => cql.includes("IF EXISTS"))).toBe(true);
  });

  it("reporta removed=false (no-op idempotente) si la reacción no existía", async () => {
    state.removeApplied = false;

    const result = await removeReaction({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER_ID,
      emoji: "👍",
    });

    expect(result?.removed).toBe(false);
  });

  it("devuelve null si el mensaje no existe", async () => {
    state.byIdChannel = undefined;

    const result = await removeReaction({
      channelId: CHANNEL,
      messageId: MESSAGE_ID,
      userId: USER_ID,
      emoji: "👍",
    });

    expect(result).toBeNull();
  });
});

describe("getReactions", () => {
  beforeEach(() => {
    state.byIdChannel = CHANNEL;
    state.reactionRows = [];
  });

  it("agrupa por emoji con la lista de usuarios y el count", async () => {
    state.reactionRows = [
      { emoji: "👍", user_id: USER_ID },
      { emoji: "👍", user_id: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff" },
      { emoji: "🎉", user_id: USER_ID },
    ];

    const result = await getReactions(MESSAGE_ID);

    expect(result).toEqual({
      channelId: CHANNEL,
      reactions: [
        {
          emoji: "👍",
          count: 2,
          userIds: [USER_ID, "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"],
        },
        { emoji: "🎉", count: 1, userIds: [USER_ID] },
      ],
    });
  });

  it("devuelve null si el mensaje no existe", async () => {
    state.byIdChannel = undefined;

    const result = await getReactions(MESSAGE_ID);
    expect(result).toBeNull();
  });

  it("devuelve canal y reacciones vacías para un mensaje sin reacciones", async () => {
    const result = await getReactions(MESSAGE_ID);
    expect(result).toEqual({ channelId: CHANNEL, reactions: [] });
  });
});
