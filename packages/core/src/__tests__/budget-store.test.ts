import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AgentBudgetStore, type AgentBudgetLimits } from "../db/budget-store.js";
import { closePool, requirePool } from "../db/pool.js";

const hasDatabase = Boolean(process.env.SKOOB_DATABASE_URL?.trim());
const describeDb = hasDatabase ? describe : describe.skip;
const limits: AgentBudgetLimits = { maxRequests: 4, maxTokens: 100, maxConcurrent: 2, maxRuntimeMs: 60_000 };
const uuid = () => randomUUID();

afterAll(closePool);

async function isolatedOwner(run: (ownerId: string, store: AgentBudgetStore) => Promise<void>): Promise<void> {
  const pool = requirePool();
  const ownerId = uuid();
  try {
    await run(ownerId, new AgentBudgetStore(pool));
  } finally {
    // Every test uses a fresh tenant id; clean only that tenant's rows.
    await pool.query("DELETE FROM agent_budget_reservations WHERE owner_id=$1", [ownerId]);
    await pool.query("DELETE FROM agent_root_budgets WHERE owner_id=$1", [ownerId]);
  }
}

describeDb("Postgres delegated-agent root budgets", () => {
  it("keeps the first root policy immutable and derives a tenant-scoped stable slug", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const first = await store.ensure(ownerId, "root-task-1", limits);
      const restored = await new AgentBudgetStore(requirePool()).ensure(ownerId, "root-task-1", limits);
      const otherOwnerId = uuid();
      try {
        const otherOwner = await store.ensure(otherOwnerId, "root-task-1", limits);
        expect(restored).toEqual(first);
        expect(otherOwner.id).not.toBe(first.id);
        await expect(store.ensure(ownerId, "root-task-1", { ...limits, maxTokens: 101 })).rejects.toThrow("BUDGET_POLICY_CONFLICT");
      } finally {
        await requirePool().query("DELETE FROM agent_root_budgets WHERE owner_id=$1", [otherOwnerId]);
      }
    });
  });

  it("atomically grants the final request slot across two store instances", async () => {
    await isolatedOwner(async (ownerId, storeA) => {
      const root = await storeA.ensure(ownerId, "one-slot", { ...limits, maxRequests: 1, maxConcurrent: 1, maxTokens: 10 });
      const storeB = new AgentBudgetStore(requirePool());
      const attempts = await Promise.allSettled([
        storeA.reserve(ownerId, root.id, uuid(), 5),
        storeB.reserve(ownerId, root.id, uuid(), 5),
      ]);
      expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(attempts.filter(result => result.status === "rejected")).toHaveLength(1);
      const failed = attempts.find(result => result.status === "rejected");
      expect(failed?.status === "rejected" && (failed.reason as Error).message)
        .toContain("BUDGET_REQUEST_LIMIT: 当前任务累计模型调用次数已达上限（1 次）");
      expect(await storeA.read(ownerId, root.id)).toMatchObject({ requestsUsed: 1, activeRequests: 1, tokensReserved: "5" });
    });
  });

  it("enforces the active-request ceiling until a reservation is finished", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const root = await store.ensure(ownerId, "concurrency", { ...limits, maxRequests: 3, maxTokens: 10, maxConcurrent: 1 });
      const firstCall = uuid();
      await store.reserve(ownerId, root.id, firstCall, 5);
      await expect(store.reserve(ownerId, root.id, uuid(), 1)).rejects.toThrow("BUDGET_CONCURRENCY_LIMIT");
      await store.finish(ownerId, root.id, firstCall, { status: "released" });
      await expect(store.reserve(ownerId, root.id, uuid(), 5)).resolves.toMatchObject({ receipt: { activeRequests: 1 } });
    });
  });

  it("keeps uncertain token allocation while freeing its concurrent slot", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const root = await store.ensure(ownerId, "uncertain", { ...limits, maxRequests: 3, maxTokens: 10, maxConcurrent: 1 });
      const callId = uuid();
      const reservation = await store.reserve(ownerId, root.id, callId, 7);
      expect(reservation.token).toMatch(/^[0-9a-f-]{36}$/i);
      const uncertain = await store.finish(ownerId, root.id, callId, { status: "uncertain" });
      expect(uncertain).toMatchObject({ requestsUsed: 1, activeRequests: 0, tokensReserved: "7", tokensSpent: "0" });
      await expect(store.finish(ownerId, root.id, callId, { status: "uncertain" })).resolves.toEqual(uncertain);
      await expect(store.reserve(ownerId, root.id, uuid(), 4)).rejects.toThrow(
        "BUDGET_TOKEN_LIMIT: 当前任务剩余可分配 token 预算不足以执行本次调用（上限 10）",
      );
      await store.reserve(ownerId, root.id, uuid(), 3);
    });
  });

  it("releases pre-dispatch capacity but never permits a logicalCallId replay after store recreation", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const root = await store.ensure(ownerId, "release", { ...limits, maxRequests: 1, maxTokens: 10, maxConcurrent: 1 });
      const callId = uuid();
      await store.reserve(ownerId, root.id, callId, 8);
      expect(await store.finish(ownerId, root.id, callId, { status: "released" })).toMatchObject({
        requestsUsed: 0, requestsRemaining: 1, activeRequests: 0, tokensReserved: "0",
      });
      await expect(store.finish(ownerId, root.id, callId, { status: "released" })).resolves.toMatchObject({ requestsUsed: 0 });
      const restored = new AgentBudgetStore(requirePool());
      await expect(restored.reserve(ownerId, root.id, callId, 8)).rejects.toThrow("BUDGET_CALL_DUPLICATE");
      await restored.reserve(ownerId, root.id, uuid(), 10);
    });
  });

  it("rejects zero-token settlement without returning capacity, then accepts uncertainty", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const root = await store.ensure(ownerId, "zero-usage", { ...limits, maxRequests: 2, maxTokens: 5, maxConcurrent: 1 });
      const callId = uuid();
      await store.reserve(ownerId, root.id, callId, 5);
      await expect(store.finish(ownerId, root.id, callId, { status: "settled", actualTokens: 0 }))
        .rejects.toThrow("BUDGET_INPUT_INVALID");
      expect(await store.read(ownerId, root.id)).toMatchObject({
        requestsUsed: 1, activeRequests: 1, tokensReserved: "5", tokensSpent: "0",
      });
      const uncertain = await store.finish(ownerId, root.id, callId, { status: "uncertain" });
      expect(uncertain).toMatchObject({ requestsUsed: 1, activeRequests: 0, tokensReserved: "5", tokensSpent: "0" });
      await expect(store.reserve(ownerId, root.id, uuid(), 1)).rejects.toThrow("BUDGET_TOKEN_LIMIT");
    });
  });

  it("settles idempotently, records actual overspend, and blocks further grants", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const root = await store.ensure(ownerId, "overspend", { ...limits, maxRequests: 3, maxTokens: 10, maxConcurrent: 2 });
      const callId = uuid();
      await store.reserve(ownerId, root.id, callId, 5);
      const settled = await store.finish(ownerId, root.id, callId, { status: "settled", actualTokens: 12 });
      expect(settled).toMatchObject({ requestsUsed: 1, tokensSpent: "12", tokensReserved: "0", tokensRemaining: "0", activeRequests: 0, pricingStatus: "unpriced" });
      await expect(store.finish(ownerId, root.id, callId, { status: "settled", actualTokens: 12 })).resolves.toEqual(settled);
      await expect(store.finish(ownerId, root.id, callId, { status: "settled", actualTokens: 11 })).rejects.toThrow("BUDGET_FINISH_CONFLICT");
      await expect(store.finish(ownerId, root.id, callId, { status: "uncertain" })).rejects.toThrow("BUDGET_FINISH_CONFLICT");
      await expect(store.reserve(ownerId, root.id, uuid(), 1)).rejects.toThrow("BUDGET_TOKEN_LIMIT");
    });
  });

  it("cancels only new reservations and preserves settlement receipts", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const root = await store.ensure(ownerId, "cancel", limits);
      const callId = uuid();
      await store.reserve(ownerId, root.id, callId, 5);
      expect(await store.cancel(ownerId, root.id)).toMatchObject({ status: "cancelled", activeRequests: 1, tokensReserved: "5" });
      await expect(store.reserve(ownerId, root.id, uuid(), 1)).rejects.toThrow("BUDGET_CANCELLED");
      const settled = await store.finish(ownerId, root.id, callId, { status: "settled", actualTokens: 4 });
      expect(settled).toMatchObject({ status: "cancelled", requestsUsed: 1, activeRequests: 0, tokensSpent: "4", tokensReserved: "0" });
      await expect(store.assertActive(uuid(), root.id)).rejects.toThrow("BUDGET_ROOT_NOT_FOUND");
      await expect(store.assertActive(ownerId, root.id)).rejects.toThrow("BUDGET_CANCELLED");
    });
  });

  it("rejects reservations and model grants after the root deadline", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const root = await store.ensure(ownerId, "deadline", { ...limits, maxRuntimeMs: 60_000 });
      await requirePool().query("UPDATE agent_root_budgets SET created_at=clock_timestamp()-interval '2 minutes' WHERE slug=$1 AND owner_id=$2", [root.id, ownerId]);
      await expect(store.assertActive(ownerId, root.id)).rejects.toThrow(
        "BUDGET_EXPIRED: 当前任务已超过 1 分钟运行时限，请继续任务以重新计时",
      );
      await expect(store.reserve(ownerId, root.id, uuid(), 1)).rejects.toThrow("BUDGET_EXPIRED");
      expect(await store.read(ownerId, root.id)).toMatchObject({ status: "expired", requestsUsed: 0 });
    });
  });

  it("rechecks the deadline after waiting to acquire the shared root lock", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const pool = requirePool();
      const root = await store.ensure(ownerId, "lock-deadline", { ...limits, maxRuntimeMs: 2_000 });
      await pool.query("UPDATE agent_root_budgets SET created_at=clock_timestamp()-interval '1500 milliseconds' WHERE slug=$1 AND owner_id=$2", [root.id, ownerId]);
      const blocker = await pool.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT id FROM agent_root_budgets WHERE slug=$1 AND owner_id=$2 FOR UPDATE", [root.id, ownerId]);
        const pending = store.reserve(ownerId, root.id, uuid(), 1).then(
          value => ({ value }), error => ({ error }),
        );
        await new Promise(resolve => globalThis.setTimeout(resolve, 750));
        await blocker.query("COMMIT");
        expect(await pending).toMatchObject({ error: expect.objectContaining({ message: expect.stringContaining("BUDGET_EXPIRED") }) });
      } finally {
        await blocker.query("ROLLBACK").catch(() => undefined);
        blocker.release();
      }
    });
  });

  it("rejects non-finite, fractional, zero, and inconsistent numeric bounds", async () => {
    await isolatedOwner(async (ownerId, store) => {
      const invalidPolicies: AgentBudgetLimits[] = [
        { ...limits, maxRequests: 0 }, { ...limits, maxRequests: 1.5 }, { ...limits, maxRequests: Number.POSITIVE_INFINITY },
        { ...limits, maxRequests: 2_147_483_648 }, { ...limits, maxTokens: Number.NaN }, { ...limits, maxTokens: 2.5 },
        { ...limits, maxConcurrent: 5 },
        { ...limits, maxRuntimeMs: Number.NEGATIVE_INFINITY }, { ...limits, maxRuntimeMs: 0 },
      ];
      for (const [index, policy] of invalidPolicies.entries()) {
        await expect(store.ensure(ownerId, `bad-policy-${index}`, policy)).rejects.toThrow("BUDGET_LIMIT_INVALID");
      }
      const root = await store.ensure(ownerId, "bad-reservations", limits);
      for (const tokens of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(store.reserve(ownerId, root.id, uuid(), tokens)).rejects.toThrow("BUDGET_INPUT_INVALID");
      }
      await expect(store.reserve(ownerId, root.id, "not-a-uuid", 1)).rejects.toThrow("BUDGET_INPUT_INVALID");
      const callId = uuid();
      await store.reserve(ownerId, root.id, callId, 1);
      for (const actualTokens of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(store.finish(ownerId, root.id, callId, { status: "settled", actualTokens })).rejects.toThrow("BUDGET_INPUT_INVALID");
      }
    });
  });
});
