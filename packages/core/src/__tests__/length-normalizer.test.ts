import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseAgent } from "../agents/base.js";
import { LengthNormalizerAgent } from "../agents/length-normalizer.js";
import { LengthSpecSchema } from "../models/length-governance.js";
import { countChapterLength } from "../utils/length-metrics.js";

const ZERO_USAGE = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
} as const;

const AGENT_CONTEXT = {
  client: {
    provider: "openai",
    apiFormat: "chat",
    stream: false,
    defaults: {
      temperature: 0.7,
      maxTokens: 4096,
      thinkingBudget: 0,
      extra: {},
    },
  } as const,
  model: "test-model",
  projectRoot: "/tmp/skoob-length-normalizer-test",
};

function createAgent(): LengthNormalizerAgent {
  return new LengthNormalizerAgent(AGENT_CONTEXT as never);
}

describe("LengthNormalizerAgent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves prose lines that resemble revision commentary", async () => {
    const prose = ["开头故事。", "以下是这章正文里的一封信。", "我先修改这份正文，主人公对书记员说。", "# analysis note", "Here is the chapter that changed my life.", "结尾故事。"].join("\n");
    vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({ content: prose, usage: ZERO_USAGE });
    const output = await createAgent().normalizeChapter({ chapterContent: "原稿。", lengthSpec: { target: 220, softMin: 190, softMax: 250, hardMin: 160, hardMax: 280, countingMode: "zh_chars", normalizeMode: "expand" } });
    expect(output.normalizedContent).toBe(prose);
  });

  it("keeps entity cards outside length revision and preserves their original bytes", async () => {
    const agent = createAgent();
    const originalCard = `<AGENTS_JSON>${JSON.stringify({ name: "新角色", notes: "档案".repeat(1000) })}</AGENTS_JSON>`;
    const revisedProse = "修订后的正文。".repeat(25);
    const chat = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({ content: revisedProse, usage: ZERO_USAGE });
    const lengthSpec = LengthSpecSchema.parse({ target: 220, softMin: 190, softMax: 250, hardMin: 160, hardMax: 280, countingMode: "zh_chars", normalizeMode: "compress" });
    const output = await agent.normalizeChapter({ chapterContent: "原正文。".repeat(100) + "\n\n" + originalCard, lengthSpec });
    expect(JSON.stringify(chat.mock.calls)).not.toContain("AGENTS_JSON");
    expect(output.normalizedContent).toBe(revisedProse + "\n\n" + originalCard);
    expect(output.finalCount).toBe(countChapterLength(revisedProse, "zh_chars"));
  });

  it("does not compress a chapter within its target because attached entity cards are long", async () => {
    const agent = createAgent();
    const prose = "正文。".repeat(1000);
    const draft = prose + `<AGENTS_JSON>${JSON.stringify({ notes: "档案".repeat(1000) })}</AGENTS_JSON>`;
    const chat = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({ content: prose, usage: ZERO_USAGE });
    const output = await agent.normalizeChapter({ chapterContent: draft, lengthSpec: { target: 3000, softMin: 2591, softMax: 3409, hardMin: 2182, hardMax: 3818, countingMode: "zh_chars", normalizeMode: "none" } });
    expect(chat).not.toHaveBeenCalled();
    expect(output.normalizedContent).toBe(draft);
    expect(output.finalCount).toBe(3000);
  });

  it("keeps the original prose when a revision returns only entity cards", async () => {
    const agent = createAgent();
    const draft = "原文。".repeat(10) + '<AGENTS_JSON>{"name":"原角色"}</AGENTS_JSON>';
    vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({ content: '<AGENTS_JSON>{"name":"模型误回的卡"}</AGENTS_JSON>', usage: ZERO_USAGE });
    const output = await agent.normalizeChapter({ chapterContent: draft, lengthSpec: { target: 220, softMin: 190, softMax: 250, hardMin: 160, hardMax: 280, countingMode: "zh_chars", normalizeMode: "expand" } });
    expect(output.normalizedContent).toBe(draft);
    expect(output.applied).toBe(false);
  });

  it("preserves prose before, between and after fenced passages", async () => {
    const agent = createAgent();
    const prose = ["开头正文。", "```text", "书信内容。", "```", "中间正文。", "```text", "另一封信。", "```", "结尾正文。"].join("\n");
    vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({ content: prose, usage: ZERO_USAGE });
    const output = await agent.normalizeChapter({ chapterContent: "原文。".repeat(80), lengthSpec: { target: 220, softMin: 190, softMax: 250, hardMin: 160, hardMax: 280, countingMode: "zh_chars", normalizeMode: "compress" } });
    expect(output.normalizedContent).toBe(prose);
  });

  it("gives the author's explicit length priority over the default length spec", async () => {
    const agent = createAgent();
    const chat = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({ content: "修订后的正文。", usage: ZERO_USAGE });
    await agent.normalizeChapter({ chapterContent: "原文。".repeat(80), chapterIntent: "作者本次要求：3000字。", lengthSpec: { target: 2000, softMin: 1700, softMax: 2300, hardMin: 1400, hardMax: 2600, countingMode: "zh_chars", normalizeMode: "expand" } });
    expect(JSON.stringify(chat.mock.calls)).toContain("作者明确篇幅要求优先");
    expect(JSON.stringify(chat.mock.calls)).toContain("作者本次要求：3000字。");
  });

  it("compresses a long draft while preserving required markers", async () => {
    const agent = createAgent();
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: "压缩后的正文。".repeat(22) + "[[KEEP_ME]]",
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 220,
      softMin: 190,
      softMax: 250,
      hardMin: 160,
      hardMax: 280,
      countingMode: "zh_chars",
      normalizeMode: "compress",
    });
    const draft = "开头。" + "多余句子。".repeat(80) + "[[KEEP_ME]]";

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
      chapterIntent: "Preserve [[KEEP_ME]] and remove redundancy.",
      reducedControlBlock: "Avoid [[FORBIDDEN]] and keep the scene on target.",
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.applied).toBe(true);
    expect(result.mode).toBe("compress");
    expect(result.normalizedContent).toContain("[[KEEP_ME]]");
    expect(result.normalizedContent).not.toContain("[[FORBIDDEN]]");
    expect(result.finalCount).toBe(countChapterLength(result.normalizedContent, "zh_chars"));
    expect(result.finalCount).toBeLessThan(countChapterLength(draft, "zh_chars"));
  });

  it("expands a short draft without inserting forbidden markers", async () => {
    const agent = createAgent();
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: "扩写后的正文，补足细节和过渡，但不引入禁词。",
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 220,
      softMin: 190,
      softMax: 250,
      hardMin: 160,
      hardMax: 280,
      countingMode: "zh_chars",
      normalizeMode: "expand",
    });
    const draft = "开头太短。";

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
      chapterIntent: "Keep the chapter focused on the mentor conflict.",
      reducedControlBlock: "Forbidden marker: [[FORBIDDEN]].",
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.applied).toBe(true);
    expect(result.mode).toBe("expand");
    expect(result.normalizedContent).not.toContain("[[FORBIDDEN]]");
    expect(result.finalCount).toBe(countChapterLength(result.normalizedContent, "zh_chars"));
    expect(result.finalCount).toBeGreaterThan(countChapterLength(draft, "zh_chars"));
  });

  it("never retries normalization in the same pass", async () => {
    const agent = createAgent();
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: "仍然过长的正文。".repeat(60),
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 220,
      softMin: 190,
      softMax: 250,
      hardMin: 160,
      hardMax: 280,
      countingMode: "zh_chars",
      normalizeMode: "compress",
    });
    const draft = "开头。" + "冗余句子。".repeat(100);

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
      chapterIntent: "Preserve the scene marker [[KEEP_ME]].",
      reducedControlBlock: "Do not invent new subplots.",
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.applied).toBe(true);
    expect(result.mode).toBe("compress");
    expect(result.warning).toContain("outside");
  });

  it("does not override provider output budget for large compression outputs", async () => {
    const agent = createAgent();
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: "压缩后的完整正文。".repeat(200),
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 3500,
      softMin: 3023,
      softMax: 3977,
      hardMin: 2800,
      hardMax: 4200,
      countingMode: "zh_chars",
      normalizeMode: "compress",
    });

    await agent.normalizeChapter({
      chapterContent: "原始正文。".repeat(1200),
      lengthSpec,
    });

    const options = chatSpy.mock.calls[0]?.[1] as { maxTokens?: number } | undefined;
    expect(options?.maxTokens).toBeUndefined();
  });

  it("returns an unfinished-looking short candidate with a length warning", async () => {
    const agent = createAgent();
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: "李队把传真和登记表叠在一起，收进文件夹，眼神已经不是单",
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 3500,
      softMin: 3023,
      softMax: 3977,
      hardMin: 2800,
      hardMax: 4200,
      countingMode: "zh_chars",
      normalizeMode: "compress",
    });
    const draft = "原始正文有完整句号。".repeat(400);

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.normalizedContent).toBe("李队把传真和登记表叠在一起，收进文件夹，眼神已经不是单");
    expect(result.applied).toBe(true);
    expect(result.warning).toContain("outside the hard range");
  });

  it("returns a compressed candidate below the target range with a warning", async () => {
    const agent = createAgent();
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: "压缩过头。".repeat(70),
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 1000,
      softMin: 864,
      softMax: 1136,
      hardMin: 728,
      hardMax: 1272,
      countingMode: "zh_chars",
      normalizeMode: "compress",
    });
    const draft = "完整场景。".repeat(300);

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.normalizedContent).toBe("压缩过头。".repeat(70));
    expect(result.finalCount).toBe(countChapterLength(result.normalizedContent, "zh_chars"));
    expect(result.applied).toBe(true);
    expect(result.warning).toContain("outside the hard range");
  });

  it("returns an expanded candidate above the target range with a warning", async () => {
    const agent = createAgent();
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: "扩写过头。".repeat(400),
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 1000,
      softMin: 864,
      softMax: 1136,
      hardMin: 728,
      hardMax: 1272,
      countingMode: "zh_chars",
      normalizeMode: "expand",
    });
    const draft = "短。".repeat(100);

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.normalizedContent).toBe("扩写过头。".repeat(400));
    expect(result.finalCount).toBe(countChapterLength(result.normalizedContent, "zh_chars"));
    expect(result.applied).toBe(true);
    expect(result.warning).toContain("outside the hard range");
  });

  it("returns a very long candidate in full and keeps the original entity card", async () => {
    const agent = createAgent();
    const candidate = "长篇候选。".repeat(5000);
    const card = '<AGENTS_JSON>{"name":"原角色","notes":"原档案"}</AGENTS_JSON>';
    vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({ content: candidate, usage: ZERO_USAGE });
    const result = await agent.normalizeChapter({ chapterContent: "短。".repeat(10) + card, lengthSpec: { target: 1000, softMin: 864, softMax: 1136, hardMin: 728, hardMax: 1272, countingMode: "zh_chars", normalizeMode: "expand" } });
    expect(result.normalizedContent).toBe(candidate + "\n\n" + card);
    expect(result.finalCount).toBe(candidate.length);
    expect(result.applied).toBe(true);
    expect(result.warning).toContain("outside the hard range");
  });

  it("keeps a complete in-range rewrite even when it ends without punctuation", async () => {
    const agent = createAgent();
    const rewrite = "完整正文".repeat(900);
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: rewrite,
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 3500,
      softMin: 3023,
      softMax: 3977,
      hardMin: 2800,
      hardMax: 4200,
      countingMode: "zh_chars",
      normalizeMode: "compress",
    });
    const draft = "原始正文有完整句号。".repeat(500);

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.normalizedContent).toBe(rewrite);
    expect(result.warning).toBeUndefined();
  });

  it("preserves complete candidates with text outside fenced passages", async () => {
    const agent = createAgent();
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: [
        "我先压缩一下正文。",
        "",
        "```markdown",
        "压缩后的正文。[[KEEP_ME]]",
        "```",
      ].join("\n"),
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 220,
      softMin: 190,
      softMax: 250,
      hardMin: 160,
      hardMax: 280,
      countingMode: "zh_chars",
      normalizeMode: "compress",
    });
    const draft = "开头。" + "冗余句子。".repeat(50) + "[[KEEP_ME]]";

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
      chapterIntent: "Preserve [[KEEP_ME]] only.",
      reducedControlBlock: "No extra commentary.",
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.normalizedContent).toBe(["我先压缩一下正文。", "", "```markdown", "压缩后的正文。[[KEEP_ME]]", "```"].join("\n"));
  });

  it("returns short textual candidates without guessing their meaning", async () => {
    const agent = createAgent();
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: "我先压缩一下正文。",
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 220,
      softMin: 190,
      softMax: 250,
      hardMin: 160,
      hardMax: 280,
      countingMode: "zh_chars",
      normalizeMode: "compress",
    });
    const draft = "开头。" + "冗余句子。".repeat(40) + "[[KEEP_ME]]";

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
      chapterIntent: "Preserve [[KEEP_ME]] only.",
      reducedControlBlock: "No extra commentary.",
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.normalizedContent).toBe("我先压缩一下正文。");
    expect(result.finalCount).toBe(countChapterLength("我先压缩一下正文。", "zh_chars"));
  });

  it("preserves legitimate Chinese prose that starts with '我先'", async () => {
    const agent = createAgent();
    const prose = "我先回去了，明天再说。\n风从窗缝里灌进来。";
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: prose,
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 220,
      softMin: 190,
      softMax: 250,
      hardMin: 160,
      hardMax: 280,
      countingMode: "zh_chars",
      normalizeMode: "compress",
    });
    const draft = "原文。".repeat(80);

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.normalizedContent).toBe(prose);
  });

  it("preserves legitimate English prose that starts with 'I will'", async () => {
    const agent = createAgent();
    const prose = "I will wait here until dawn.\nThe shutters rattled in the wind.";
    const chatSpy = vi.spyOn(BaseAgent.prototype as never, "chat").mockResolvedValue({
      content: prose,
      usage: ZERO_USAGE,
    });
    const lengthSpec = LengthSpecSchema.parse({
      target: 220,
      softMin: 190,
      softMax: 250,
      hardMin: 160,
      hardMax: 280,
      countingMode: "en_words",
      normalizeMode: "compress",
    });
    const draft = "Original text. ".repeat(80);

    const result = await agent.normalizeChapter({
      chapterContent: draft,
      lengthSpec,
    });

    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.normalizedContent).toBe(prose);
  });
});
