/**
 * 剧情权重 = 戏份与影响力取高者，对数刻度。
 *
 * 数据取自《诡律禁区》真实拆书结果（364 章、1616 实体）。
 */
import { describe, it, expect } from "vitest";
import { computePlotWeights, type EntityStats } from "./deconstruction-influence.js";

/** 真实样本：名字、出场、关系边数、首末章、关系网起点。 */
const BOOK: EntityStats[] = [
  { name: "姜烬",     appearances: 316, degree: 257, firstChapter: 1,   lastChapter: 364, networkFirstChapter: 1 },
  { name: "喻天伦",   appearances: 125, degree: 70,  firstChapter: 88,  lastChapter: 360, networkFirstChapter: 1 },
  { name: "丧钟",     appearances: 102, degree: 35,  firstChapter: 10,  lastChapter: 364, networkFirstChapter: 1 },
  { name: "敲门鬼",   appearances: 12,  degree: 12,  firstChapter: 26,  lastChapter: 357, networkFirstChapter: 1 },
  { name: "山村贞子", appearances: 18,  degree: 8,   firstChapter: 275, lastChapter: 349, networkFirstChapter: 1 },
  { name: "浅川玲子", appearances: 17,  degree: 17,  firstChapter: 337, lastChapter: 364, networkFirstChapter: 1 },
  { name: "燕赤霞",   appearances: 4,   degree: 10,  firstChapter: 217, lastChapter: 231, networkFirstChapter: 1 },
  { name: "集中路人", appearances: 12,  degree: 12,  firstChapter: 100, lastChapter: 110, networkFirstChapter: 100 },
  { name: "背景路人", appearances: 1,   degree: 0,   firstChapter: 50,  lastChapter: 50,  networkFirstChapter: 50 },
];
const weigh = () => new Map(computePlotWeights(BOOK, 364).map((w) => [w.name, w]));

describe("对数刻度", () => {
  it("主角满分 —— 两个维度都是全书最高", () => {
    expect(weigh().get("姜烬")!.plotWeight).toBe(100);
  });

  it("长尾不再被压进个位数 —— 这是换刻度的原因", () => {
    /*
     * 出场次数是幂律分布（中位数 1、p90 是 7、最高 316）。线性除以最大值
     * 等于拿主角当尺子：18 次出场的整卷大反派只有 6 分，和只出现一次的
     * 背景道具没区别，这个刻度没有分辨力。
     */
    const w = weigh();
    expect(18 / 316 * 100).toBeLessThan(7);                    // 旧算法：6 分
    expect(w.get("山村贞子")!.plotWeight).toBeGreaterThan(40);  // 新算法
    // 但仍然明显低于主角与主要配角，刻度没有塌成一片。
    expect(w.get("山村贞子")!.plotWeight).toBeLessThan(w.get("丧钟")!.plotWeight);
  });

  it("权重全部落在 1~100", () => {
    for (const w of computePlotWeights(BOOK, 364)) {
      expect(w.plotWeight, w.name).toBeGreaterThanOrEqual(1);
      expect(w.plotWeight, w.name).toBeLessThanOrEqual(100);
    }
  });
});

describe("幕后型被影响力提上来", () => {
  it("出场 4 次但有 10 条边、第 217 章才登场 —— 影响力显著高于戏份", () => {
    const e = weigh().get("燕赤霞")!;
    expect(e.influenceScore).toBeGreaterThan(e.screenScore + 15);
    expect(e.plotWeight).toBe(e.influenceScore);   // 取高者
  });

  it("取 max 不是平均 —— 平均会把幕后者埋进中等角色堆里", () => {
    const e = weigh().get("浅川玲子")!;
    const avg = Math.round((e.screenScore + e.influenceScore) / 2);
    expect(e.plotWeight).toBe(Math.max(e.screenScore, e.influenceScore));
    expect(e.plotWeight).toBeGreaterThan(avg);
  });

  it("主角不受滞后系数影响 —— 他和他的关系网同时开始", () => {
    const e = weigh().get("姜烬")!;
    expect(e.screenScore).toBe(100);
    expect(e.influenceScore).toBe(100);
  });

  it("没有关系网的路人不会因为登场晚被提权 —— 滞后是放大器不是判据", () => {
    const e = weigh().get("背景路人")!;
    expect(e.degree).toBe(0);
    expect(e.influenceScore).toBe(1);
    expect(e.plotWeight).toBe(e.screenScore);
  });
});

