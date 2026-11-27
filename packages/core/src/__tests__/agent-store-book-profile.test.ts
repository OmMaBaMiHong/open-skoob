import { beforeEach, expect, it, vi } from "vitest";

const { poolQuery, clientQuery, release, connect } = vi.hoisted(() => {
  const clientQuery = vi.fn(), release = vi.fn();
  return { poolQuery: vi.fn(), clientQuery, release, connect: vi.fn(async () => ({ query: clientQuery, release })) };
});
vi.mock("../db/pool.js", () => ({ queryStrict: poolQuery, requirePool: () => ({ connect }) }));
import { readBookAgentProfiles, upsertAndBindBookProfile } from "../db/agent-store.js";

const row = { uid: "a_one", name: "甲", origin: "book:book", kind: "character", persona: "既有事实", profile_extra: {}, created_at: "2026-10-22", updated_at: "2026-10-22" };
beforeEach(() => {
  vi.clearAllMocks();
  poolQuery.mockImplementation(async () => { throw new Error("transaction escaped to pool"); });
  clientQuery.mockImplementation(async (sql: string) => ({ rows: sql.includes("SELECT a.uid") ? [row] : sql.includes("RETURNING id") ? [{ id: 1 }] : [] }));
});

it("upserts, reads back and binds on one checked-out client before committing", async () => {
  expect(await upsertAndBindBookProfile({ bookId: "book", uid: "a_one", name: "甲", origin: "book:book" })).toMatchObject({ uid: "a_one", persona: "既有事实" });
  expect(poolQuery).not.toHaveBeenCalled();
  const statements = clientQuery.mock.calls.map(([sql]) => String(sql));
  expect(statements[0]).toBe("BEGIN");
  expect(statements.some(sql => sql.includes("INSERT INTO agent_book"))).toBe(true);
  expect(statements.at(-1)).toBe("COMMIT");
  expect(release).toHaveBeenCalledOnce();
});

it("rolls back both profile and binding when pause is observed before commit", async () => {
  let checks = 0;
  await expect(upsertAndBindBookProfile({ bookId: "book", uid: "a_one", name: "甲", origin: "book:book", assertActive: async () => { if (++checks === 4) throw new Error("paused"); } })).rejects.toThrow("paused");
  expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(false);
  expect(clientQuery.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
  expect(release).toHaveBeenCalledOnce();
});

it("performs no query for empty targets, and keeps UID/name book lookups separate", async () => {
  expect(await readBookAgentProfiles("book", { uids: [], names: [] })).toEqual([]);
  expect(poolQuery).not.toHaveBeenCalled();
  poolQuery.mockResolvedValue([row]);
  expect(await readBookAgentProfiles("book", { uids: ["a_one"], names: ["甲"], boundOnly: true })).toHaveLength(1);
  expect(poolQuery).toHaveBeenCalledTimes(2);
  for (const [sql, params] of poolQuery.mock.calls) {
    expect(sql).not.toMatch(/\bOR\b/);
    expect(sql).toContain("a.origin=$1");
    expect(sql).toContain("b.book_id=$3");
    expect(params[0]).toBe("book:book");
  }
});
