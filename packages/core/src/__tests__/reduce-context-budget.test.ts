/**
 * 叙事归并的上下文预算 —— 归并树高层必然撑爆窗口。
 *
 * 回归（2026-08-29）：归并扇入固定为 8，但层级越高每个输入越大。L2 覆盖 64 个
 * 批次的叙事单元，实测输入 167443 token，而模型窗口 128000 —— 整本书的拆解
 * 卡死在这一步，每次重试必然再超一次，重试多少次都过不去。
 *
 * 光调小扇入治不了本：换一本更长的书，同样的扇入又会在某一层爆掉。
 * 判据必须放在运行时的实际体积上。
 */
import { describe, it, expect } from "vitest";

const BUDGET = 60_000;

/** 与 workflow.ts 的实现同规则（防行为漂移）。 */
function estimateJsonTokens(value: unknown): number {
  const text = JSON.stringify(value) ?? "";
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x3400 && code <= 0x9fff) cjk += 1;
  }
  return cjk + Math.ceil((text.length - cjk) / 4);
}

interface Unit { id: string; chapterStart: number; chapterEnd: number; summary: string }

function groupByTokenBudget(units: ReadonlyArray<Unit>): Unit[][] {
  const groups: Unit[][] = [];
  let current: Unit[] = [];
  let tokens = 0;
  for (const unit of units) {
    const size = estimateJsonTokens(unit);
    if (current.length > 0 && tokens + size > BUDGET) {
      groups.push(current); current = []; tokens = 0;
    }
    current.push(unit);
    tokens += size;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** 造一个约 `tokens` 大小的单元。 */
function unit(id: string, start: number, end: number, tokens: number): Unit {
  return { id, chapterStart: start, chapterEnd: end, summary: "章".repeat(Math.max(1, tokens - 40)) };
}

describe("estimateJsonTokens", () => {
  it("中文按字数算", () => {
    expect(estimateJsonTokens({ s: "修仙界的魔门弟子" })).toBeGreaterThanOrEqual(8);
  });

  it("越大的对象估得越大（单调）", () => {
    const small = estimateJsonTokens({ s: "章".repeat(100) });
    const large = estimateJsonTokens({ s: "章".repeat(1_000) });
    expect(large).toBeGreaterThan(small);
  });
});

describe("groupByTokenBudget", () => {
  it("总量在预算内 → 只有一组（不做无谓的中间归并）", () => {
    const units = [unit("a", 1, 10, 1_000), unit("b", 11, 20, 1_000)];
    expect(groupByTokenBudget(units)).toHaveLength(1);
  });

  it("超预算 → 切成多组，每组都不超预算", () => {
    const units = Array.from({ length: 8 }, (_, i) => unit(`u${i}`, i * 10 + 1, i * 10 + 10, 20_000));
    const groups = groupByTokenBudget(units);
    expect(groups.length).toBeGreaterThan(1);
    for (const g of groups) {
      expect(estimateJsonTokens(g)).toBeLessThanOrEqual(BUDGET + estimateJsonTokens(g[0]));
    }
  });

  it("不丢单元、不重复 —— 归并必须覆盖全部输入", () => {
    const units = Array.from({ length: 20 }, (_, i) => unit(`u${i}`, i + 1, i + 1, 8_000));
    const flat = groupByTokenBudget(units).flat();
    expect(flat).toHaveLength(20);
    expect(new Set(flat.map((u) => u.id)).size).toBe(20);
  });

  it("保持顺序 —— 章节顺序决定归并语义", () => {
    const units = Array.from({ length: 12 }, (_, i) => unit(`u${i}`, i + 1, i + 1, 10_000));
    const flat = groupByTokenBudget(units).flat();
    expect(flat.map((u) => u.id)).toEqual(units.map((u) => u.id));
  });

  it("单个单元就超预算 → 它自己一组（切不开，但不能丢）", () => {
    const units = [unit("huge", 1, 100, 200_000), unit("small", 101, 110, 500)];
    const groups = groupByTokenBudget(units);
    expect(groups[0]).toHaveLength(1);
    expect(groups.flat()).toHaveLength(2);
  });

  it("空输入 → 空分组", () => {
    expect(groupByTokenBudget([])).toEqual([]);
  });

  it("那次事故的规模：167K 输入被切到每组都能装下", () => {
    // 8 个 L1 结果，每个约 21K token —— 合计约 167K，正是压垮 L2 的那一批
    const units = Array.from({ length: 8 }, (_, i) => unit(`l1-${i}`, i * 96 + 1, i * 96 + 96, 21_000));
    expect(estimateJsonTokens(units)).toBeGreaterThan(128_000);
    const groups = groupByTokenBudget(units);
    expect(groups.length).toBeGreaterThan(1);
    for (const g of groups) expect(estimateJsonTokens(g)).toBeLessThan(128_000);
  });

  it("组的章节范围由组内单元决定，且各组相接不留缝", () => {
    const units = Array.from({ length: 6 }, (_, i) => unit(`u${i}`, i * 10 + 1, i * 10 + 10, 25_000));
    const groups = groupByTokenBudget(units);
    const ranges = groups.map((g) => [
      Math.min(...g.map((u) => u.chapterStart)),
      Math.max(...g.map((u) => u.chapterEnd)),
    ]);
    expect(ranges[0]![0]).toBe(1);
    expect(ranges.at(-1)![1]).toBe(60);
    for (let i = 1; i < ranges.length; i += 1) {
      expect(ranges[i]![0]).toBe(ranges[i - 1]![1] + 1);   // 不留缝、不重叠
    }
  });
});
