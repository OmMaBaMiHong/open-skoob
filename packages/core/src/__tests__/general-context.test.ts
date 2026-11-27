import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createGeneralContextTransform, type GeneralContextCompaction, type GeneralContextSummaryRequest } from "../agent/interaction/general-context.js";
import { GeneralAgentError } from "../db/general-agent-events.js";

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });
const assistant = (content: string, id?: string): AgentMessage => ({
  role: "assistant", content: id ? [{ type: "toolCall", id, name: "read", arguments: {} }] : [{ type: "text", text: content }],
  model: "selected", provider: "fixture", api: "openai-completions", timestamp: 2,
  stopReason: id ? "toolUse" : "stop", usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
});
const result = (id: string, text: string): AgentMessage => ({
  role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }],
  isError: false, timestamp: 3, details: { rawReceipt: text, artifacts: [{ id: "saved-report", revision: 1 }] },
});
const budget = { systemPrompt: "Use verified sources.", contextWindowTokens: 2000, reservedOutputTokens: 200 };
const history = () => [user("固定要求：只读，不发布。"), assistant("", "old"), result("old", "old evidence ".repeat(1400)), user("现在核对来源 S1")];
const summarize = () => vi.fn(async (_request: GeneralContextSummaryRequest) => "Earlier evidence: S1, report saved-report revision 1. No publication authorized.");

