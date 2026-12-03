import { expect, it, vi } from "vitest";
import { MemoryRuntimeStateStore } from "../agent/runtime/state-store.js";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { runChapterWritingSession } from "../agents/chapter-writing-session.js";

const model: Model<Api> = { id: "fixture", provider: "fixture", name: "Fixture", api: "openai-completions", baseUrl: "http://unused.invalid", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
it.each([undefined, 21000])("passes an explicit output limit unchanged and otherwise omits it (%s)", async maxTokens => {
  let index = 0;
  const stream = vi.fn<StreamFn>((_model, _context, _options) => {
    index++;
    const message: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(),
      content: [{ type: "text", text: "# 第二章\n已经保存的完整正文。" }], stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const events = createAssistantMessageEventStream();
    queueMicrotask(() => { events.push({ type: "done", reason: "stop", message }); events.end(message); });
    return events;
  });
  const output = await runChapterWritingSession({ context: { client: { _piModel: model, defaults: { temperature: 1, maxTokens: 4000 } } as never, model: model.id, projectRoot: "/tmp" },
    bookId: "chapter-output-options", chapterNumber: 2, language: "zh", targetLength: 2000,
    instructions: "保留作者要求。", materials: "写第二章。", ...(maxTokens === undefined ? {} : { maxTokens }), temperature: 1,
    signal: new AbortController().signal, stream, openStateStore: () => new MemoryRuntimeStateStore(),
    check: async () => ({ issues: [] }), normalize: async content => ({ content, applied: false }) });
  expect(output.content).toContain("已经保存的完整正文");
  expect(stream).toHaveBeenCalledTimes(1);
  for (const call of stream.mock.calls) {
    if (maxTokens === undefined) expect(call[2]).not.toHaveProperty("maxTokens");
    else expect(call[2]?.maxTokens).toBe(maxTokens);
  }
});
