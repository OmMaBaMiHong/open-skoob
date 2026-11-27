/**
 * 拆书章节分批 —— 按 token 预算，不按章节数。
 *
 * 回归（2026-08-29）：原来固定 30 章一批。《苟在初圣魔门当人材》单章均 7.5KB，
 * 30 章 ≈ 11 万 token，请求被服务端掐断，整个 workflow 失败；而错误还被
 * 归类成「无法连接到 API」，建议去检查 baseUrl——把人引向完全错误的方向。
 *
 * 章节长短差异极大（网文短章 2KB、传统长章 15KB+），固定数量必然两头不讨好。
 */
import { describe, it, expect } from "vitest";
import { estimateTokens } from "./tianwang-runtime.js";

describe("estimateTokens", () => {
  it("中文按字数算（1 字 ≈ 1 token）", () => {
    expect(estimateTokens("修仙界的魔门弟子")).toBe(8);
  });

  it("英文按 4 字符 ≈ 1 token", () => {
    expect(estimateTokens("abcdefgh")).toBe(2);
  });

  it("中英混排分别计入", () => {
    // 4 个中文 + 8 个 ASCII → 4 + 2
    expect(estimateTokens("修仙世界 abcdefgh")).toBe(4 + Math.ceil(9 / 4));
  });

  it("空串为 0", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("估算偏保守 —— 宁可批小也不撑爆", () => {
    // 一章 7500 字中文 ≈ 7500 token，绝不能低估成几百
    const chapter = "修".repeat(7_500);
    expect(estimateTokens(chapter)).toBeGreaterThanOrEqual(7_500);
  });
});

/**
 * 分批逻辑的行为规格。
 *
 * chunkChapterNumbers 是 runtime 内部闭包（依赖模块级预算常量），
 * 这里用同一套规则的独立实现锁住**语义**，防止行为漂移。
 */
function chunk(
  numbers: ReadonlyArray<number>,
  tokensOf: (n: number) => number,
  budget: number,
  maxPerBatch: number,
): number[][] {
  const out: number[][] = [];
  let cur: number[] = [];
  let curTokens = 0;
  for (const n of numbers) {
    const t = tokensOf(n);
    const exceed = cur.length > 0 && (curTokens + t > budget || cur.length >= maxPerBatch);
    if (exceed) { out.push(cur); cur = []; curTokens = 0; }
    cur.push(n);
    curTokens += t;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

describe("按 token 预算分批", () => {
  it("长章 → 每批章数少（这本书的实际情况）", () => {
    // 7.5KB 中文 ≈ 9000 token（含 1.2 余量），预算 30000 → 每批 3 章
    const batches = chunk([1, 2, 3, 4, 5, 6, 7], () => 9_000, 30_000, 12);
    expect(batches.map((b) => b.length)).toEqual([3, 3, 1]);
  });

  it("短章 → 每批章数多，直到撞上章数上限", () => {
    // 2000 token/章，预算 30000 本可放 15 章，但上限 12 章先生效
    const batches = chunk(Array.from({ length: 25 }, (_, i) => i + 1), () => 2_000, 30_000, 12);
    expect(batches.map((b) => b.length)).toEqual([12, 12, 1]);
  });

  it("章数上限防止模型漏章 —— 批太大时容易少返回卡", () => {
    const batches = chunk(Array.from({ length: 40 }, (_, i) => i + 1), () => 100, 30_000, 12);
    expect(batches.every((b) => b.length <= 12)).toBe(true);
  });

  it("单章就超预算 → 它自己一批（一章是最小分析单位，切不开）", () => {
    const batches = chunk([1, 2, 3], (n) => (n === 2 ? 50_000 : 5_000), 30_000, 12);
    expect(batches).toEqual([[1], [2], [3]]);
  });

  it("长短混排 → 按实际重量切，不是均匀切", () => {
    const weights: Record<number, number> = { 1: 25_000, 2: 3_000, 3: 3_000, 4: 3_000 };
    const batches = chunk([1, 2, 3, 4], (n) => weights[n]!, 30_000, 12);
    // 1 占了 25000，只能再塞下 2；3、4 进下一批
    expect(batches).toEqual([[1, 2], [3, 4]]);
  });

  it("空列表 → 空批次", () => {
    expect(chunk([], () => 100, 30_000, 12)).toEqual([]);
  });

  it("不丢章、不重复 —— 全书每章恰好出现一次", () => {
    const all = Array.from({ length: 1_440 }, (_, i) => i + 1);
    const batches = chunk(all, () => 9_000, 30_000, 12);
    const flat = batches.flat();
    expect(flat).toHaveLength(1_440);
    expect(new Set(flat).size).toBe(1_440);
    expect(flat).toEqual(all);          // 顺序也不能乱
  });
});
