/**
 * 循环判定测试。
 *
 * 要证明的是「切得有道理且说得出理由」，不是「切了几刀」。所以每条断言都盯着
 * 边界落在哪一章、以及给出的理由对不对——理由错了等于没有可解释性，
 * 用户看到「第 8 章切」也不知道该不该信。
 */
import { describe, it, expect } from "vitest";
import {
  createGenericCycleStrategy, segmentCycles, getCycleStrategy, registerCycleStrategy,
  DEFAULT_MAX_CYCLE, resolveCycleBudget,
  type ChapterSignal,
} from "../tianwang/cycle-strategy.js";

const strategy = createGenericCycleStrategy();

/** 造一段平淡的章：同一批人、同一地点、情绪平。 */
function flat(from: number, to: number, cast = ["朱慈", "林黛玉"], place = "贾府"): ChapterSignal[] {
  const out: ChapterSignal[] = [];
  for (let n = from; n <= to; n += 1) {
    out.push({ number: n, cast, intensity: 4, climax: "none", place });
  }
  return out;
}

describe("通用策略的信号", () => {
  it("阵容大换血给高分", () => {
    const chapters: ChapterSignal[] = [
      { number: 1, cast: ["朱慈", "林黛玉"], intensity: 4, climax: "none" },
      { number: 2, cast: ["努尔哈赤", "皇太极"], intensity: 4, climax: "none" },
    ];
    const [s] = strategy.score({ chapters });
    expect(s!.reasons.some((r) => r.signal === "阵容更替")).toBe(true);
    expect(s!.score).toBeGreaterThan(2);
  });

  it("阵容基本不变时不给分", () => {
    const chapters: ChapterSignal[] = [
      { number: 1, cast: ["朱慈", "林黛玉", "薛宝钗"], intensity: 4, climax: "none" },
      { number: 2, cast: ["朱慈", "林黛玉"], intensity: 4, climax: "none" },
    ];
    const [s] = strategy.score({ chapters });
    expect(s!.reasons.some((r) => r.signal === "阵容更替")).toBe(false);
  });

  it("情绪断崖：高峰之后陡降才算，一路平不算", () => {
    const cliff = strategy.score({
      chapters: [
        { number: 1, cast: ["A"], intensity: 9, climax: "none" },
        { number: 2, cast: ["A"], intensity: 3, climax: "none" },
      ],
    });
    expect(cliff[0]!.reasons.some((r) => r.signal === "情绪断崖")).toBe(true);

    const gentle = strategy.score({
      chapters: [
        { number: 1, cast: ["A"], intensity: 4, climax: "none" },
        { number: 2, cast: ["A"], intensity: 3, climax: "none" },
      ],
    });
    expect(gentle[0]!.reasons.some((r) => r.signal === "情绪断崖")).toBe(false);
  });

  it("大爽点的权重明显高于中爽点——它是卷级信号", () => {
    const mk = (climax: ChapterSignal["climax"]) => strategy.score({
      chapters: [
        { number: 1, cast: ["A"], intensity: 5, climax },
        { number: 2, cast: ["A"], intensity: 5, climax: "none" },
      ],
    })[0]!.score;
    expect(mk("large")).toBeGreaterThan(mk("medium"));
    expect(mk("medium")).toBeGreaterThan(mk("none"));
  });

  it("没打情绪分时该信号自然失效，不会乱切", () => {
    const chapters: ChapterSignal[] = [
      { number: 1, cast: ["A"], intensity: 0, climax: "none" },
      { number: 2, cast: ["A"], intensity: 0, climax: "none" },
    ];
    const [s] = strategy.score({ chapters });
    expect(s!.score).toBe(0);
    expect(s!.reasons).toHaveLength(0);
  });

  it("场景迁移与时间跳跃各自计分", () => {
    const [s] = strategy.score({
      chapters: [
        { number: 1, cast: ["A"], intensity: 4, climax: "none", place: "贾府" },
        { number: 2, cast: ["A"], intensity: 4, climax: "none", place: "京师", timeJump: true },
      ],
    });
    expect(s!.reasons.map((r) => r.signal)).toEqual(
      expect.arrayContaining(["场景迁移", "时间跳跃"]),
    );
  });

  it("伏笔集中回收才算——回收 1 条不算集中", () => {
    const one = strategy.score({
      chapters: [
        { number: 1, cast: ["A"], intensity: 4, climax: "none", foreshadowPaid: 1 },
        { number: 2, cast: ["A"], intensity: 4, climax: "none" },
      ],
    });
    expect(one[0]!.reasons.some((r) => r.signal === "伏笔回收")).toBe(false);

    const many = strategy.score({
      chapters: [
        { number: 1, cast: ["A"], intensity: 4, climax: "none", foreshadowPaid: 3 },
        { number: 2, cast: ["A"], intensity: 4, climax: "none" },
      ],
    });
    expect(many[0]!.reasons.some((r) => r.signal === "伏笔回收")).toBe(true);
  });
});

