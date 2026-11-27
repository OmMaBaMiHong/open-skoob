import { afterEach, expect, it, vi } from "vitest";
import * as core from "@skoob/core";
import { InspirationRewriter } from "../rewrite-inspiration.js";

afterEach(() => vi.restoreAllMocks());

it("returns the complete rewritten idea without a fixed output allowance", async () => {
  const rewritten = { premise: "完整保留小说的冲突。".repeat(1000), title: "浮城", synopsis: "完整保留简介。".repeat(1000) };
  const chat = vi.spyOn(core, "chatCompletion").mockResolvedValue({ content: JSON.stringify(rewritten) } as never);
  const signal = new AbortController().signal;
  const result = await new InspirationRewriter({ client: {} as never, model: "chosen", signal, requestId: "rewrite" })
    .rewrite({ originalPremise: "原灵感", targetGenre: "玄幻", userPrompt: "保留作者要求的全部细节" });
  expect(result).toEqual(rewritten);
  expect(chat.mock.lastCall![3]).toMatchObject({ signal, requestId: "rewrite", temperature: 0.6 });
  expect(chat.mock.lastCall![3]).not.toHaveProperty("maxTokens");
});
