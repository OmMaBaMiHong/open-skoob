import { expect, it, vi } from "vitest";
import { MemoryRuntimeStateStore } from "../agent/runtime/state-store.js";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { runCreationStepSession } from "../creation-loop/step-session.js";
import { createExecutorContextTransform } from "../agent/runtime/executor-assembly.js";

const model: Model<Api> = { id: "fixture", provider: "fixture", name: "Fixture", api: "openai-completions", baseUrl: "http://unused.invalid", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

it("executes a known creation step without a model selecting its business tool", async () => {
  const stream = vi.fn<StreamFn>(() => {
    const message: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(), usage,
      content: [{ type: "toolCall", id: "execute", name: "execute_creation_step", arguments: {} }], stopReason: "toolUse" };
    const events = createAssistantMessageEventStream();
    queueMicrotask(() => { events.push({ type: "done", reason: "toolUse", message }); events.end(message); });
    return events;
  });
  const result = await runCreationStepSession({
    context: { client: { _piModel: model, defaults: { maxTokens: 1000 } } as never, model: model.id, projectRoot: "/tmp" },
    generation: "initial", stream, openStateStore: () => new MemoryRuntimeStateStore(),
    expertBot:{uid:"architect-1",name:"建书架构师",role:"architect",prompt:"按作者已确认的设定展开大纲"},
    execution: { input: { bookId: "output-options", inspiration: "完整保留大纲" }, confirmedOutputs: {},
      context: { workflowId: "output-options", stepId: "outline", attempt: 1, signal: new AbortController().signal,
        artifacts: { write: vi.fn(), verify: vi.fn().mockResolvedValue(true) }, recordUsage: vi.fn(), assertActive: vi.fn() } },
    handler: async ({input}) => {
      expect(input.executionGuidance).toBe("按作者已确认的设定展开大纲");
      return { artifacts: [], output: { volumeMap: "已经保存的完整大纲" } };
    },
    readPlan: vi.fn(),
  });
  expect(result.output.volumeMap).toBe("已经保存的完整大纲");
  expect(stream).not.toHaveBeenCalled();
});

it("keeps context-summary size estimates out of the model output options", async () => {
  const stream = vi.fn<Parameters<typeof createExecutorContextTransform>[0]["stream"]>(async () => ({ result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "保留之前的要求和已完成结果。" }] }) }));
  const commit = vi.fn();
  const compress = createExecutorContextTransform({ model: { contextWindow: 8000 }, systemPrompt: "保留作者要求", tools: [], reservedOutputTokens: 0,
    summarySystemPrompt: "整理历史", streamModel: model, stream, commit });
  const output = await compress([
    { role: "user", content: "之前的要求", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "已经保存的历史资料。".repeat(6000) }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: 2 },
    { role: "user", content: "继续当前工作", timestamp: 3 },
  ]);
  expect(stream).toHaveBeenCalled();
  expect(commit).toHaveBeenCalledOnce();
  expect(JSON.stringify(output)).toContain("继续当前工作");
  for (const call of stream.mock.calls) expect(call[2]).not.toHaveProperty("maxTokens");
});
