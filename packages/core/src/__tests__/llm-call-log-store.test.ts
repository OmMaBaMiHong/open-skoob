import { beforeEach, describe, expect, it, vi } from "vitest";

const queryStrict = vi.fn();
vi.mock("../db/pool.js", () => ({ queryStrict: (...args: unknown[]) => queryStrict(...args) }));

const store = await import("../db/llm-call-log-store.js");

beforeEach(() => queryStrict.mockReset());

describe("llm_call_log 读取端口径", () => {
  it("aligns list and aggregate filters, preserving attempt and stage values", async () => {
    queryStrict.mockResolvedValue([]);
    const options = { workflowId: "wf", bookId: "book", stepId: "chapter_write-1", attempt: 2, stage: "chapter.writer", node: "writer", service: "s", model: "m", startedAfter: new Date(0) };
    await store.listLlmCallLogs(options);
    const list = queryStrict.mock.calls[0] as [string, unknown[]];
    await store.aggregateLlmCallLogs("attempt", options);
    const aggregate = queryStrict.mock.calls[1] as [string, unknown[]];
    for (const column of ["workflow_id", "book_id", "step_id", "attempt", "stage", "node", "service", "model"]) {
      expect(list[0]).toMatch(new RegExp(`${column} = \\$[0-9]+`));
      expect(aggregate[0]).toMatch(new RegExp(`${column} = \\$[0-9]+`));
    }
    expect(aggregate[1]).toEqual(list[1].slice(0, -2));
  });

  it("reports missing usage and unpriced calls without claiming complete consumption", async () => {
    queryStrict.mockResolvedValue([{ group_value: "wf", call_count: "2", success_count: "1", fail_count: "1", known_usage_count: "1", missing_usage_count: "1", known_success_usage_count: "1", known_failed_usage_count: "0", total_prompt: "100", total_cache_read: "300", total_cache_write: "0", total_completion: "50", total_reasoning: "5" }]);
    const [row] = await store.aggregateLlmCallLogs("workflow_id");
    expect(row).toMatchObject({ totalInputTokens: 400, cacheHitRate: 0.75, knownUsageCount: 1, missingUsageCount: 1, knownSuccessUsageCount: 1, knownFailedUsageCount: 0, usageCoverage: 0.5, totalReasoningTokens: 5, costStatus: "unpriced", knownCost: null, unpricedCallCount: 2 });
  });

  it("rejects non-whitelisted SQL grouping before querying", async () => {
    await expect(store.aggregateLlmCallLogs("node; DROP TABLE llm_call_log" as never)).rejects.toThrow("Invalid LLM call group");
    expect(queryStrict).not.toHaveBeenCalled();
  });
  it("命中率分母是全部输入（新鲜 + 缓存读 + 缓存写），不会超过 100%", () => {
    expect(store.cacheHitRatio(100, 900, 0)).toBeCloseTo(0.9);
    expect(store.cacheHitRatio(0, 0, 0)).toBe(0);
    expect(store.cacheHitRatio(50, 900, 50)).toBeCloseTo(0.9);
  });

  it("聚合：bigint 字符串转数字，默认只看最近 30 天", async () => {
    queryStrict.mockResolvedValue([{
      group_value: "deepseek", call_count: "3", success_count: "2", fail_count: "1",
      total_prompt: "100", total_cache_read: "900", total_cache_write: "0", total_completion: "40", avg_duration: "12.6",
    }]);
    const [row] = await store.aggregateLlmCallLogs("service");
    expect(row).toMatchObject({
      callCount: 3, successCount: 2, failCount: 1,
      totalPromptTokens: 100, totalInputTokens: 1000, totalCacheReadTokens: 900, avgDurationMs: 13,
    });
    expect(row!.cacheHitRate).toBeCloseTo(0.9);
    const [sql, params] = queryStrict.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("started_at >= $1");
    const after = params[0] as Date;
    expect(Date.now() - after.getTime()).toBeGreaterThan(29 * 86_400_000);
    expect(Date.now() - after.getTime()).toBeLessThan(31 * 86_400_000);
  });

  it("列表：id / token 列转数字，null 保持 null", async () => {
    queryStrict.mockResolvedValue([{
      id: "9007", started_at: new Date("2026-09-29T00:00:00Z"), duration_ms: 5, owner_user_id: null, book_id: null,
      workflow_id: null, step: null, step_id: null, node: null, site: null, service: "s", model: "m", status: "succeeded",
      error: null, prompt_tokens: 10, cache_read_tokens: null, cache_write_tokens: null, completion_tokens: "7",
      reasoning_tokens: null, gateway_request_id: null,
    }]);
    const [row] = await store.listLlmCallLogs({ startedAfter: new Date(0) });
    expect(row).toMatchObject({ id: 9007, promptTokens: 10, completionTokens: 7, cacheReadTokens: null });
  });

  it("保留期：默认 90 天、0 关闭、非法值回落默认", async () => {
    expect(store.llmCallLogRetentionDays({})).toBe(90);
    expect(store.llmCallLogRetentionDays({ SKOOB_LLM_CALL_LOG_RETENTION_DAYS: "0" })).toBe(0);
    expect(store.llmCallLogRetentionDays({ SKOOB_LLM_CALL_LOG_RETENTION_DAYS: "abc" })).toBe(90);
    expect(await store.pruneLlmCallLogs(0)).toBe(0);
    expect(queryStrict).not.toHaveBeenCalled();
    queryStrict.mockResolvedValue([{ deleted: "12" }]);
    expect(await store.pruneLlmCallLogs(90)).toBe(12);
    expect(queryStrict.mock.calls[0]?.[1]).toEqual([90]);
  });
});