describe("切分", () => {
  it("在信号最强处切，并说得出理由", () => {
    const chapters: ChapterSignal[] = [
      ...flat(1, 5),
      // 第 6 章：中爽点 + 情绪高峰
      { number: 6, cast: ["朱慈", "林黛玉"], intensity: 9, climax: "medium", place: "贾府" },
      // 第 7 章起换人换地，情绪回落
      ...flat(7, 12, ["努尔哈赤", "皇太极"], "关外"),
    ];
    const spans = segmentCycles(strategy.score({ chapters }), { chapters });

    expect(spans[0]!.start).toBe(1);
    expect(spans[0]!.end).toBe(6);
    // 理由要能直接说给用户听
    expect(spans[0]!.boundaryReason).toContain("中爽点");
  });

  it("不切出短于下限的循环", () => {
    const chapters: ChapterSignal[] = [
      { number: 1, cast: ["A"], intensity: 9, climax: "large" },  // 第 1 章就是强信号
      ...flat(2, 10),
    ];
    const spans = segmentCycles(strategy.score({ chapters }), { chapters, minLength: 3 });
    for (const s of spans) expect(s.end - s.start + 1).toBeGreaterThanOrEqual(3);
  });

  it("长时间无信号时按上限强切，并**说明是强切的**", () => {
    // 一路平：没有任何边界特征
    const chapters = flat(1, 40);
    const spans = segmentCycles(strategy.score({ chapters }), { chapters });

    expect(spans.length).toBeGreaterThan(1);
    // 强切必须留痕：否则用户分不清是书平铺直叙还是我们没抓到信号
    expect(spans[0]!.boundaryReason).toContain("强制切分");
    for (const s of spans) expect(s.end - s.start + 1).toBeLessThanOrEqual(DEFAULT_MAX_CYCLE);
  });

  it("覆盖全书：不漏章、不重叠", () => {
    const chapters: ChapterSignal[] = [
      ...flat(1, 4),
      { number: 5, cast: ["A"], intensity: 9, climax: "medium" },
      ...flat(6, 9, ["B"]),
      { number: 10, cast: ["B"], intensity: 8, climax: "large" },
      ...flat(11, 17, ["C"]),
    ];
    const spans = segmentCycles(strategy.score({ chapters }), { chapters });

    expect(spans[0]!.start).toBe(1);
    expect(spans[spans.length - 1]!.end).toBe(17);
    for (let i = 1; i < spans.length; i += 1) {
      expect(spans[i]!.start).toBe(spans[i - 1]!.end + 1);
    }
  });

  it("尾巴太短就并进上一个循环，不单独成段", () => {
    const chapters: ChapterSignal[] = [
      ...flat(1, 5),
      { number: 6, cast: ["A"], intensity: 9, climax: "medium" },
      ...flat(7, 8),   // 只剩 2 章，短于下限
    ];
    const spans = segmentCycles(strategy.score({ chapters }), { chapters, minLength: 3 });
    expect(spans[spans.length - 1]!.end).toBe(8);
    for (const s of spans) expect(s.end - s.start + 1).toBeGreaterThanOrEqual(3);
  });

  it("空输入不炸", () => {
    expect(segmentCycles([], { chapters: [] })).toEqual([]);
  });
});

