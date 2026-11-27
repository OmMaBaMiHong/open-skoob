import { afterEach, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { AgentOptions } from "@earendil-works/pi-agent-core";
import { TianwangDeconstructionAgent } from "../tianwang/deconstructor.js";
import { setCostRecorder, withCostContext } from "../llm/cost-context.js";

afterEach(() => { setCostRecorder(undefined); vi.unstubAllGlobals(); });

const model: Model<Api> = { id: "selected-model", name: "Selected", provider: "fixture", api: "openai-completions", baseUrl: "http://unused.invalid", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
function fixture(turns: number) {
  const requests: Array<{ context: unknown; options: unknown }> = [];
  const stream: NonNullable<AgentOptions["streamFn"]> = (_model, context, options) => {
    const n = requests.length;
    requests.push({ context: structuredClone(context), options });
    const message: AssistantMessage = { role: "assistant", model: model.id, provider: model.provider, api: model.api, timestamp: Date.now(),
      usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: n < turns ? [{ type: "toolCall", id: `repair-${n}`, name: "retry_analysis", arguments: { guidance: `保留证据，仅修复格式 ${n + 1}` } }] : [],
      stopReason: n < turns ? "toolUse" : "error", ...(n >= turns ? { errorMessage: "fixture exhausted" } : {}) };
    const result = createAssistantMessageEventStream();
    queueMicrotask(() => {
      result.push({ type: "start", partial: message });
      if (message.stopReason === "error") result.push({ type: "error", reason: "error", error: message });
      else result.push({ type: "done", reason: "toolUse", message });
      result.end(message);
    });
    return result;
  };
  return { requests, stream };
}
const agent = (signal?: AbortSignal) => new TianwangDeconstructionAgent({ model: model.id, client: { _piModel: model, _apiKey: "fixture", defaults: { maxTokens: 8192 } }, projectRoot: "/tmp", signal } as never);

it("lets Pi correct the failed unit beyond two attempts without rerunning completed work", async () => {
  const f = fixture(7), reportUsage = vi.fn(), execute = vi.fn(async (guidance?: string) => {
    if (execute.mock.calls.length < 7) throw new Error("formal result still missing a cycle goal");
    expect(guidance).toContain("格式 7");
    return { summary: "第八循环完整故事", parts: ["前文", "后文"] };
  });
  const result = await (agent() as any).recoverAnalysis({ stage: "cycle-8", error: new Error("reasoning without an answer"), attempted: { chapterStart: 91, chapterEnd: 110 }, execute, reportUsage, stream: f.stream });
  expect(result).toEqual({ summary: "第八循环完整故事", parts: ["前文", "后文"] });
  expect(execute).toHaveBeenCalledTimes(7);
  expect(reportUsage).toHaveBeenCalledTimes(7);
  expect(JSON.stringify(f.requests)).toContain("formal result still missing");
  expect(JSON.stringify(f.requests)).toContain("reasoning without an answer");
  expect(f.requests.every(r => !(r.options as object && Object.prototype.hasOwnProperty.call(r.options, "maxTokens")))).toBe(true);
});

it.each(["INSUFFICIENT_BALANCE", "HTTP 401 Unauthorized"])("preserves an explicit model account boundary: %s", async message => {
  const f = fixture(2), execute = vi.fn();
  await expect((agent() as any).recoverAnalysis({ stage: "cycle", error: new Error(message), attempted: {}, execute, stream: f.stream })).rejects.toThrow(message);
  expect(f.requests).toHaveLength(0);
  expect(execute).not.toHaveBeenCalled();
});

const paymentFailures = [
  new Error("HTTP 402 Payment Required"),
  new Error("payment required"),
  new Error("billing hard limit reached"),
  Object.assign(new Error("upstream request failed"), { status: 402 }),
  new Error("wrapped transport error", { cause: new Error("COST_LEDGER_UNAVAILABLE: ledger write failed") }),
  new Error("wrapped transport error", { cause: { code: "COST_LEDGER_UNAVAILABLE" } }),
];
it.each(paymentFailures)("does not start paid Pi recovery for an initial payment boundary: %s", async error => {
  const f = fixture(2), execute = vi.fn();
  await expect(agent().recoverAnalysis({ stage: "cycle", error, attempted: {}, execute, stream: f.stream })).rejects.toBe(error);
  expect(f.requests).toHaveLength(0);
  expect(execute).not.toHaveBeenCalled();
});
it.each(paymentFailures)("stops a tool correction at the original payment boundary: %s", async error => {
  const f = fixture(3), execute = vi.fn(async () => { throw error; });
  await expect(agent().recoverAnalysis({ stage: "cycle", error: new Error("invalid formal JSON"), attempted: {}, execute, stream: f.stream })).rejects.toBe(error);
  expect(f.requests).toHaveLength(1);
  expect(execute).toHaveBeenCalledOnce();
});

it("stops recovery immediately when the user pauses between failed unit calls", async () => {
  const f = fixture(3); let paused = false;
  const execute = vi.fn(async () => { paused = true; throw new Error("upstream interrupted"); });
  await expect((agent() as any).recoverAnalysis({ stage: "cycle", error: new Error("empty answer"), attempted: {}, execute, stream: f.stream, shouldStop: async () => paused })).rejects.toThrow(/暂停/);
  expect(execute).toHaveBeenCalledOnce();
  expect(f.requests).toHaveLength(1);
});

it("records each physical recovery HTTP attempt in the original cost run without a duplicate final receipt", async () => {
  const start = vi.fn(async () => undefined), finish = vi.fn(async () => undefined), gateway = vi.fn(async () => undefined);
  setCostRecorder({ start, finish, gateway });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("busy", { status: 503 })).mockResolvedValue(new Response("ok", { headers: { "x-client-request-id": "recovery-physical-2" } })));
  const f = fixture(1);
  const stream: NonNullable<AgentOptions["streamFn"]> = async (m, c, options) => {
    await options!.fetch!("http://unused.invalid/first");
    await options!.fetch!("http://unused.invalid/second");
    return f.stream(m, c, options);
  };
  expect(await withCostContext({ runId: "original-cost-run", stage: "outlining" }, () => (agent() as any).recoverAnalysis({ stage: "cycle", error: new Error("empty answer"), attempted: {}, execute: async () => "saved", stream }))).toBe("saved");
  expect(start).toHaveBeenCalledTimes(2);
  expect(finish).toHaveBeenCalledTimes(2);
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ runId: "original-cost-run", stage: "outlining", model: model.id }));
  expect(finish).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ status: "succeeded", usage: expect.objectContaining({ totalTokens: 5 }) }));
  expect(gateway).toHaveBeenCalledWith(expect.any(String), "client:recovery-physical-2");
});
