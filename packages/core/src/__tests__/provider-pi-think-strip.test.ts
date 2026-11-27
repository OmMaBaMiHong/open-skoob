import type { Api, AssistantMessage } from "@earendil-works/pi-ai/compat";
import { beforeEach, expect, it, vi } from "vitest";

const mockStreamSimple = vi.fn();
vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
  return { ...original, streamSimple: (...args: unknown[]) => mockStreamSimple(...args) };
});

import { chatCompletion, createLLMClient } from "../llm/provider.js";

function deltas(parts: ReadonlyArray<string>): AsyncIterable<Record<string, unknown>> {
  const message: AssistantMessage = {
    role: "assistant", content: [{ type: "text", text: parts.join("") }], api: "openai-completions" as Api,
    provider: "custom", model: "deepseek-v4-pro",
    usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  };
  return {
    async *[Symbol.asyncIterator]() {
      for (const delta of parts) yield { type: "text_delta", contentIndex: 0, delta, partial: message };
      yield { type: "done", reason: "stop", message };
    },
  };
}

// 非 custom/studio 的 OpenAI 兼容服务走 pi-ai 流式路径（custom+studio 走原生路径，那里早有剥离）。
const client = () => createLLMClient({
  provider: "openai", service: "deepseek", configSource: "studio", baseUrl: "https://api.deepseek.com",
  apiKey: "sk-test", model: "deepseek-v4-pro", temperature: 0.1, apiFormat: "chat", stream: true,
});

beforeEach(() => mockStreamSimple.mockReset());

// 2026-09-24：自定义服务上的 deepseek-v4-pro 把思考写进 content，拆书开卷师 JSON 解析失败。
it("strips a leading inline think block on the pi-ai stream path, across chunk boundaries", async () => {
  mockStreamSimple.mockReturnValue(deltas(["<thi", "nk> The user wants JSON…", " still thinking</thi", "nk>\n{\"ok\":", "true}"]));
  const seen: string[] = [];
  const response = await chatCompletion(client(), "deepseek-v4-pro", [{ role: "user", content: "json" }], { retry: false, onTextDelta: (d) => seen.push(d) });
  expect(response.content).toBe("{\"ok\":true}");
  expect(JSON.parse(response.content)).toEqual({ ok: true });
  expect(seen.join("")).not.toContain("think");
});

it("leaves ordinary content untouched", async () => {
  mockStreamSimple.mockReturnValue(deltas(["正文里提到 <think> 也不动", "。"]));
  const response = await chatCompletion(client(), "deepseek-v4-pro", [{ role: "user", content: "x" }], { retry: false });
  expect(response.content).toBe("正文里提到 <think> 也不动。");
});

it("does not return an unterminated leading thought as assistant body text", async () => {
  mockStreamSimple.mockReturnValue(deltas(["<think>只输出了推理，没有答案"]));
  const seen: string[] = [];
  await expect(chatCompletion(client(), "deepseek-v4-pro", [{ role: "user", content: "json" }], {
    retry: false,
    onTextDelta: (delta) => seen.push(delta),
  })).rejects.toThrow(/empty response/);
  expect(seen).toEqual([]);
});

it("preserves a JSON answer after an unterminated leading thought", async () => {
  mockStreamSimple.mockReturnValue(deltas(["<think>只输出了推理\n", '{"ok":true}']));
  const seen: string[] = [];
  const response = await chatCompletion(client(), "deepseek-v4-pro", [{ role: "user", content: "json" }], {
    retry: false,
    onTextDelta: (delta) => seen.push(delta),
  });
  expect(response.content).toBe('{"ok":true}');
  expect(seen.join("")).toBe('{"ok":true}');
});
