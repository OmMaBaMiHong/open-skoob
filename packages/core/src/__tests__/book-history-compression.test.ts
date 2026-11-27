import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import {
  composeBookSessionContext,
  createBookHistoryCompressionTransform,
  createTurnContextAnchors,
  type SummaryStreamFn,
} from "../agent/book-history-compression.js";

const model = {
  id: "test-model",
  provider: "test",
  api: "openai-completions",
  contextWindow: 4_000,
  maxTokens: 200,
} as unknown as Parameters<typeof createBookHistoryCompressionTransform>["0"]["model"];

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text: string): AgentMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  timestamp: 2,
} as unknown as AgentMessage);

function longHistory(turns: number, filler = "细节".repeat(300)): AgentMessage[] {
  const messages: AgentMessage[] = [];
  for (let i = 0; i < turns; i++) {
    messages.push(user(`第${i + 1}轮请求：${filler}`));
    messages.push(assistant(`第${i + 1}轮回答：${filler}`));
  }
  messages.push(user("最新请求：继续写第五章。"));
  return messages;
}

function summaryStream(result: () => Promise<unknown>) {
  return vi.fn(((..._args: Parameters<SummaryStreamFn>) => ({ result })) as unknown as SummaryStreamFn);
}

const okSummary = () => Promise.resolve({
  stopReason: "stop",
  content: [{ type: "text", text: "摘要：用户已确认主角断臂设定；前四章已完成。" }],
});

