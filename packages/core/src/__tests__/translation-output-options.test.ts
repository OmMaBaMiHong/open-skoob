import { expect, it, vi } from "vitest";
import { chatCompletion } from "../llm/provider.js";
import { createLLMTranslationModel } from "../translation/llm-model.js";

vi.mock("../llm/provider.js", async original => ({ ...await original<typeof import("../llm/provider.js")>(), chatCompletion: vi.fn() }));

it.each([undefined, 7777])("preserves the translation caller's output limit without a fallback (%s)", async maxTokens => {
  vi.mocked(chatCompletion).mockReset().mockResolvedValue({ content: '{"segments":[{"index":1,"target":"Complete translation."}]}', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
  const translator = createLLMTranslationModel({ client: {} as never, model: "selected-model", ...(maxTokens === undefined ? {} : { maxTokens }) });
  const result = await translator.translateSegments({ sourceLanguage: "zh", targetLanguage: "en", chapterTitle: "第一章", glossary: [], segments: [{ index: 1, source: "完整原文。" }] } as never);
  expect(result.segments[0]?.target).toBe("Complete translation.");
  const options = vi.mocked(chatCompletion).mock.calls[0]![3];
  if (maxTokens === undefined) expect(options).not.toHaveProperty("maxTokens");
  else expect(options?.maxTokens).toBe(maxTokens);
});
