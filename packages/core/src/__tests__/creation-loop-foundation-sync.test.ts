import { afterEach, beforeEach, expect, it, vi } from "vitest";
const { files } = vi.hoisted(() => ({ files: new Map<string, string>() }));
vi.mock("../state/book-persistence.js", () => ({ getBookPersistence: () => ({
  readFile: async (_book: string, path: string) => files.get(path) ?? null,
  putFile: async (_book: string, path: string, content: string) => { files.set(path, content); },
}) }));
vi.mock("../realm/store.js", () => ({ readBookRealmLadders: async () => null, resolveWorldviewRealmLadders: () => null, writeBookRealmLadders: async () => undefined }));
import { createFoundationHandlers } from "../creation-loop/foundation-adapter.js";
import { registerAgentSync, unregisterAgentSync } from "../creation-loop/agent-sync-registry.js";
import type { AgentSync, SyncResult } from "../agents/agent-sync.js";
beforeEach(() => files.clear());
afterEach(unregisterAgentSync);
const partial: SyncResult = { added: 0, evolved: 1, derived: 0, skipped: 0, total: 2, status: "partial",
  items: [{ uid: "a_pending", name: "待补", status: "pending", error: "图投影未核实" }], usage: { tokens: 3, costUsd: 0 }, callIds: [] };
function fixture() {
  const syncAfterStep = vi.fn(async (): Promise<SyncResult> => partial);
  registerAgentSync({ syncAfterStep } as unknown as AgentSync);
  const write = vi.fn(async () => ({ id: "result" }));
  const generateWorldview = vi.fn(async () => ({ output: { storyFrame: "故事框架", bookRules: "世界规则", roles: [{ name: "待补" }] }, usage: { tokens: 7, costUsd: 0 } }));
  const handlers = createFoundationHandlers({
    generateWorldview,
    generateOutline: async () => ({ output: { volumeMap: "第一卷", pendingHooks: "未解悬念", roles: [{ name: "待补" }] }, usage: { tokens: 7, costUsd: 0 } }),
  } as never);
  const execution = { context: { workflowId: "wf", stepId: "test", attempt: 1, signal: new AbortController().signal, artifacts: { write } },
    input: { bookId: "foundation-test", platform: "qidian", language: "zh", inspiration: "故事", genreId: "weird-mystery", targetChapters: 10, chapterWordCount: 2400, strategy: "fast" },
    confirmedOutputs: { worldview: { storyFrame: "故事框架", bookRules: "世界规则" }, title_synopsis: { title: "书名", synopsis: "简介" } } };
  return { handlers, execution, write, syncAfterStep, generateWorldview };
}
it("returns worldview profile partial state and paid usage for the existing Agent to repair", async () => {
  const f = fixture();
  const result = await f.handlers.worldview(f.execution as never);
  expect(result.output).toMatchObject({ storyFrame: "故事框架", pendingEffects: true, agentSync: { ok: false, items: partial.items } });
  expect(result.usage).toEqual({ tokens: 10, costUsd: 0 });
  expect(f.write).toHaveBeenCalledOnce();
});
it("marks saved outline effects pending before sync and returns only the missing effects", async () => {
  const f = fixture();
  const result = await f.handlers.outline(f.execution as never);
  expect(result.output).toMatchObject({ volumeMap: "第一卷", pendingEffects: true, agentSync: { ok: false, items: partial.items } });
  expect(result.usage).toEqual({ tokens: 10, costUsd: 0 });
  expect(f.write).toHaveBeenCalledTimes(2);
  const writes = f.write.mock.calls as unknown as Array<[{ content: string }]>;
  expect(JSON.parse(writes[0]![0].content)).toMatchObject({ pendingEffects: true });
  expect(JSON.parse(writes[1]![0].content)).toMatchObject({ pendingEffects: true, agentSync: { ok: false } });
});
it("repairs worldview effects from the original paid generation without charging it again", async () => {
  const f = fixture();
  await f.handlers.worldview(f.execution as never);
  f.syncAfterStep.mockResolvedValue({ ...partial, status: "complete", items: [], usage: { tokens: 0, costUsd: 0 } });
  const result = await f.handlers.worldview({ ...f.execution, input: { ...f.execution.input, executionGuidance: "只补齐待处理图投影" } } as never);
  expect(f.generateWorldview).toHaveBeenCalledOnce();
  expect(result.output).not.toHaveProperty("pendingEffects");
  expect(result.output).not.toHaveProperty("agentSync");
  expect(result.usage).toEqual({ tokens: 0, costUsd: 0 });
});
