import { afterEach, expect, it, vi } from "vitest";
import { MemoryRuntimeStateStore } from "../agent/runtime/state-store.js";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { runCreationStepSession } from "../creation-loop/step-session.js";
import { chatCompletion, type LLMClient } from "../llm/provider.js";

const model: Model<Api> = { id: "fixture", provider: "fixture", name: "Fixture", api: "openai-completions", baseUrl: "https://unused.invalid/v1", input: ["text"], reasoning: false,
  contextWindow: 100000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
afterEach(() => vi.unstubAllGlobals());

it("passes an explicit pause through the durable Pi tool to the native provider and preserves received formal text", async () => {
  const partial = "中断前已经付费生成的正式世界观草稿";
  let received = "", providerSignal: AbortSignal | undefined, aborted = false, postprocessed = false;
  const fetch = vi.fn(async (_url: unknown, init: RequestInit) => {
    providerSignal = init.signal ?? undefined;
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: partial } }] })}\n\n`));
      providerSignal!.addEventListener("abort", () => { aborted = true; controller.error(providerSignal!.reason); }, { once: true });
    } }), { headers: { "content-type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", fetch);
  const stream: StreamFn = () => {
    const message: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(), usage,
      content: [{ type: "toolCall", id: "execute", name: "execute_creation_step", arguments: {} }], stopReason: "toolUse" };
    const events = createAssistantMessageEventStream();
    queueMicrotask(() => { events.push({ type: "done", reason: "toolUse", message }); events.end(message); });
    return events;
  };
  const client: LLMClient = { provider: "openai", service: "custom", configSource: "studio", apiFormat: "chat", stream: true, _apiKey: "fixture", _piModel: model,
    defaults: { temperature: 0.7, maxTokens: 0, thinkingBudget: 0, extra: {} } };
  const control = new AbortController();
  const outcome = runCreationStepSession({ context: { client, model: model.id, projectRoot: "/tmp" }, generation: "initial", stream,
    openStateStore: () => new MemoryRuntimeStateStore(), execution: { input: { bookId: "pause-signal", inspiration: "保留已有创作" }, confirmedOutputs: {},
      context: { workflowId: "pause-signal", stepId: "worldview", attempt: 1, signal: control.signal, artifacts: { write: vi.fn(), verify: vi.fn() }, recordUsage: vi.fn() } },
    handler: async execution => {
      await chatCompletion(client, model.id, [{ role: "user", content: "继续世界观" }], {
        signal: execution.context.signal, retry: false, onTextDelta: async text => { received += text; },
      });
      postprocessed = true;
      return { artifacts: [], output: {} };
    }, readPlan: vi.fn(),
  }).then(result => ({ result }), error => ({ error }));
  await vi.waitFor(() => expect(received).toBe(partial));
  control.abort(new Error("user paused"));
  expect(providerSignal?.aborted).toBe(true);
  await vi.waitFor(() => expect(aborted).toBe(true));
  expect(await outcome).toMatchObject({ error: expect.any(Error) });
  expect(fetch).toHaveBeenCalledOnce();
  expect(received).toBe(partial);
  expect(postprocessed).toBe(false);
});
