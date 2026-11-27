import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createStorageConformance } from "@earendil-works/pi-durable/testing";
import { PostgresDurableStorage } from "../agent/runtime/durable-storage.js";
import { GeneralAgentStore } from "../db/general-agent-store.js";

const pool = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });
afterAll(() => pool.end());
const context = BACKGROUND_CONTEXT;
const cases = createStorageConformance({
  assertions: {
    ok: value => { expect(value).toBeTruthy(); },
    strictEqual: (actual, expected) => { expect(actual).toBe(expected); },
    deepEqual: (actual, expected) => { expect(actual).toEqual(expected); },
    partialDeepEqual: (actual, expected) => { expect(actual).toMatchObject(expected as object); },
    greaterThan: (actual, expected) => { expect(actual).toBeGreaterThan(expected); },
    rejects: async (operation, message) => { await expect(operation).rejects.toThrow(message); },
  },
  withStorage: async use => {
    const storage = await PostgresDurableStorage.open(pool, `conformance:${randomUUID()}`);
    try { await use(storage); } finally { await storage.close(context); }
  },
});
for (const test of cases) it(test.name, test.run);

it("reopens committed records and never reuses an ID minted before restart", async () => {
  const key = randomUUID();
  const first = await PostgresDurableStorage.open(pool, key);
  const id = await first.mintId();
  const reserved = await first.mintId();
  await first.commit([{ type: "conversation", value: { id: id as never } }], context);
  await first.close(context);
  const second = await PostgresDurableStorage.open(pool, key);
  expect(await second.conversation(id as never, context)).toEqual({ id });
  expect(await second.mintId()).toBeGreaterThan(reserved);
  await second.close(context);
});

it("fences a stale owner without publishing or overwriting another owner's commit", async () => {
  const key = randomUUID();
  const first = await PostgresDurableStorage.open(pool, key);
  const stale = await PostgresDurableStorage.open(pool, key);
  await first.commit([], context);
  await expect(stale.commit([], context)).rejects.toThrow("changed");
  await first.close(context); await stale.close(context);
  const reopened = await PostgresDurableStorage.open(pool, key);
  expect(await reopened.commit([], context)).toBe(2);
  await reopened.close(context);
});

it("uses the existing worker lease to reject native writes after execution ownership changes", async () => {
  const store = new GeneralAgentStore(pool), owner = randomUUID();
  const { sessionId } = await store.createSession(owner, randomUUID());
  const { runId } = await store.submitMessage(owner, { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "核对资料" }],
    model: { service: "fixture", model: "fixture" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const lease = (await store.claimRun(runId, "old-owner", 60000))!;
  const old = await store.openDurableRuntime(lease);
  await old.commit([], context);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  await store.recoverExpiredRuns();
  const current = await store.openDurableRuntime((await store.claimRun(runId, "current-owner", 60000))!);
  await expect(old.mintId()).rejects.toMatchObject({ code: "LEASE_LOST" });
  expect(await current.commit([], context)).toBe(2);
  await old.close(context); await current.close(context);
});
