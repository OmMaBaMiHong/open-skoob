/**
 * 循环 → 大卷 的归并测试。
 *
 * 判据里最硬的一条是「大爽点是每卷一个的量级」——这是调研得来的经验规律，
 * 归并逻辑整个建立在它上面，所以断言要盯死它是否真的主导了切分。
 */
import { describe, it, expect } from "vitest";
import {
  groupIntoVolumes, formatChapterRange, entitiesToEvolve,
  DEFAULT_MAX_CYCLES_PER_VOLUME,
  type CycleSummary,
} from "../tianwang/cycle-hierarchy.js";

function cycle(
  id: string, start: number, end: number,
  extra: Partial<CycleSummary> = {},
): CycleSummary {
  return {
    id, title: `循环${id}`, summary: "…", goal: "…",
    chapterStart: start, chapterEnd: end, boundaryReason: "…",
    ...extra,
  };
}

describe("大地图归并", () => {
  it("大爽点收束就翻篇——它是每卷一个的量级信号", () => {
    const spans = groupIntoVolumes({
      cycles: [
        cycle("c1", 1, 10),
        cycle("c2", 11, 20, { climax: "large" }),   // 卷级爽点
        cycle("c3", 21, 30),
        cycle("c4", 31, 40),
      ],
    });

    expect(spans).toHaveLength(2);
    expect(spans[0]!.cycleIds).toEqual(["c1", "c2"]);
    expect(spans[0]!.chapterEnd).toBe(20);
    expect(spans[0]!.boundaryReason).toContain("大爽点");
  });

  it("中爽点不翻篇——那是循环级的，不是卷级的", () => {
    const spans = groupIntoVolumes({
      cycles: [
        cycle("c1", 1, 10),
        cycle("c2", 11, 20, { climax: "medium" }),
        cycle("c3", 21, 30),
      ],
    });
    expect(spans).toHaveLength(1);
  });

  it("主场景切换也算卷边界", () => {
    const spans = groupIntoVolumes({
      cycles: [
        cycle("c1", 1, 10, { place: "贾府" }),
        cycle("c2", 11, 20, { place: "贾府" }),
        cycle("c3", 21, 30, { place: "关外" }),
      ],
    });
    expect(spans[0]!.boundaryReason).toContain("主场景切换");
    expect(spans[0]!.boundaryReason).toContain("贾府 → 关外");
  });

  it("不足下限的循环数不单独成卷", () => {
    const spans = groupIntoVolumes({
      cycles: [
        cycle("c1", 1, 10, { climax: "large" }),   // 第一个就是大爽点
        cycle("c2", 11, 20),
        cycle("c3", 21, 30),
      ],
      minCycles: 2,
    });
    // c1 单独成卷会违反 minCycles，所以它必须和 c2 合并
    for (const s of spans) expect(s.cycleIds.length).toBeGreaterThanOrEqual(2);
  });

  it("没有卷边界特征时按上限强切，并说明是强切的", () => {
    const cycles = Array.from({ length: 15 }, (_, i) =>
      cycle(`c${i + 1}`, i * 10 + 1, i * 10 + 10, { place: "同一个地方" }));
    const spans = groupIntoVolumes({ cycles });

    expect(spans.length).toBeGreaterThan(1);
    expect(spans[0]!.boundaryReason).toContain("强制切分");
    for (const s of spans.slice(0, -1)) {
      expect(s.cycleIds.length).toBeLessThanOrEqual(DEFAULT_MAX_CYCLES_PER_VOLUME);
    }
  });

  it("覆盖全部循环，不漏不重", () => {
    const cycles = [
      cycle("c1", 1, 10), cycle("c2", 11, 20, { climax: "large" }),
      cycle("c3", 21, 30), cycle("c4", 31, 40, { climax: "large" }),
      cycle("c5", 41, 50), cycle("c6", 51, 60),
    ];
    const spans = groupIntoVolumes({ cycles });

    const covered = spans.flatMap((s) => s.cycleIds);
    expect(covered).toEqual(cycles.map((c) => c.id));
    expect(spans[0]!.chapterStart).toBe(1);
    expect(spans[spans.length - 1]!.chapterEnd).toBe(60);
  });

  it("尾巴太短并进上一卷", () => {
    const spans = groupIntoVolumes({
      cycles: [
        cycle("c1", 1, 10), cycle("c2", 11, 20, { climax: "large" }),
        cycle("c3", 21, 30),   // 只剩一个，短于 minCycles
      ],
      minCycles: 2,
    });
    expect(spans).toHaveLength(1);
    expect(spans[0]!.chapterEnd).toBe(30);
  });

  it("空输入不炸", () => {
    expect(groupIntoVolumes({ cycles: [] })).toEqual([]);
  });
});

describe("章节范围格式", () => {
  it("与写书侧 OutlineVolumeEntry.chapterRange 同格式", () => {
    expect(formatChapterRange(1, 80)).toBe("1-80章");
    expect(formatChapterRange(5, 5)).toBe("5章");
  });
});

describe("档案进化的调度", () => {
  it("只刷本循环真正出过场的角色", () => {
    const out = entitiesToEvolve({
      appearances: [
        { chapter: 1, names: ["朱慈", "林黛玉"] },
        { chapter: 2, names: ["朱慈"] },
        { chapter: 3, names: ["朱慈", "薛宝钗"] },
      ],
    });
    expect(out.map((e) => e.name)).toEqual(["朱慈", "林黛玉", "薛宝钗"]);
    expect(out[0]!.chapters).toEqual([1, 2, 3]);
  });

  it("出场多的排前面——预算不够时先保主要角色", () => {
    const out = entitiesToEvolve({
      appearances: [
        { chapter: 1, names: ["路人甲", "朱慈"] },
        { chapter: 2, names: ["朱慈"] },
        { chapter: 3, names: ["朱慈"] },
      ],
    });
    expect(out[0]!.name).toBe("朱慈");
  });

  it("能按出场次数过滤——只露一面的路人不必每轮进化", () => {
    const out = entitiesToEvolve({
      appearances: [
        { chapter: 1, names: ["朱慈", "路人甲"] },
        { chapter: 2, names: ["朱慈"] },
      ],
      minAppearances: 2,
    });
    expect(out.map((e) => e.name)).toEqual(["朱慈"]);
  });
});
