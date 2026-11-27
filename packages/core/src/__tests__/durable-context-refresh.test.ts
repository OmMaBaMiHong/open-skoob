import { expect, it, vi } from "vitest";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, type Api, type Model, type AssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { runGeneralAgentSession, type GeneralRuntimeConfig } from "../agent/general/runtime.js";

it("refreshes bound business state across persisted conversation turns before calling the provider", async () => {
  const storage = new MemoryStorage();
  vi.spyOn(storage, "close").mockResolvedValue(undefined);
  const requests: Parameters<StreamFn>[1][] = [];
  const model: Model<Api> = { id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://unused.invalid",
    input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const streamFn: StreamFn = (_model, transcript) => {
    requests.push(structuredClone(transcript));
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "答复" }], api: model.api, provider: model.provider, model: model.id,
      stopReason: "stop", timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
    return stream;
  };
  const config = { actorId: "owner", sessionId: "source-chat", model, streamFn, history: [],
    input: { role: "user" as const, content: "当前拆到哪里了？", timestamp: 1 }, authorizedEffects: async () => ["read" as const],
    prepareTurn: async () => ({ systemPrompt: "当前书籍：opening，已拆0章", capabilities: [] }),
    durable: { runId: "first", openStorage: async () => storage } };
  const first = await runGeneralAgentSession(config);
  const projectContext = vi.fn<NonNullable<GeneralRuntimeConfig["projectContext"]>>(async messages => messages);
  const second = await runGeneralAgentSession({ ...config, history: first.messages, input: { ...config.input, timestamp: 2 }, projectContext,
    durable: { ...config.durable, runId: "second" },
    prepareTurn: async () => ({ systemPrompt: "当前书籍：ready，已拆20章", turnContext: "本轮数据库状态：ready，已拆20章", capabilities: [] }) });
  expect(requests).toHaveLength(2);
  expect(getCurrentSystemPrompt(requests[1]!.messages)).toContain("ready，已拆20章");
  expect(getCurrentSystemPrompt(requests[1]!.messages)).not.toContain("opening，已拆0章");
  const users = requests[1]!.messages.filter(message => message.role === "user");
  expect(users.slice(-2).map(message => message.content)).toEqual(["本轮数据库状态：ready，已拆20章", "当前拆到哪里了？"]);
  expect(second.messages.some(message => message.content === "本轮数据库状态：ready，已拆20章")).toBe(false);
  expect(projectContext.mock.calls[0]?.[1].fixedInputTokens).toBeGreaterThan(0);
});
