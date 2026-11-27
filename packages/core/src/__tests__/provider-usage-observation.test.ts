import { afterEach, expect, it, vi } from "vitest";
import { chatCompletion, createLLMClient } from "../llm/provider.js";
import { LLMConfigSchema } from "../models/project.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";
import { logLlmCall, setLlmCallSink, type LlmCallRecord } from "../llm/call-log.js";
const pi = vi.hoisted(() => ({ complete: vi.fn(), stream: vi.fn() }));
vi.mock("@earendil-works/pi-ai/compat", async original => ({ ...await original<typeof import("@earendil-works/pi-ai/compat")>(), completeSimple: pi.complete, streamSimple: pi.stream }));

vi.mock("../utils/proxy-fetch.js", () => ({ fetchWithProxy: vi.fn() }));
vi.mock("../llm/model-admission.js", () => ({ withModelAdmission: (_: string, signal: unknown, run: (signal: unknown) => unknown) => run(signal) }));
afterEach(() => { vi.mocked(fetchWithProxy).mockReset(); pi.complete.mockReset(); pi.stream.mockReset(); setLlmCallSink(undefined); });

function client(protocol: string, stream: boolean) {
  return createLLMClient(LLMConfigSchema.parse({ provider: protocol === "anthropic" ? "anthropic" : "openai", service: "custom", configSource: "studio", baseUrl: "https://usage.invalid/v1", apiKey: "fixture-only", model: "fixture", apiFormat: protocol === "responses" ? "responses" : "chat", stream }));
}
function response(protocol: string, stream: boolean, reported: boolean) {
  const usage = protocol === "chat" ? { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } : { input_tokens: 8, output_tokens: 2, total_tokens: 10 };
  if (!stream) return Response.json(protocol === "anthropic"
    ? { content: [{ type: "text", text: "正文" }], ...(reported ? { usage } : {}) }
    : protocol === "responses" ? { output: [{ content: [{ type: "output_text", text: "正文" }] }], ...(reported ? { usage } : {}) }
      : { choices: [{ message: { content: "正文" }, finish_reason: "stop" }], ...(reported ? { usage } : {}) });
  const events = protocol === "anthropic" ? [
    { type: "message_start", message: { ...(reported ? { usage: { input_tokens: 8 } } : {}) } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "正文" } },
    { type: "message_delta", ...(reported ? { usage: { output_tokens: 2 } } : {}) }, { type: "message_stop" },
  ] : protocol === "responses" ? [
    { type: "response.output_text.delta", delta: "正文" },
    { type: "response.completed", response: { ...(reported ? { usage } : {}) } },
  ] : [{ choices: [{ delta: { content: "正文" }, finish_reason: "stop" }] }, ...(reported ? [{ choices: [], usage }] : [])];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("") + (protocol === "chat" ? "data: [DONE]\n\n" : ""));
}

it.each(["chat", "responses", "anthropic"].flatMap(protocol => [false, true].map(stream => ({ protocol, stream }))))("preserves unknown observation with business usage fallback ($protocol stream=$stream)", async ({ protocol, stream }) => {
  const rows: LlmCallRecord[] = [];
  setLlmCallSink(row => { rows.push(row); });
  vi.mocked(fetchWithProxy).mockResolvedValueOnce(response(protocol, stream, false)).mockResolvedValueOnce(response(protocol, stream, true));
  const selected = client(protocol, stream);
  const missing = await chatCompletion(selected, "fixture", [{ role: "user", content: "写章" }], { retry: false });
  const known = await chatCompletion(selected, "fixture", [{ role: "user", content: "写章" }], { retry: false });
  expect(missing.content).toBe("正文");
  expect(missing.usage).toMatchObject({ promptTokens: 0, completionTokens: 0 });
  expect(rows).toHaveLength(2);
  expect(rows[0]?.usage).toBeUndefined();
  expect(rows[1]?.usage).toMatchObject({ promptTokens: 8, completionTokens: 2 });
  expect(known.usage).toMatchObject({ promptTokens: 8, completionTokens: 2 });
  expect(fetchWithProxy).toHaveBeenCalledTimes(2);
});

it("excludes credentials and raw prompt from a failed observation while preserving the thrown error", async () => {
  const rows: LlmCallRecord[] = [];
  setLlmCallSink(row => { rows.push(row); });
  const error = new Error("Authorization: Bearer canary-secret; raw prompt canary-manuscript");
  await expect(logLlmCall({ service: "s", model: "m" }, async () => { throw error; })).rejects.toBe(error);
  expect(JSON.stringify(rows)).not.toContain("canary-secret");
  expect(JSON.stringify(rows)).not.toContain("canary-manuscript");
});

it("distinguishes supplier-reported zero counts from an incomplete usage object", async () => {
  const rows: LlmCallRecord[] = [];
  setLlmCallSink(row => { rows.push(row); });
  for (const usage of [{ prompt_tokens: 0, completion_tokens: 0 }, { completion_tokens: 2 }]) {
    vi.mocked(fetchWithProxy).mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "正文" }, finish_reason: "stop" }], usage }));
    await chatCompletion(client("chat", false), "fixture", [{ role: "user", content: "写章" }], { retry: false });
  }
  expect(rows[0]?.usage).toMatchObject({ promptTokens: 0, completionTokens: 0 });
  expect(rows[1]?.usage).toBeUndefined();
});

it.each([false, true])("treats unproven Pi empty usage as unknown, retaining business fallback (stream=%s)", async stream => {
  const rows: LlmCallRecord[] = [];
  setLlmCallSink(row => { rows.push(row); });
  const selected = { ...client("chat", stream), service: "pi-fixture", configSource: undefined };
  const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  for (const usage of [empty, undefined, { ...empty, input: 8, output: 2, totalTokens: 10 }]) {
    const message = { role: "assistant", content: [{ type: "text", text: "正文" }], api: "openai-completions", provider: "openai", model: "fixture", usage, stopReason: "stop", timestamp: 0 };
    pi.complete.mockResolvedValueOnce(message);
    pi.stream.mockReturnValueOnce({ async *[Symbol.asyncIterator]() {
      yield { type: "text_delta", delta: "正文" };
      yield { type: "done", message };
    } });
    const result = await chatCompletion(selected, "fixture", [{ role: "user", content: "写章" }], { retry: false });
    expect(result.content).toBe("正文");
    expect(result.usage).toMatchObject({ promptTokens: usage?.input ?? 0, completionTokens: usage?.output ?? 0 });
  }
  expect(rows).toHaveLength(3);
  expect(rows[0]?.usage).toBeUndefined();
  expect(rows[1]?.usage).toBeUndefined();
  expect(rows[2]?.usage).toMatchObject({ promptTokens: 8, completionTokens: 2 });
  expect(fetchWithProxy).not.toHaveBeenCalled();
  expect(stream ? pi.stream : pi.complete).toHaveBeenCalledTimes(3);
});
