import { beforeEach, expect, it, vi } from "vitest";

const { files } = vi.hoisted(() => ({ files: new Map<string, string>() }));
vi.mock("../state/book-persistence.js", () => ({ getBookPersistence: () => ({
  readFile: async (book: string, path: string) => files.get(`${book}:${path}`) ?? null,
  putFile: async (book: string, path: string, value: string) => { files.set(`${book}:${path}`, value); },
}) }));
import { createFoundationHandlers, type CreationFoundationPort } from "../creation-loop/foundation-adapter.js";
import { registerAgentSync, unregisterAgentSync } from "../creation-loop/agent-sync-registry.js";
import type { AgentSync } from "../agents/agent-sync.js";
import { runSummaryOutline } from "../creation-loop/summary-outline.js";

beforeEach(() => { files.clear(); unregisterAgentSync(); });

it("does not show a previous build's outline while a new build is generating", async () => {
  files.set("book:.runtime/outline-build.json", JSON.stringify({ buildKey: "old", text: "上一版大纲" }));
  await expect(runSummaryOutline({
    request: { input: { bookId: "book", language: "zh", targetChapters: 30 }, signal: new AbortController().signal },
    model: "model", worldview: { storyFrame: "世界", bookRules: "规则" }, titleSynopsis: { title: "书", synopsis: "简介" },
    generate: async () => {
      expect(JSON.parse(files.get("book:.runtime/outline-build.json")!).text).toBe("");
      throw new Error("generation interrupted");
    }, characters: vi.fn(),
  })).rejects.toThrow("generation interrupted");
});

it("keeps additional valid title candidates rather than cutting them to the prompt target", async () => {
  const candidates = Array.from({ length: 5 }, (_, n) => ({ title: `书名${n}`, reason: "理由", corePromise: "承诺" }));
  const handlers = createFoundationHandlers({ generateTitleSynopsis: async () => ({ output: { title: "书名0", synopsis: "简介", candidates }, usage: { tokens: 0, costUsd: 0 } }) } as unknown as CreationFoundationPort);
  const result = await handlers.title_synopsis({
    context: { workflowId: "workflow", stepId: "title_synopsis", attempt: 1, signal: new AbortController().signal, artifacts: { write: async () => ({}) } },
    input: { bookId: "book", platform: "qidian", language: "zh", inspiration: "故事", genreId: "mystery", targetChapters: 30, chapterWordCount: 2000 },
    confirmedOutputs: { worldview: { storyFrame: "世界", bookRules: "规则" } },
  } as never);
  expect(result.output.candidates).toEqual(candidates);
});

it("retains the outline and exposes pending synchronization while AgentSync is unavailable", async () => {
  const write = vi.fn(async () => ({ id: "outline-result", kind: "creation-loop-outline" }));
  const generateOutline = vi.fn(async () => ({ output: { volumeMap: "完整大纲", pendingHooks: "伏笔", roles: [{ name: "角色", content: "档案" }] }, usage: { tokens: 23, costUsd: 0 } }));
  const handlers = createFoundationHandlers({ generateOutline } as unknown as CreationFoundationPort);
  const execution = {
    context: { workflowId: "workflow", stepId: "outline", attempt: 1, signal: new AbortController().signal, artifacts: { write }, recordUsage: vi.fn() },
    input: { bookId: "book", platform: "qidian", language: "zh", inspiration: "故事", genreId: "mystery", strategy: "fast", targetChapters: 30, chapterWordCount: 2000 },
    confirmedOutputs: { worldview: { storyFrame: "世界", bookRules: "规则" }, title_synopsis: { title: "书名", synopsis: "简介" } },
  };
  expect((await handlers.outline(execution as never)).output).toMatchObject({ pendingEffects: true, agentSync: { ok: false, error: expect.stringContaining("AgentSync") } });
  expect(write).toHaveBeenCalledTimes(2);
  const syncAfterStep = vi.fn(async () => undefined);
  registerAgentSync({ syncAfterStep } as unknown as AgentSync);
  await handlers.outline(execution as never);
  expect(generateOutline).toHaveBeenCalledTimes(1);
  expect(syncAfterStep).toHaveBeenCalledTimes(1);
});

it("saves the ready outline before synchronization and reuses generation after synchronization fails", async () => {
  const write = vi.fn(async () => ({ id: "outline-result", kind: "creation-loop-outline" }));
  const generateOutline = vi.fn(async () => ({ output: {
    volumeMap: "完整大纲", pendingHooks: "伏笔", buildKey: "summary-original", roles: [{ name: "角色", content: "档案" }],
  }, usage: { tokens: 23, costUsd: 0.02 } }));
  const syncAfterStep = vi.fn(async (): Promise<void> => {
    expect(write).toHaveBeenCalledTimes(1);
    throw new Error("temporary profile write failure");
  });
  registerAgentSync({ syncAfterStep } as unknown as AgentSync);
  const enhanceGraph = vi.fn(async () => undefined);
  const handlers = createFoundationHandlers({ generateOutline } as unknown as CreationFoundationPort, { enhanceGraph });
  const execution = {
    context: { workflowId: "workflow", stepId: "outline", attempt: 1, signal: new AbortController().signal, artifacts: { write }, recordUsage: vi.fn() },
    input: { bookId: "book", tianyanGraphId: "graph", platform: "qidian", language: "zh", inspiration: "故事", genreId: "mystery", strategy: "fast", targetChapters: 30, chapterWordCount: 2000 },
    confirmedOutputs: { worldview: { storyFrame: "世界", bookRules: "规则" }, title_synopsis: { title: "书名", synopsis: "简介" } },
  };
  expect((await handlers.outline(execution as never)).output).toMatchObject({ volumeMap: "完整大纲", agentSync: { ok: false, error: "temporary profile write failure" } });
  expect(write).toHaveBeenCalledTimes(2);
  expect(enhanceGraph).not.toHaveBeenCalled();
  syncAfterStep.mockImplementationOnce(async () => undefined);
  const resumed = await handlers.outline(execution as never);
  expect(generateOutline).toHaveBeenCalledTimes(1);
  expect(enhanceGraph).toHaveBeenCalledTimes(1);
  expect(resumed.output).toMatchObject({ volumeMap: "完整大纲" });
  expect(resumed.usage.tokens).toBe(23);
});
