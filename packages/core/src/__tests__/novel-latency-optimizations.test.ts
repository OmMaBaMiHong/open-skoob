import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai/compat";
import {
  isBuiltinMechanicalNode,
  resolveThinkingEnabled,
  setModelThinkingEnabled,
  setThinkingNodeOverrides,
  withMechanicalThinkingPolicy,
  withRequestThinkingOverride,
} from "../llm/thinking-policy.js";
import { withLlmCallScope } from "../llm/call-log.js";
import { guardedStreamSimple } from "../agent/runtime/model-stream.js";
import { prepareChapterChangeContext } from "../agents/chapter-changes.js";
import { getChapterOutlineDirectorySpec } from "../creation-loop/skill-assembly.js";
import { setBookPersistence, type BookPersistence } from "../state/book-persistence.js";

const mockStreamSimple = vi.fn();
vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => ({
  ...await importOriginal<typeof import("@earendil-works/pi-ai/compat")>(),
  streamSimple: (...args: unknown[]) => mockStreamSimple(...args),
}));

const EMPTY_MSG: AssistantMessage = {
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  api: "anthropic-messages" as Api,
  provider: "anthropic",
  model: "claude-sonnet-5",
  usage: { input: 100, output: 20, cacheRead: 80, cacheWrite: 0, totalTokens: 200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop",
  timestamp: Date.now(),
};

beforeEach(() => {
  mockStreamSimple.mockReset();
  setModelThinkingEnabled(true);
  setThinkingNodeOverrides({});
});

afterEach(() => {
  setModelThinkingEnabled(true);
  setThinkingNodeOverrides({});
});

describe("novel creation latency optimizations", () => {
  it("disables thinking by default for builtin mechanical nodes while preserving creative nodes and explicit overrides", () => {
    expect(isBuiltinMechanicalNode("chapter.format-repair")).toBe(true);
    expect(isBuiltinMechanicalNode("chapter.agent-sync")).toBe(true);
    expect(isBuiltinMechanicalNode("context.summary")).toBe(true);
    expect(isBuiltinMechanicalNode("sim.digest.chapter")).toBe(true);
    expect(isBuiltinMechanicalNode("agent.chapter")).toBe(false);
    expect(isBuiltinMechanicalNode("creation.volume_cycle_plan")).toBe(false);

    // Creative nodes keep thinking ON when global thinking is ON
    expect(resolveThinkingEnabled({ node: "agent.chapter" })).toBe(true);
    expect(resolveThinkingEnabled({ node: "creation.volume_cycle_plan" })).toBe(true);
    // Mechanical nodes default OFF even when global thinking is ON
    expect(resolveThinkingEnabled({ node: "chapter.format-repair" })).toBe(false);
    expect(resolveThinkingEnabled({ node: "context.summary" })).toBe(false);
    expect(resolveThinkingEnabled({ node: "sim.digest.outline" })).toBe(false);

    // Even inside a thinking=true user session, withMechanicalThinkingPolicy keeps mechanical helpers off
    const insideCreativeSession = withRequestThinkingOverride(true, () =>
      withMechanicalThinkingPolicy("chapter.format-repair", () => resolveThinkingEnabled({ node: "chapter.format-repair" })),
    );
    expect(insideCreativeSession).toBe(false);

    // Admin explicit nodeOverride still wins and can re-enable thinking for a mechanical node
    setThinkingNodeOverrides({ "chapter.format-repair": true });
    expect(resolveThinkingEnabled({ node: "chapter.format-repair" })).toBe(true);
    const overridden = withRequestThinkingOverride(true, () =>
      withMechanicalThinkingPolicy("chapter.format-repair", () => resolveThinkingEnabled({ node: "chapter.format-repair" })),
    );
    expect(overridden).toBe(true);
  });

  it("injects Anthropic system and penultimate-message cache_control breakpoints in guardedStreamSimple", async () => {
    const claudeModel: Model<Api> = {
      id: "claude-sonnet-5",
      name: "claude-sonnet-5",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 8192,
    };
    mockStreamSimple.mockReturnValue({
      async *[Symbol.asyncIterator]() { yield { type: "done", reason: "stop", message: EMPTY_MSG }; },
      result: async () => EMPTY_MSG,
    });
    withLlmCallScope({ node: "agent.chapter" }, () => {
      guardedStreamSimple(claudeModel, { systemPrompt: "static writing skill", messages: [] }, { apiKey: "k" });
    });
    const opts = mockStreamSimple.mock.calls[0]![2] as { onPayload: (p: Record<string, unknown>, m: Model<Api>) => Promise<Record<string, unknown>> };
    const wire = await opts.onPayload({
      model: "claude-sonnet-5",
      max_tokens: 4096,
      system: "static writing skill",
      messages: [
        { role: "user", content: "chapter plan" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_skill_resource", input: { path: "book/worldview" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "worldview text" }] },
      ],
    }, claudeModel);

    expect(wire.system).toEqual([{ type: "text", text: "static writing skill", cache_control: { type: "ephemeral" } }]);
    const msgs = wire.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs[1]!.content[0]).toMatchObject({ type: "tool_use", cache_control: { type: "ephemeral" } });
  });

  it("inlines compact character anchors in prepareChapterChangeContext leanPrompt for 1-turn drafting", async () => {
    const fakePersistence: Partial<BookPersistence> = {
      readFile: async () => null,
    };
    setBookPersistence(fakePersistence as BookPersistence);
    const ctx = await prepareChapterChangeContext({
      bookId: "test-book-anchors",
      chapterNumber: 3,
      goal: "主角林舟在码头对峙反派",
      profiles: [
        {
          uid: "ag-linzhou",
          name: "林舟",
          type: "protagonist",
          persona: "冷静多疑的法医，遇事先查证再动手",
          abilities: "尸检推理、痕迹还原",
          conflict: "被怀疑私藏证物",
          relationships: "与沈青互信但各有隐瞒",
          currentRealm: "二阶·洞察（第2章起）",
          memory: "第2章在码头识破假账本并记下黑船编号",
        },
      ],
    });
    const lean = JSON.parse(ctx.leanPrompt);
    expect(lean.profileReferences).toHaveLength(1);
    expect(lean.profileReferences[0]).toMatchObject({
      name: "林舟",
      ref: "profile:ag-linzhou",
      type: "protagonist",
      persona: "冷静多疑的法医，遇事先查证再动手",
      abilities: "尸检推理、痕迹还原",
      currentRealm: "二阶·洞察（第2章起）",
      memoryBrief: "第2章在码头识破假账本并记下黑船编号",
    });
  });

  it("loads chapter outline directory spec cleanly via single-pass cached parser", async () => {
    const spec = await getChapterOutlineDirectorySpec();
    expect(spec).toContain("## 复盘要素");
    expect(spec.length).toBeGreaterThan(100);
  });
});
