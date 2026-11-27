import { describe, expect, it } from "vitest";
import {
  CONTEXT_ROLL_SHARE,
  describeContextOverflow,
  isContextOverflowError,
  recoverFromContextOverflow,
} from "../llm/context-overflow.js";
import { prepareWritingPreflight, type ContextSource } from "../utils/writing-preflight.js";

describe("recoverFromContextOverflow 恢复阶梯", () => {
  const base = { contextWindow: 1_000_000, reservedOutputTokens: 6_000 };

  it("第一档压完就塞得下：只压一档，不触发换段", async () => {
    const tiers: number[] = [];
    let estimated = 1_100_000;
    const result = await recoverFromContextOverflow({
      ...base,
      estimateInputTokens: () => estimated,
      compressTier: (attempt) => {
        tiers.push(attempt);
        estimated = 500_000;
        return Promise.resolve(true);
      },
    });
    expect(result.recovered).toBe(true);
    expect(result.rolled).toBe(false);
    expect(tiers).toEqual([1]);
  });

  it("多档逐级压：直到塞得下为止，不多压", async () => {
    const tiers: number[] = [];
    let estimated = 1_900_000;
    const result = await recoverFromContextOverflow({
      ...base,
      estimateInputTokens: () => estimated,
      compressTier: (attempt) => {
        tiers.push(attempt);
        estimated = Math.round(estimated * 0.6);
        return Promise.resolve(true);
      },
    });
    expect(result.recovered).toBe(true);
    expect(tiers).toEqual([1, 2]);
  });

  it("阶梯走完仍放不下：recovered=false（调用方报终态，不得盲重试）", async () => {
    const result = await recoverFromContextOverflow({
      ...base,
      estimateInputTokens: () => 2_000_000,
      compressTier: () => Promise.resolve(true),
    });
    expect(result.recovered).toBe(false);
  });

  it("塞得下但占用高于换段线：自动换段一次并重新计量", async () => {
    let estimated = 1_100_000;
    let rolled = false;
    const result = await recoverFromContextOverflow({
      ...base,
      estimateInputTokens: () => estimated,
      compressTier: () => {
        estimated = 780_000; // 塞得下（<92 万硬限）但仍高于 70% 换段线
        return Promise.resolve(true);
      },
      rollSegment: () => {
        rolled = true;
        estimated = 80_000;
        return Promise.resolve(true);
      },
    });
    expect(result.recovered).toBe(true);
    expect(rolled).toBe(true);
    expect(result.rolled).toBe(true);
    expect(result.occupancy).toBeLessThan(CONTEXT_ROLL_SHARE);
  });

  it("占用低于换段线：不换段", async () => {
    let rolled = false;
    let estimated = 1_100_000;
    const result = await recoverFromContextOverflow({
      ...base,
      estimateInputTokens: () => estimated,
      compressTier: () => {
        estimated = 100_000;
        return Promise.resolve(true);
      },
      rollSegment: () => {
        rolled = true;
        return Promise.resolve(true);
      },
    });
    expect(result.recovered).toBe(true);
    expect(rolled).toBe(false);
  });
});

describe("终态文案", () => {
  it("说人话：不出现「压缩」指令，给可执行的出路", () => {
    const message = describeContextOverflow(1_200_000, 1_048_576, "gemini-3.8-flash");
    expect(message).toContain("120.0 万");
    expect(message).toContain("gemini-3.8-flash");
    expect(message).toContain("换一个上下文更大的模型");
    expect(message).not.toContain("压缩");
  });

  it("isContextOverflowError 按错误名判定，不依赖 import 类", () => {
    const error = new Error("anything");
    error.name = "ContextWindowExceededError";
    expect(isContextOverflowError(error)).toBe(true);
    expect(isContextOverflowError(new Error("other"))).toBe(false);
  });
});

describe("prepareWritingPreflight 预算裁剪", () => {
  const source = (name: string, chars: number): ContextSource => ({
    source: name,
    reason: "r",
    excerpt: "字".repeat(chars),
  });

  it("超预算时从最旧的资料块开始整块丢，最后一块与重复块保底", () => {
    // 每块约 5000 token（中文字 ≈ token），预算 9000 → 只能留两块
    const result = prepareWritingPreflight({
      chapterNumber: 5,
      language: "zh",
      sources: [source("旧章摘要", 5000), source("中章摘要", 5000), source("近章摘要", 5000)],
      recentChapters: [],
      budgetTokens: 11_000,
    });
    expect(result.trace.droppedSources).toEqual(["旧章摘要"]);
    expect(result.prompt).not.toContain("旧章摘要");
    expect(result.prompt).toContain("近章摘要");
  });

  it("不传预算则不裁剪", () => {
    const result = prepareWritingPreflight({
      chapterNumber: 5,
      sources: [source("甲", 5000), source("乙", 5000)],
      recentChapters: [],
    });
    expect(result.trace.droppedSources).toEqual([]);
    expect(result.prompt).toContain("甲");
    expect(result.prompt).toContain("乙");
  });

  it("只剩一块时保底不丢：哪怕仍超预算", () => {
    const result = prepareWritingPreflight({
      chapterNumber: 5,
      sources: [source("唯一资料", 80000)],
      recentChapters: [],
      budgetTokens: 1000,
    });
    expect(result.trace.droppedSources).toEqual([]);
    expect(result.prompt).toContain("唯一资料");
  });
});
