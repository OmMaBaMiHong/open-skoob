import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Model, Api } from "@earendil-works/pi-ai";
import { withRequestThinkingOverride } from "../../../../core/src/llm/thinking-policy.js";

const { complete, streamSimple } = vi.hoisted(() => ({ complete: vi.fn(), streamSimple: vi.fn() }));
// Core and Studio can resolve different pnpm peer instances of the same SDK.
const coreSdk = fileURLToPath(new URL("../../../../core/node_modules/@earendil-works/pi-ai/", import.meta.url));
const coreCompat = realpathSync(resolve(coreSdk, JSON.parse(readFileSync(resolve(coreSdk, "package.json"), "utf8")).exports["./compat"].import));
vi.doMock(coreCompat, async () => ({ ...await vi.importActual<object>(coreCompat), streamSimple }));
const { recognizeGeneralPage } = await import("./vision-service.js");
const model: Model<Api> = { id: "exact-vision", name: "Vision fixture", api: "openai-completions", provider: "fixture", baseUrl: "https://fixture.invalid/v1",
  reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8000 };
const page = { pageNumber: 7, bytes: Buffer.from("real-rendered-pixels"), mimeType: "image/png" };
function result(text: string, stopReason = "stop") { return { stopReason, content: [{ type: "text", text }], usage: { input: 200, output: 100, totalTokens: 300 } }; }
beforeEach(() => {
  complete.mockReset();
  streamSimple.mockReset().mockImplementation(() => {
    const message = complete();
    return { result: () => message };
  });
});
afterEach(() => vi.restoreAllMocks());

it("passes actual image bytes and the exact selected model, returning text and uncertainty", async () => {
  complete.mockResolvedValue(result('```json\n{"text":"第二章 雨桥🌙\\n[无法辨认]", "uncertain":true}\n```'));
  expect(await recognizeGeneralPage(model, "fixture-secret", page)).toEqual({ text: "第二章 雨桥🌙\n[无法辨认]", uncertain: true, usage: { input: 200, output: 100, totalTokens: 300 } });
  expect(streamSimple).toHaveBeenCalledTimes(1);
  const [selected, context, options] = streamSimple.mock.calls[0]!;
  expect(selected).toBe(model);
  expect(context.messages[0].content[1]).toEqual({ type: "image", data: page.bytes.toString("base64"), mimeType: "image/png" });
  expect(context.systemPrompt).toContain("不补写");
  expect(options).toMatchObject({ apiKey: "fixture-secret", temperature: 0 });
  expect(options).not.toHaveProperty("maxTokens");
  expect(await options.onPayload({ model: model.id, max_tokens: 8192 }, model)).toEqual({ model: model.id });
});

it.each([false, true])("sends OCR thinking=%s through the shared model transport", async thinking => {
  const selected = { ...model, id: "deepseek-flash", reasoning: true };
  complete.mockResolvedValue(result('{"text":"完整原文","uncertain":false}'));
  await withRequestThinkingOverride(thinking, () => recognizeGeneralPage(selected, "key", page));
  expect(streamSimple).toHaveBeenCalledTimes(1);
  expect(streamSimple.mock.calls[0]![0]).toBe(selected);
  const options = streamSimple.mock.calls[0]![2];
  const payload = await options.onPayload({ model: selected.id, max_tokens: 8192 }, selected);
  expect(payload).toMatchObject({ model: selected.id, thinking: { type: thinking ? "enabled" : "disabled" } });
  expect(payload).not.toHaveProperty("max_tokens");
});

it("rejects a text-only model before sending any request and accepts a genuinely blank page", async () => {
  await expect(recognizeGeneralPage({ ...model, input: ["text"] }, "key", page)).rejects.toMatchObject({ code: "OCR_VISION_REQUIRED" });
  expect(complete).not.toHaveBeenCalled();
  complete.mockResolvedValue(result('{"text":"","uncertain":false}'));
  expect(await recognizeGeneralPage(model, "key", page)).toMatchObject({ text: "", uncertain: false });
});

it("accepts complete valid JSON marked length and text beyond the former application cap", async () => {
  const text = "完整转录的原文".repeat(30_000);
  complete.mockResolvedValueOnce(result(JSON.stringify({ text, uncertain: false }), "length"));
  expect(await recognizeGeneralPage(model, "key", page)).toMatchObject({ text, uncertain: false });
});

it("does not promote incomplete or malformed output to a successfully parsed page", async () => {
  complete.mockResolvedValueOnce(result('{"text":"partial', "length"));
  await expect(recognizeGeneralPage(model, "key", page)).rejects.toMatchObject({ code: "OCR_INCOMPLETE" });
  complete.mockResolvedValueOnce(result("private upstream text"));
  await expect(recognizeGeneralPage(model, "key", page)).rejects.toMatchObject({ code: "OCR_INVALID_RESULT", message: "扫描页识别结果格式不正确，请重试" });
  complete.mockResolvedValueOnce(result('{"text":"hallucinated certainty"}'));
  await expect(recognizeGeneralPage(model, "key", page)).rejects.toMatchObject({ code: "OCR_INVALID_RESULT" });
});

it("retains a non-length upstream failure even when it carries valid JSON", async () => {
  complete.mockResolvedValueOnce(result('{"text":"original","uncertain":false}', "error"));
  await expect(recognizeGeneralPage(model, "key", page)).rejects.toMatchObject({ code: "OCR_INCOMPLETE" });
});

it("does not dispatch when already aborted or accept a model response after cancellation", async () => {
  const controller = new AbortController(); controller.abort();
  await expect(recognizeGeneralPage(model, "key", page, controller.signal)).rejects.toBeDefined();
  expect(complete).not.toHaveBeenCalled();
  const live = new AbortController();
  complete.mockImplementation(async () => { live.abort(); return result('{"text":"late","uncertain":false}'); });
  await expect(recognizeGeneralPage(model, "key", page, live.signal)).rejects.toBeDefined();
});
