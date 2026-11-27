import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCyclePlanHandler } from "../creation-loop/cycle-plan-adapter.js";
import { registerSimulationHooks, unregisterSimulationHooks } from "../creation-loop/simulation-hooks-registry.js";
import { __resetBookPersistence } from "../state/book-persistence.js";
import type { SyncResult, AgentSync } from "../agents/agent-sync.js";
import { registerAgentSync, unregisterAgentSync } from "../creation-loop/agent-sync-registry.js";

beforeEach(__resetBookPersistence);
afterEach(() => { unregisterSimulationHooks("cycle-test"); unregisterAgentSync(); });
const partial: SyncResult = { added: 1, evolved: 0, derived: 0, skipped: 0, total: 2, status: "partial",
  items: [{ name: "待补", status: "pending", error: "图投影未核实" }], usage: { tokens: 3, costUsd: 0 }, callIds: ["sync-call"] };
function fixture(signal = new AbortController().signal) {
  const write = vi.fn(async () => ({ id: "result", kind: "creation-loop-chapter-plan" }));
  const execute = createCyclePlanHandler({ generateCyclePlan: async () => ({ output: { active_chapter: { chapter_num: 1, title: "开篇" } } as never, usage: { tokens: 7, costUsd: 0 } }) }).chapter_plan;
  const execution = { context: { workflowId: "wf", stepId: "chapter_plan-1", attempt: 1, signal, artifacts: { write } },
    input: { bookId: "cycle-test", chapterNumber: 1, strategy: "simulate" },
    confirmedOutputs: { worldview: {}, title_synopsis: {}, outline: {} } };
  return { write, run: () => execute(execution as never) };
}
it("returns partial profile results to the existing step session and retains synchronization usage", async () => {
  const f = fixture();
  registerSimulationHooks("cycle-test", { postStepSimulation: async input => { input.onAgentSyncResult?.(partial); return ""; } });
  const result = await f.run();
  expect(result.output.agentSync).toMatchObject({ ok: false, items: partial.items });
  expect(result.output.pendingEffects).toBe(true);
  expect(result.usage).toEqual({ tokens: 10, costUsd: 0 });
  expect(f.write).toHaveBeenCalledOnce();
});
it("does not publish a new step artifact when paused during synchronization", async () => {
  const controller = new AbortController();
  const f = fixture(controller.signal);
  registerSimulationHooks("cycle-test", { postStepSimulation: async () => { controller.abort(new Error("paused")); return ""; } });
  await expect(f.run()).rejects.toThrow("paused");
  expect(f.write).not.toHaveBeenCalled();
});

it("saves same-response profiles before fast relation projection without a simulation hook", async () => {
  const order: string[] = [];
  registerAgentSync({ syncAfterStep: async () => { order.push("profiles"); return { ...partial, status: "complete", items: [], usage: { tokens: 0, costUsd: 0 } }; } } as unknown as AgentSync);
  const relations = [{ from: "新增", to: "既有", type: "结盟" }];
  const enhanceGraph = vi.fn(async () => { order.push("relations"); });
  const generateCyclePlan = vi.fn(async () => ({ output: { active_chapter: { chapter_num: 1, title: "开篇" }, roles: [{ name: "新增", tier: "minor", content: "档案" }], relations } as never, usage: { tokens: 7, costUsd: 0 } }));
  const result = await createCyclePlanHandler({ generateCyclePlan }, { enhanceGraph }).chapter_plan({
    context: { workflowId: "wf", stepId: "chapter_plan-1", attempt: 1, signal: new AbortController().signal, artifacts: { write: vi.fn(async () => ({ id: "result" })) } },
    input: { bookId: "cycle-test", chapterNumber: 1, strategy: "fast", tianyanGraphId: "book-graph" }, confirmedOutputs: { worldview: {}, title_synopsis: {}, outline: {} },
  } as never);
  expect(generateCyclePlan).toHaveBeenCalledOnce();
  expect(order).toEqual(["profiles", "relations"]);
  expect(enhanceGraph).toHaveBeenCalledWith(expect.objectContaining({ graphId: "book-graph", output: expect.objectContaining({ relations }) }));
  expect(result.output.relations).toEqual(relations);
});

it("retains usage and partial results from both supplied profiles and an explicitly selected simulation", async () => {
  registerAgentSync({ syncAfterStep: async () => ({ ...partial, usage: { tokens: 2, costUsd: 0 } }) } as unknown as AgentSync);
  registerSimulationHooks("cycle-test", { postStepSimulation: async input => { input.onAgentSyncResult?.({ ...partial, status: "complete", items: [] }); return ""; } });
  const run = createCyclePlanHandler({ generateCyclePlan: async () => ({ output: { roles: [{ name: "新增", tier: "minor", content: "档案" }] } as never, usage: { tokens: 7, costUsd: 0 } }) }).chapter_plan;
  const result = await run({
    context: { workflowId: "wf", stepId: "chapter_plan-1", attempt: 1, signal: new AbortController().signal, artifacts: { write: vi.fn(async () => ({ id: "result" })) } },
    input: { bookId: "cycle-test", chapterNumber: 1, strategy: "simulate" }, confirmedOutputs: { worldview: {}, title_synopsis: {}, outline: {} },
  } as never);
  expect(result.usage.tokens).toBe(12);
  expect(result.output.agentSync).toMatchObject({ ok: false, items: partial.items });
});
