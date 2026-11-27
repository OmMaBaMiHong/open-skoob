import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { aggregateLlmCallLogs, insertLlmCallLog, listLlmCallLogs } from "../db/llm-call-log-store.js";
import { closePool, queryStrict } from "../db/pool.js";
import { hasTestDatabase } from "./helpers/pg-test-store.js";

describe.runIf(hasTestDatabase)("LLM observation on real PG", () => {
  afterAll(closePool);
  it("persists attempts, unknown usage and legacy nullable trace fields across additive migration", async () => {
    const workflowId = `trace-test-${randomUUID()}`;
    const base = { workflowId, bookId: "fixture-book", stepId: "chapter_write-1", stage: "chapter.writer", node: "writer", service: "fixture", model: "fixture", startedAt: new Date(), durationMs: 3 };
    try {
      await insertLlmCallLog({ ...base, callId: randomUUID(), attempt: 1, status: "succeeded", usage: { promptTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 0, completionTokens: 50, totalTokens: 450 } });
      await insertLlmCallLog({ ...base, callId: randomUUID(), attempt: 2, status: "failed", error: "network" });
      const rows = await listLlmCallLogs({ workflowId, bookId: base.bookId, stepId: base.stepId, stage: base.stage, service: base.service, model: base.model, startedAfter: new Date(0) });
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.attempt === 2)).toMatchObject({ promptTokens: null, completionTokens: null, costStatus: "unpriced" });
      const [aggregate] = await aggregateLlmCallLogs("workflow_id", { workflowId });
      expect(aggregate).toMatchObject({ callCount: 2, knownUsageCount: 1, missingUsageCount: 1, usageCoverage: 0.5, totalInputTokens: 400, cacheHitRate: 0.75, totalCompletionTokens: 50, knownCost: null, unpricedCallCount: 2 });
      expect(await aggregateLlmCallLogs("attempt", { workflowId, attempt: 2 })).toMatchObject([{ groupValue: "2", failCount: 1, missingUsageCount: 1 }]);
      // The pre-migration writer omits all newly added fields; historical rows remain readable.
      await queryStrict("INSERT INTO llm_call_log (started_at, duration_ms, workflow_id, service, model, status) VALUES (now(), 1, $1, 'legacy', 'legacy', 'succeeded')", [workflowId]);
      const [legacy] = await listLlmCallLogs({ workflowId, service: "legacy" });
      expect(legacy).toMatchObject({ callId: null, attempt: null, stage: null, promptTokens: null, completionTokens: null, costStatus: "unpriced" });
      const [location] = await queryStrict<{ schema: string; database: string }>("SELECT current_schema() AS schema, current_database() AS database", []);
      expect(location.schema).toBe("skoob_test");
      expect(location.database).toMatch(/(^|_)test(_|$)/);
    } finally {
      await queryStrict("DELETE FROM llm_call_log WHERE workflow_id = $1", [workflowId]);
    }
  });
});
