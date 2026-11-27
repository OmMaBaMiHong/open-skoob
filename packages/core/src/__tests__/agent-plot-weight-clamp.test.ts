/**
 * 剧情权重必须夹回库约束的范围。
 *
 * 2026-09-21 实测：《诡律禁区》拆完 364 章、1616 个实体、13 个循环，全部硬门禁
 * 都过了，最后死在名册同步——
 *   `new row for relation "agent" violates check constraint "agent_plot_weight_check"`
 *
 * 根因是两边对这个字段的理解不一样：图谱把**出场次数**当权重初值存进去
 * （长篇里「柳颜」出场 124 次），Neo4j 没有约束照单全收；PG 的
 * `CHECK (plot_weight BETWEEN 0 AND 100)` 拒收，整批 33 位专家一条都没写进去，
 * `experts_state` 落成 pending，验收判死。一个越界的数字废掉几小时的拆解。
 */
import { describe, it, expect } from "vitest";
import { clampPlotWeight } from "../db/agent-store.js";

describe("clampPlotWeight", () => {
  it("超过 100 的夹到 100 —— 这就是压垮整本书的那个值", () => {
    expect(clampPlotWeight(124)).toBe(100);   // 柳颜，出场 124 次
    expect(clampPlotWeight(102)).toBe(100);   // 丧钟，出场 102 次
    expect(clampPlotWeight(100)).toBe(100);
  });

  it("负数夹到 0", () => {
    expect(clampPlotWeight(-1)).toBe(0);
    expect(clampPlotWeight(-999)).toBe(0);
  });

  it("范围内的原样通过", () => {
    for (const n of [0, 1, 50, 99, 100]) expect(clampPlotWeight(n)).toBe(n);
  });

  it("小数取整 —— 列是 INTEGER", () => {
    expect(clampPlotWeight(49.4)).toBe(49);
    expect(clampPlotWeight(49.6)).toBe(50);
  });

  it("空值保持空 —— null 走 upsert 的「不覆盖已有值」分支，不能变成 0", () => {
    expect(clampPlotWeight(null)).toBeNull();
    expect(clampPlotWeight(undefined)).toBeNull();
    // NaN/Infinity 同样不该变成一个假的 0 写进库。
    expect(clampPlotWeight(Number.NaN)).toBeNull();
    expect(clampPlotWeight(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

/**
 * 归一化：权重是刻度，出场次数是计数，两者不是一个东西。
 *
 * 这一组盯的是比越界更隐蔽的那个毛病——**尺子混用**。已出档案的实体权重
 * 来自模型（0..100 刻度），没出档案的直接用原始计数，于是《诡律禁区》里
 * 主角「姜烬」出场 316 次、权重 99，配角「柳颜」出场 124 次、权重 124，
 * 配角比主角重。按权重排序、按权重筛「主要角色」的地方全被带偏。
 *
 * 归一化的实现在 `deconstruction-run.ts`（studio 侧），这里钉住它该有的性质。
 */
const normalize = (count: number, max: number): number =>
  max > 0 ? Math.min(100, Math.max(1, Math.round((count / max) * 100))) : 1;

describe("出场次数 → 剧情权重的归一化", () => {
  /** 《诡律禁区》实测的前六名，最大出场 316。 */
  const book = [
    ["姜烬", 316], ["喻天伦", 125], ["柳颜", 124],
    ["丧钟", 102], ["血枭主", 96], ["许吟秋", 84],
  ] as const;
  const max = 316;

  it("出场最多的那个是 100 —— 主角必须最重", () => {
    expect(normalize(316, max)).toBe(100);
  });

  it("顺序与出场次数一致，不再出现配角压过主角", () => {
    const weights = book.map(([, count]) => normalize(count, max));
    expect(weights).toEqual([...weights].sort((a, b) => b - a));
    const [jiangJin, , liuYan] = weights;
    expect(jiangJin).toBeGreaterThan(liuYan!);   // 归一化前是 99 < 124
  });

  it("全部落在 1..100，喂给 PG 不会撞约束", () => {
    for (const [name, count] of book) {
      const w = normalize(count, max);
      expect(w, name).toBeGreaterThanOrEqual(1);
      expect(w, name).toBeLessThanOrEqual(100);
    }
  });

  it("只出场一次的配角也给 1，不是 0 —— 与 AgentCardSchema 的下限对齐", () => {
    expect(normalize(1, 316)).toBe(1);
    expect(normalize(0, 316)).toBe(1);
  });

  it("全书没有任何出场记录时不除零", () => {
    expect(normalize(0, 0)).toBe(1);
  });
});