describe("策略注册表", () => {
  it("默认给通用策略", () => {
    expect(getCycleStrategy().id).toBe("generic");
    expect(getCycleStrategy("查无此策略").id).toBe("generic");
  });

  it("能挂流派专用策略——不同书的循环逻辑本来就不一样", () => {
    registerCycleStrategy({
      id: "test-dungeon", label: "副本流", suitedFor: "无限流：副本进出即硬边界",
      score: ({ chapters }) => chapters.slice(0, -1).map((c) => ({
        after: c.number, score: c.place?.startsWith("副本") ? 99 : 0,
        reasons: [{ signal: "副本切换", weight: 99, note: "进出副本是硬边界" }],
      })),
    });
    expect(getCycleStrategy("test-dungeon").id).toBe("test-dungeon");
    expect(getCycleStrategy("test-dungeon").suitedFor).toContain("无限流");
  });
});

/*
 * 这一组盯的是把《神秘复苏》拆成 420 个「循环」的那个回归。
 *
 * 根因是循环长度写死为 3~15 章、显著性阈值写死为 2 分：网文一章换一批配角，
 * castTurnover 常年在 0.6~0.8，乘 3.0 的权重就有 1.8~2.4，「超过 2 分」几乎每条缝
 * 都过得去——阈值形同虚设，切点实际由下限决定，于是 1605 章切出 420 段、
 * 平均 3.8 章一个。3 章的区间没有起承转合，收口时却要逐项填 11 个故事字段，
 * 模型只能写空话；成本上它还带出 420 次循环收口 + 253 次分层归并。
 */
describe("循环粒度随书长自适应", () => {
  /** 每章换一批配角——网文的常态，也正是旧阈值失效的那种输入。 */
  const churn = (count: number): ChapterSignal[] =>
    Array.from({ length: count }, (_, i) => ({
      number: i + 1,
      cast: [`角色${i % 7}`, `角色${(i * 3) % 11}`, `角色${(i * 5) % 13}`],
      intensity: 4 + (i % 5),
      climax: i % 9 === 0 ? "medium" : "none",
      place: `地点${Math.floor(i / 17)}`,
    }));

  it("长篇不再被切成几百个三章「循环」", () => {
    const chapters = churn(1605);
    const spans = segmentCycles(strategy.score({ chapters }), { chapters });
    /* 旧实现在同样输入下切出 420 段、平均 3.8 章一段。预算把目标定在 60，
       实际会略多一些——没有显著边界的长段仍按上限强切，那是如实反映
       「这一段没有循环特征」，不该为了凑数字压下去。 */
    expect(spans.length).toBeLessThanOrEqual(100);
    const average = chapters.length / spans.length;
    expect(average).toBeGreaterThan(15);
  });

  it("短篇不受影响——下限仍然是 3 章", () => {
    const chapters = churn(20);
    const spans = segmentCycles(strategy.score({ chapters }), { chapters });
    for (const s of spans) expect(s.end - s.start + 1).toBeGreaterThanOrEqual(3);
    expect(spans.at(-1)!.end).toBe(20);
  });

  it("无论书多长都覆盖全书、不漏章不重叠", () => {
    for (const count of [12, 120, 1605]) {
      const chapters = churn(count);
      const spans = segmentCycles(strategy.score({ chapters }), { chapters });
      expect(spans[0]!.start).toBe(1);
      expect(spans.at(-1)!.end).toBe(count);
      for (let i = 1; i < spans.length; i += 1) expect(spans[i]!.start).toBe(spans[i - 1]!.end + 1);
    }
  });

  it("预算是从书长推出来的，不是写死的常量", () => {
    expect(resolveCycleBudget(20).targetCycles).toBeLessThan(resolveCycleBudget(800).targetCycles);
    // 次线性：章数涨 80 倍，循环数只能涨 20 倍。
    // 否则「循环」就退化成了「章节分组」——那不是结构，是目录。
    const small = resolveCycleBudget(20).targetCycles;
    const large = resolveCycleBudget(1600).targetCycles;
    expect(large / small).toBeLessThan((1600 / 20) / 2);
  });
});