describe("贯穿全书的被戏份维度提上来", () => {
  it("同样出场 12 次：贯穿 26→357 的，明显高于集中在 100→110 的", () => {
    /*
     * 出场次数一模一样，差别只在跨度。「敲门鬼」从第 26 章一直到第 357 章
     * 反复出现，是贯穿全书的存在；「集中路人」只活在某一个小段落里。
     * 只看次数这两个完全一样，那个刻度就丢了一半信息。
     */
    const w = weigh();
    expect(w.get("敲门鬼")!.appearances).toBe(w.get("集中路人")!.appearances);
    expect(w.get("敲门鬼")!.screenScore).toBeGreaterThan(w.get("集中路人")!.screenScore);
  });

  it("贯穿度是放大器不是判据 —— 没戏份的东西跨度再大也上不来", () => {
    // 只在第 1 章和最后一章各出现一次的东西，跨度是满的，但它不重要。
    const [thin] = computePlotWeights(
      [{ name: "首尾各一次", appearances: 2, degree: 0, firstChapter: 1, lastChapter: 364, networkFirstChapter: 1 },
       ...BOOK], 364);
    expect(thin!.screenScore).toBeLessThan(40);
  });
});

describe("边界", () => {
  it("空输入不炸", () => expect(computePlotWeights([], 364)).toEqual([]));
  it("全书章数未知（0）时不除零", () => {
    expect(computePlotWeights(BOOK, 0).every((w) => w.plotWeight >= 1)).toBe(true);
  });
  it("所有实体出场次数都是 0 时不除零", () => {
    const flat = BOOK.map((e) => ({ ...e, appearances: 0, degree: 0 }));
    expect(computePlotWeights(flat, 364).every((w) => w.plotWeight === 1)).toBe(true);
  });
});


// All hosts consume the same public weight policy, including the model boundary.
import * as coreWeights from "@skoob/core";
describe("公共权重组件", () => {
  it("公共 API 与拆书入口使用同一个计算函数", () => {
    expect((coreWeights as any).computePlotWeights).toBe(computePlotWeights);
  });
  it("79 不放行、80 放行，无效值不能成为模型调用资格", () => {
    const eligible = (coreWeights as any).canAnalyzeEntityProfile;
    expect(eligible).toBeTypeOf("function");
    for (const weight of [0, 79, 79.9, undefined, null, NaN, Infinity, 101]) expect(eligible(weight)).toBe(false);
    expect(eligible(80)).toBe(true);
    expect(eligible(100)).toBe(true);
  });
});


it("幕后角色有长期影响证据和广泛关系时，少出场也能进入核心档案",()=>{
  const values=computePlotWeights([
    {name:"主角",appearances:800,degree:100,firstChapter:1,lastChapter:1000,networkFirstChapter:1},
    {name:"幕后布局者",appearances:5,degree:70,firstChapter:900,lastChapter:1000,networkFirstChapter:1},
    {name:"后期路人",appearances:5,degree:2,firstChapter:900,lastChapter:1000,networkFirstChapter:900},
  ],1000);
  expect(values[1]!.plotWeight).toBeGreaterThanOrEqual(80);
  expect(values[1]!.influenceScore).toBeGreaterThan(values[1]!.screenScore);
  expect(values[2]!.plotWeight).toBeLessThan(80);
});

it("相同出场和关系广度，已证实影响延续到末章者权重更高",()=>{
  const values=computePlotWeights([
    {name:"参照主角",appearances:800,degree:100,firstChapter:1,lastChapter:1000,networkFirstChapter:1},
    {name:"短期幕后",appearances:2,degree:30,firstChapter:100,lastChapter:101,networkFirstChapter:1,influenceLastChapter:101},
    {name:"长期幕后",appearances:2,degree:30,firstChapter:100,lastChapter:101,networkFirstChapter:1,influenceLastChapter:1000},
  ],1000);
  expect(values[2]!.plotWeight).toBeGreaterThan(values[1]!.plotWeight);
});