describe("createBookHistoryCompressionTransform（书聊历史压缩）", () => {
  it("does not invent an output limit for a history summary", async () => {
    const thinkingModel = { ...model, id: "kimi-k3", contextWindow: 128_000, maxTokens: 32_768 };
    const stream = summaryStream(okSummary);
    const transform = createBookHistoryCompressionTransform({ model: thinkingModel, systemPrompt: "sys", reservedOutputTokens: 9000, stream });
    await transform(longHistory(4, "历史材料".repeat(12_000)));
    expect(stream).toHaveBeenCalled();
    expect(stream.mock.calls.every(call => !("maxTokens" in (call[2] ?? {})))).toBe(true);
  });
  it("保留用户取消", async () => {
    const controller = new AbortController();
    const stream = summaryStream(async () => { controller.abort(new Error("已停止")); return { stopReason: "aborted", content: [] }; });
    const transform = createBookHistoryCompressionTransform({ model, systemPrompt: "sys", reservedOutputTokens: 200, stream });
    await expect(transform(longHistory(12), controller.signal)).rejects.toThrow("已停止");
  });
  it("短历史直通，不调摘要模型", async () => {
    const stream = summaryStream(okSummary);
    const transform = createBookHistoryCompressionTransform({ model, systemPrompt: "sys", reservedOutputTokens: 200, stream });
    const messages = longHistory(3, "细节".repeat(30)); // 短历史按实际预算直通
    expect(await transform(messages)).toBe(messages);
    expect(stream).not.toHaveBeenCalled();
  });

  it("超预算时经注入的 stream 摘要旧历史（同一把 key/记账），保留最新请求并回调落库", async () => {
    const stream = summaryStream(okSummary);
    const onCompacted = vi.fn(async () => undefined);
    const transform = createBookHistoryCompressionTransform({ model, systemPrompt: "sys", reservedOutputTokens: 200, stream, onCompacted });
    const messages = longHistory(12);
    const projected = await transform(messages);
    expect(stream).toHaveBeenCalled();
    expect(projected.length).toBeLessThan(messages.length);
    const summaryMessage = projected.find((m) =>
      m.role === "user" && typeof m.content === "string" && m.content.includes("Historical evidence summary"));
    expect(String(summaryMessage!.content)).toContain("摘要：用户已确认主角断臂设定");
    expect(projected.at(-1)).toBe(messages.at(-1));
    expect(onCompacted).toHaveBeenCalledOnce();
    const record = (onCompacted.mock.calls[0] as unknown as [{ lastSummarizedMessage: AgentMessage }])[0];
    expect(messages.indexOf(record.lastSummarizedMessage)).toBeGreaterThanOrEqual(0);
  });

  it("中文按窗口守卫同口径估算（1 字 ≈ 1 token）：旧的 ÷3 口径会漏压", async () => {
    // 10 轮 × 2 × ~130 字 ≈ 2.6k token（守卫口径）> 3.8k 窗口的 3/4；旧口径估 ~900，判定不用压
    const stream = summaryStream(okSummary);
    const transform = createBookHistoryCompressionTransform({ model, systemPrompt: "sys", reservedOutputTokens: 200, stream });
    await transform(longHistory(14, "细节".repeat(65)));
    expect(stream).toHaveBeenCalled();
  });

  it("压缩后注入的固定开销计入预算", async () => {
    const stream = summaryStream(okSummary);
    const transform = createBookHistoryCompressionTransform({ model, systemPrompt: "sys", reservedOutputTokens: 200, stream });
    const messages = longHistory(4, "细节".repeat(150)); // ~2.4k token，本身装得下
    expect(await transform(messages)).toBe(messages);
    expect(stream).not.toHaveBeenCalled();
    await transform(messages, undefined, 1_200);
    expect(stream).toHaveBeenCalled();
  });

  it("摘要失败省略可选旧历史，保留当前请求；同一段历史不在每个工具步重复付费", async () => {
    const stream = summaryStream(() => Promise.resolve({ stopReason: "error", errorMessage: "No API key", content: [] }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const transform = createBookHistoryCompressionTransform({ model, systemPrompt: "sys", reservedOutputTokens: 200, stream });
    const messages = longHistory(12);
    expect(await transform(messages)).toEqual([messages.at(-1)]);
    const calls = stream.mock.calls.length;
    const nextStep = [...messages, assistant("工具步"), user("继续")];
    expect(await transform(nextStep)).toEqual([nextStep.at(-1)]);
    expect(stream.mock.calls.length).toBe(calls);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("composeBookSessionContext（资料包/能力块锚在本轮请求之前）", () => {
  it("资料包在前、能力块紧贴用户请求，模型最后读到用户请求", async () => {
    const turn = user("写第五章");
    const pack = user("PACK");
    const anchors = createTurnContextAnchors();
    anchors.setTurnContext("CAPABILITY");
    const compress = vi.fn(async (messages: AgentMessage[], _signal?: AbortSignal, fixed?: number) => {
      expect(fixed).toBeGreaterThan(0);
      return messages;
    });
    const composed = composeBookSessionContext(compress, [
      () => ({ injectedMessages: [pack], apply: (projected) => projected.flatMap((m) => m === turn ? [pack, m] : [m]) }),
      (messages) => anchors.plan(messages),
    ]);
    const result = await composed([user("旧"), turn]);
    expect(result.map((m) => m.content)).toEqual(["旧", "PACK", "CAPABILITY", "写第五章"]);
  });

  it("能力块按轮锚定：后续工具步位置不变；下一轮内容相同不重复注入", async () => {
    const anchors = createTurnContextAnchors();
    const turn1 = user("第一轮");
    anchors.setTurnContext("REFS");
    const step1 = anchors.plan([turn1]).apply([turn1]);
    const step2 = anchors.plan([turn1, assistant("a")]).apply([turn1, assistant("a")]);
    expect(step2[0]).toBe(step1[0]);
    const turn2 = user("第二轮");
    anchors.setTurnContext("REFS");
    const next = anchors.plan([turn1, assistant("a"), turn2]).apply([turn1, assistant("a"), turn2]);
    expect(next.filter((m) => m.content === "REFS")).toHaveLength(1);
    expect(next.at(-1)).toBe(turn2);
  });
});

it("restores the same durable compaction without another paid summary and commits before projection", async () => {
  let record: import("../agent/interaction/general-context.js").GeneralContextCompaction | undefined;
  const stream = summaryStream(okSummary);
  const commit = vi.fn(async saved => { record = saved; });
  const messages = longHistory(12);
  const first = createBookHistoryCompressionTransform({ model, systemPrompt: "sys", reservedOutputTokens: 200, stream, commit });
  const projected = await first(messages);
  expect(commit).toHaveBeenCalledOnce(); expect(record).toBeDefined();
  const paidCalls = stream.mock.calls.length;
  const restored = createBookHistoryCompressionTransform({ model, systemPrompt: "sys", reservedOutputTokens: 200, stream, initial: record, commit });
  expect(await restored(messages)).toEqual(projected);
  expect(stream.mock.calls.length).toBe(paidCalls);
});