describe("General context compaction", () => {
  it("preserves loaded instructions after unbinding and validates immutable history", async () => {
    const rules = { ...result("method", "只改命中句。"), toolName: "load_skill", details: { assetId: "41", version: 2, packageHash: "a".repeat(64), selected: true } } as AgentMessage;
    const raw = [user("修改"), assistant("", "method"), rules, assistant("旧材料 ".repeat(5000)), user("继续")];
    const context = createGeneralContextTransform({ summarize: summarize(), commit: vi.fn() });
    await context.project(raw, budget);
    const saved = context.getState();
    const restored = createGeneralContextTransform({ initial: saved, summarize: summarize(), commit: vi.fn() });
    expect(JSON.stringify(await restored.project(raw, budget))).toContain("只改命中句");
    const tampered = structuredClone(raw); tampered[0] = user("修改原始记录");
    await expect(restored.project(tampered, budget)).rejects.toThrow(/changed|match/i);
  });
  it.each(["load_skill", "load_skill_body"])("retains already-read %s rules across compaction without loading any new package", async toolName => {
    const rules = { ...result("method", "用户规则：只改命中句，保留其余原文。"), toolName,
      details: { assetId: "41", version: 2, packageHash: "a".repeat(64) } } as AgentMessage;
    const messages = [user("修改"), assistant("", "method"), rules, assistant("旧材料 ".repeat(5000)), user("继续")];
    const original = structuredClone(messages);
    const context = createGeneralContextTransform({ summarize: summarize(), commit: vi.fn() });
    const projected = await context.project(messages, budget);
    expect(JSON.stringify(projected)).toContain("只改命中句");
    expect(messages).toEqual(original);
  });
  it("drops optional raw reasoning from completed text replies without changing the checkpoint", async () => {
    const reply = { ...assistant("可交付正文"), content: [
      { type: "thinking", thinking: "可选思考".repeat(5000) }, { type: "text", text: "可交付正文" },
    ] } as AgentMessage;
    const messages = [user("写作"), reply, user("继续")];
    const before = structuredClone(messages);
    const compress = summarize();
    const projected = await createGeneralContextTransform({ summarize: compress, commit: vi.fn() }).project(messages, budget);
    expect(JSON.stringify(projected)).not.toContain("可选思考");
    expect(JSON.stringify(projected)).toContain("可交付正文");
    expect(messages).toEqual(before);
    expect(compress).not.toHaveBeenCalled();
  });

  it("continues after summary failure while retaining the latest request and active tool protocol", async () => {
    const call = { ...assistant("", "active"), content: [
      { type: "thinking", thinking: "工具协议思考", thinkingSignature: "signature" },
      { type: "toolCall", id: "active", name: "read", arguments: {} },
    ] } as AgentMessage;
    const messages = [...history(), call, result("active", "当前回执")];
    const commit = vi.fn();
    const projected = await createGeneralContextTransform({ summarize: async () => { throw new Error("provider down"); }, commit }).project(messages, budget);
    expect(projected).toEqual(messages.slice(-3));
    expect(commit).not.toHaveBeenCalled();
  });
  it("leaves short history and original receipts untouched", async () => {
    const messages = [user("核对来源")];
    const compress = summarize(); const commit = vi.fn();
    const context = createGeneralContextTransform({ summarize: compress, commit });
    expect(await context.project(messages, budget)).toBe(messages);
    expect(compress).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it("commits summary and original boundary before returning projection, preserving raw history and the active request", async () => {
    const messages = history(); const original = structuredClone(messages);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const commit = vi.fn(async (_record: GeneralContextCompaction) => gate); const compress = summarize();
    const context = createGeneralContextTransform({ summarize: compress, commit });
    let finished = false;
    const pending = context.project(messages, budget).then(value => { finished = true; return value; });
    await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
    expect(finished).toBe(false); expect(context.getState()).toBeUndefined();
    const saved = commit.mock.calls[0]![0] as unknown as GeneralContextCompaction;
    expect(saved).toMatchObject({ version: 2, firstKept: 3, originalMessageCount: 4 });
    expect(saved.prefixSha256).toMatch(/^[a-f0-9]{64}$/);
    release(); const projected = await pending;
    expect(projected.at(-1)).toBe(messages.at(-1));
    expect(JSON.stringify(projected)).toContain("saved-report");
    expect(JSON.stringify(projected)).not.toContain("固定要求：只读，不发布。");
    expect(projected.some(message => message.role === "toolResult")).toBe(false);
    expect(messages).toEqual(original); expect(context.getState()).toEqual(saved);
  });

  it("restores a committed summary without recompressing or discarding raw messages", async () => {
    const messages = history(); const first = createGeneralContextTransform({ summarize: summarize(), commit: async () => undefined });
    const expected = await first.project(messages, budget);
    const compress = summarize(); const commit = vi.fn();
    const restored = createGeneralContextTransform({ initial: first.getState(), summarize: compress, commit });
    expect(await restored.project(structuredClone(messages), budget)).toEqual(expected);
    expect(compress).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    expect(messages).toHaveLength(4);
  });

  it("keeps newest tool call/result paired while compressing older groups in the same user turn", async () => {
    const messages = [...history().slice(0, 3), assistant("", "latest"), result("latest", "new evidence")];
    const context = createGeneralContextTransform({ summarize: summarize(), commit: async () => undefined });
    const projected = await context.project(messages, budget);
    expect(projected.slice(-2)).toEqual(messages.slice(-2));
    expect(context.getState()?.firstKept).toBe(3);
    expect(projected[1]).toBe(messages[0]);
    expect(JSON.stringify(projected)).toContain("固定要求：只读，不发布。");
  });

  it("does not cut across a tool pair when user input was inserted between call and result", async () => {
    const messages = [...history().slice(0, 3), assistant("", "latest"), user("补充：别修改文件"), result("latest", "safe")];
    const context = createGeneralContextTransform({ summarize: summarize(), commit: async () => undefined });
    const projected = await context.project(messages, budget);
    expect(context.getState()?.firstKept).toBe(3);
    expect(projected.slice(-3)).toEqual(messages.slice(-3));
  });

  it("preserves last valid state when a later commit fails", async () => {
    const messages = history(); const first = createGeneralContextTransform({ summarize: summarize(), commit: async () => undefined });
    await first.project(messages, budget); const saved = first.getState()!;
    const later = [...messages, assistant("more ".repeat(4000)), user("继续")];
    const context = createGeneralContextTransform({ initial: saved, summarize: summarize(), commit: async () => { throw new Error("PG unavailable"); } });
    await expect(context.project(later, budget)).rejects.toThrow("PG unavailable");
    expect(context.getState()).toEqual(saved);
  });

  it("does not commit a summary returned after cancellation", async () => {
    const controller = new AbortController(); const commit = vi.fn();
    const context = createGeneralContextTransform({ summarize: async () => { controller.abort(new Error("stopped")); return "summary"; }, commit });
    await expect(context.project(history(), budget, controller.signal)).rejects.toThrow("stopped");
    expect(commit).not.toHaveBeenCalled(); expect(context.getState()).toBeUndefined();
  });

  it("does not start summarizing after cancellation", async () => {
    const controller = new AbortController(); controller.abort(new Error("already stopped"));
    const compress = summarize(); const commit = vi.fn();
    const context = createGeneralContextTransform({ summarize: compress, commit });
    await expect(context.project(history(), budget, controller.signal)).rejects.toThrow("already stopped");
    expect(compress).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it("uses the last valid summary and only newly compacted history on the next compression", async () => {
    const messages = history(); const compress = summarize();
    const context = createGeneralContextTransform({ summarize: compress, commit: async () => undefined });
    await context.project(messages, budget); const saved = context.getState()!;
    compress.mockClear();
    const later = [...messages, assistant("more evidence ".repeat(1600)), user("继续核对")];
    await context.project(later, budget);
    expect(compress.mock.calls[0]![0]).toMatchObject({ previousSummary: saved.summary });
    expect(compress.mock.calls.map(call => JSON.stringify(call[0].messages)).join("\n")).toContain("more evidence");
    expect(context.getState()?.firstKept).toBe(5);
  });

  it("does not summarize away an outstanding tool request", async () => {
    const messages = [user("do research"), assistant("", "outstanding"), assistant("old ".repeat(5000)), user("continue")];
    const compress = summarize(); const context = createGeneralContextTransform({ summarize: compress, commit: async () => undefined });
    await expect(context.project(messages, budget)).rejects.toThrow(/protected/i);
    expect(compress).not.toHaveBeenCalled();
  });

  it.each(["", "x".repeat(20000)])("continues with current request when optional summary is empty or does not fit", async summary => {
    const compress = vi.fn(async () => summary); const commit = vi.fn();
    const context = createGeneralContextTransform({ summarize: compress, commit });
    const messages = history();
    expect(await context.project(messages, budget)).toEqual([messages.at(-1)]);
    expect(context.getState()).toBeUndefined();
    expect(compress).toHaveBeenCalledOnce(); expect(commit).not.toHaveBeenCalled();
  });

  it("stops before summarizing when required user context and fixed input cannot fit", async () => {
    const compress = summarize(); const commit = vi.fn();
    const context = createGeneralContextTransform({ summarize: compress, commit });
    await expect(context.project([...history(), user("binding ".repeat(4000))], budget)).rejects.toThrow(/protected|fixed/i);
    expect(compress).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it("reserves tool schemas as fixed input", async () => {
    const compress = summarize(); const context = createGeneralContextTransform({ summarize: compress, commit: async () => undefined });
    await expect(context.project(history(), { ...budget, tools: [{ name: "read", description: "schema ".repeat(4000), parameters: { type: "object", properties: {} } }] })).rejects.toThrow(/protected|fixed/i);
    expect(compress).not.toHaveBeenCalled();
  });

  it("refuses to reuse summary when original prefix or skill policy projection has changed", async () => {
    const messages = history(); const first = createGeneralContextTransform({ summarize: summarize(), commit: async () => undefined });
    await first.project(messages, budget);
    const changed = [...messages]; changed[2] = result("old", "SKILL_DISABLED");
    const context = createGeneralContextTransform({ initial: first.getState(), summarize: summarize(), commit: async () => undefined });
    await expect(context.project(changed, budget)).rejects.toThrow(/changed|match/i);
  });

  it.each([0, 2, 4, 5, 1.5])("rejects invalid restored boundary %s even if its checksum matches", async firstKept => {
    const messages = history();
    const initial: GeneralContextCompaction = {
      version: 1, summary: "saved", firstKept, originalMessageCount: messages.length,
      prefixSha256: createHash("sha256").update(JSON.stringify(messages.slice(0, firstKept))).digest("hex"),
    };
    const compress = summarize(); const context = createGeneralContextTransform({ initial, summarize: compress, commit: async () => undefined });
    await expect(context.project(messages, budget)).rejects.toThrow(/changed|match|boundary/i);
    expect(compress).not.toHaveBeenCalled();
  });

  it("rejects a checkpoint that lost messages after the saved summary was created", async () => {
    const messages = history(); const first = createGeneralContextTransform({ summarize: summarize(), commit: async () => undefined });
    await first.project(messages, budget);
    const initial = { ...first.getState()!, originalMessageCount: messages.length + 1 };
    const restored = createGeneralContextTransform({ initial, summarize: summarize(), commit: async () => undefined });
    await expect(restored.project(messages, budget)).rejects.toThrow(/changed|match/i);
  });

  it("retains the last valid summary when cancellation aborts the commit", async () => {
    const messages = history(); const first = createGeneralContextTransform({ summarize: summarize(), commit: async () => undefined });
    await first.project(messages, budget); const initial = first.getState()!;
    const controller = new AbortController();
    const context = createGeneralContextTransform({ initial, summarize: summarize(), commit: async (_record, signal) => {
      controller.abort(new Error("cancel during commit")); signal?.throwIfAborted();
    } });
    await expect(context.project([...messages, assistant("evidence ".repeat(4000)), user("continue")], budget, controller.signal)).rejects.toThrow("cancel during commit");
    expect(context.getState()).toEqual(initial);
  });

  it("keeps a successfully committed summary recoverable but returns no projection when cancellation races its acknowledgment", async () => {
    const controller = new AbortController(); const messages = history();
    let saved: GeneralContextCompaction | undefined;
    const context = createGeneralContextTransform({ summarize: summarize(), commit: async record => {
      saved = record; controller.abort(new Error("cancel after durable commit"));
    } });
    await expect(context.project(messages, budget, controller.signal)).rejects.toThrow("cancel after durable commit");
    expect(context.getState()).toEqual(saved);
    const compress = summarize();
    const restored = createGeneralContextTransform({ initial: saved, summarize: compress, commit: async () => undefined });
    expect((await restored.project(messages, budget)).at(-1)).toBe(messages.at(-1));
    expect(compress).not.toHaveBeenCalled();
  });

  it("preserves the prior state if the selected-model summary request itself exceeds its window", async () => {
    const messages = history(); const first = createGeneralContextTransform({ summarize: summarize(), commit: async () => undefined });
    await first.project(messages, budget); const initial = first.getState()!;
    const commit = vi.fn(); const compress = vi.fn(async () => { throw new Error("selected-model context window exceeded"); });
    const context = createGeneralContextTransform({ initial, summarize: compress, commit });
    const projected = await context.project([...messages, assistant("evidence ".repeat(4000)), user("continue")], budget);
    expect(JSON.stringify(projected)).toContain(initial.summary);
    expect(projected.at(-1)).toEqual(user("continue"));
    expect(compress).toHaveBeenCalledOnce(); expect(commit).not.toHaveBeenCalled(); expect(context.getState()).toEqual(initial);
  });

  it("keeps the prefix checksum stable across JSONB key ordering without dropping own __proto__ data", async () => {
    const messages = history();
    (messages[2] as { details: unknown }).details = JSON.parse('{"__proto__":{"mustKeep":"original"},"z":1,"a":2}');
    const first = createGeneralContextTransform({ summarize: summarize(), commit: async () => undefined });
    await first.project(messages, budget);
    const reordered = JSON.parse(JSON.stringify(messages), (_key, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse()) : value) as AgentMessage[];
    const restored = createGeneralContextTransform({ initial: first.getState(), summarize: summarize(), commit: async () => undefined });
    expect((await restored.project(reordered, budget)).at(-1)).toEqual(messages.at(-1));
    (reordered[2] as { details: unknown }).details = JSON.parse('{"__proto__":{"mustKeep":"changed"},"z":1,"a":2}');
    await expect(restored.project(reordered, budget)).rejects.toThrow(/changed|match/i);
  });

  it("summarizes a long history of user turns and keeps the latest request in the model context", async () => {
    const messages = Array.from({ length: 24 }, (_, index) => user(`旧请求 ${index}: ${"历史素材和讨论。".repeat(197)}`));
    messages.push(user("继续"));
    const original = structuredClone(messages);
    const requests: GeneralContextSummaryRequest[] = [];
    const context = createGeneralContextTransform({
      summarize: async request => { requests.push(request); return "仍生效约束：只读，不发布。历史资料已整理。"; },
      commit: async () => undefined,
    });

    const projected = await context.project(messages, { ...budget, contextWindowTokens: 16_000, reservedOutputTokens: 1_024 });

    expect(requests.length).toBeGreaterThan(1);
    expect(requests.some(request => request.messages.some(message => JSON.stringify(message).includes("旧请求 0:")))).toBe(true);
    expect(projected.at(-1)).toEqual(messages.at(-1));
    expect(JSON.stringify(projected)).not.toContain("旧请求 0:");
    expect(JSON.stringify(projected)).toContain("历史资料已整理");
    expect(messages).toEqual(original);
    expect(context.getState()?.firstKept).toBe(messages.length - 1);
  });
});
