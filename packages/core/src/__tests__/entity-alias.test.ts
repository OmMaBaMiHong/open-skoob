/**
 * 别名归并测试。
 *
 * 这里的错误是**不可逆**的——把两个不同角色合成一个，出场边和档案就再也分不开了。
 * 所以安全闸（类型一致、不成链、名字必须真实存在）要盯死。
 */
import { describe, it, expect } from "vitest";
import {
  planAliasMerges, pickCanonical, mergeProfileFields, recallAliasGroups,
  type AliasCandidate,
} from "../tianwang/entity-alias.js";

function ent(name: string, extra: Partial<AliasCandidate> = {}): AliasCandidate {
  return { name, type: "Character", appearanceCount: 1, firstChapter: 1, plotWeight: 0, ...extra };
}

describe("归并计划", () => {
  it("把别名并进出场最多的那个——它才是正文里的主要称呼", () => {
    const { plans } = planAliasMerges(
      [
        ent("朱慈", { appearanceCount: 40, firstChapter: 3 }),
        ent("朱慈烺", { appearanceCount: 25, firstChapter: 8 }),
        ent("太子", { appearanceCount: 15, firstChapter: 5 }),
      ],
      [{ names: ["朱慈", "朱慈烺", "太子"] }],
    );

    expect(plans).toHaveLength(1);
    expect(plans[0]!.canonical).toBe("朱慈");
    expect(plans[0]!.aliases.sort()).toEqual(["太子", "朱慈烺"]);
  });

  it("出场次数求和——摊薄的权重要还回来", () => {
    const { plans } = planAliasMerges(
      [ent("朱慈", { appearanceCount: 40 }), ent("太子", { appearanceCount: 15 })],
      [{ names: ["朱慈", "太子"] }],
    );
    expect(plans[0]!.mergedAppearanceCount).toBe(55);
  });

  it("首次登场取最小——别名可能比本体先出现", () => {
    const { plans } = planAliasMerges(
      [
        ent("朱慈", { appearanceCount: 40, firstChapter: 8 }),
        ent("太子", { appearanceCount: 15, firstChapter: 3 }),
      ],
      [{ names: ["朱慈", "太子"] }],
    );
    expect(plans[0]!.mergedFirstChapter).toBe(3);
  });

  it("全都没有首次登场时是 null，不是 0", () => {
    const { plans } = planAliasMerges(
      [ent("A", { firstChapter: null }), ent("B", { firstChapter: null })],
      [{ names: ["A", "B"] }],
    );
    expect(plans[0]!.mergedFirstChapter).toBeNull();
  });
});

describe("安全闸", () => {
  it("类型不一致不合并——角色并进地点是不可逆的数据损坏", () => {
    const { plans, rejected } = planAliasMerges(
      [ent("贾府", { type: "Location" }), ent("朱慈", { type: "Character" })],
      [{ names: ["贾府", "朱慈"] }],
    );
    expect(plans).toHaveLength(0);
    expect(rejected[0]!.why).toContain("类型不一致");
  });

  it("图谱里不存在的名字剔掉", () => {
    const { plans } = planAliasMerges(
      [ent("朱慈", { appearanceCount: 40 }), ent("太子", { appearanceCount: 15 })],
      [{ names: ["朱慈", "太子", "根本没这个人"] }],
    );
    expect(plans[0]!.aliases).toEqual(["太子"]);
  });

  it("剔完不足两个就不合并，并且记下原因", () => {
    const { plans, rejected } = planAliasMerges(
      [ent("朱慈")],
      [{ names: ["朱慈", "虚构甲"] }],
    );
    expect(plans).toHaveLength(0);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.why).toContain("不足两个");
  });

  it("不接受链式合并——代表会指向已经被并掉的节点", () => {
    const { plans, rejected } = planAliasMerges(
      [ent("A", { appearanceCount: 3 }), ent("B", { appearanceCount: 2 }), ent("C", { appearanceCount: 1 })],
      [{ names: ["A", "B"] }, { names: ["B", "C"] }],
    );
    expect(plans).toHaveLength(1);
    expect(plans[0]!.canonical).toBe("A");
    expect(rejected[0]!.why).toContain("已参与过其他归并");
  });

  it("空提议不炸", () => {
    expect(planAliasMerges([ent("A")], []).plans).toEqual([]);
  });

  it("拒绝的都要有记录——静默丢弃等于骗自己", () => {
    const { rejected } = planAliasMerges(
      [ent("A", { type: "Character" }), ent("B", { type: "Location" })],
      [{ names: ["A", "B"] }, { names: ["不存在"] }],
    );
    expect(rejected).toHaveLength(2);
    for (const r of rejected) expect(r.why).toBeTruthy();
  });
});

describe("选代表", () => {
  it("出场压倒一切，名字长短不作数", () => {
    expect(pickCanonical([
      ent("朱慈烺殿下", { appearanceCount: 2 }),
      ent("朱慈", { appearanceCount: 90 }),
    ])).toBe("朱慈");
  });

  it("出场打平时才听模型的建议", () => {
    expect(pickCanonical(
      [ent("甲", { appearanceCount: 5 }), ent("乙", { appearanceCount: 5 })],
      "乙",
    )).toBe("乙");
  });

  it("完全打平且模型没建议时结果稳定，不随输入顺序变", () => {
    const a = pickCanonical([ent("甲"), ent("乙")]);
    const b = pickCanonical([ent("乙"), ent("甲")]);
    expect(a).toBe(b);
  });
});

describe("档案字段合并", () => {
  const FIELDS = ["persona", "goal", "growth"];

  it("本体缺的字段从别名补上——别名节点上可能有独有信息", () => {
    const out = mergeProfileFields(
      { persona: "隐忍", goal: "", growth: "" },
      [{ goal: "重掌权柄", growth: "从被拿捏到执掌全局" }],
      FIELDS,
    );
    expect(out).toEqual({ goal: "重掌权柄", growth: "从被拿捏到执掌全局" });
  });

  it("本体已有的字段不动——它出场多，档案更可信", () => {
    const out = mergeProfileFields(
      { persona: "隐忍" },
      [{ persona: "暴躁" }],
      FIELDS,
    );
    expect(out.persona).toBeUndefined();
  });

  it("空白串算没有", () => {
    const out = mergeProfileFields({ goal: "   " }, [{ goal: "重掌权柄" }], FIELDS);
    expect(out.goal).toBe("重掌权柄");
  });

  it("多个别名取第一个有值的", () => {
    const out = mergeProfileFields({}, [{ goal: "" }, { goal: "甲" }, { goal: "乙" }], FIELDS);
    expect(out.goal).toBe("甲");
  });
});

/**
 * 模型输出形状容错 —— 实测栽过：MD 写着「只返回 JSON 数组」，
 * 模型还是裹了一层对象，整个别名归并被静默跳过，主角继续是碎的。
 */
describe("别名判定的返回形状容错", () => {
  const unwrap = (value: unknown): unknown => {
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object") {
      const first = Object.values(value as Record<string, unknown>).find(Array.isArray);
      if (first) return first;
    }
    return value;
  };

  it("裸数组原样通过", () => {
    const v = [{ names: ["甲", "乙"] }];
    expect(unwrap(v)).toBe(v);
  });

  it("被任意键包裹的数组要拆出来（groups / aliasGroups / result…）", () => {
    for (const key of ["groups", "aliasGroups", "result", "data"]) {
      const inner = [{ names: ["甲", "乙"] }];
      expect(unwrap({ [key]: inner })).toBe(inner);
    }
  });

  it("确实没有数组时原样返回，让 zod 去报真实错误", () => {
    const v = { message: "没有可合并的" };
    expect(unwrap(v)).toBe(v);
  });
});

/**
 * 单元素组不该废掉整批 —— 实测：模型回了一个只含 1 个名字的组，
 * `.min(2)` 拒掉**整个数组**，整轮别名归并被跳过，主角继续是碎的。
 */
describe("别名组的逐条打捞", () => {
  const salvage = (groups: ReadonlyArray<{ names: string[] }>) =>
    groups.filter((g) => g.names.length >= 2);

  it("单元素组过滤掉，其余照用——「无可归并」本来就是正常表达", () => {
    const out = salvage([
      { names: ["朱慈"] },
      { names: ["史湘云", "湘云"] },
      { names: [] },
      { names: ["贾宝玉", "宝玉", "怡红公子"] },
    ]);
    expect(out.map((g) => g.names.length)).toEqual([2, 3]);
  });

  it("全是单元素时返回空数组，不抛——那只是这本书没有别名", () => {
    expect(salvage([{ names: ["甲"] }, { names: ["乙"] }])).toEqual([]);
  });
});

describe("别名候选召回", () => {
  it("recalls rare traditional/simplified spellings beyond the old top 200 without chapter overlap", () => {
    const candidates = [...Array.from({ length: 205 }, (_, i) => ent(`角色${i}`, { appearanceCount: 30 })),
      ent("老残"), ent("老殘"), ent("黄人瑞"), ent("黃人瑞"), ent("庄宫保"), ent("莊宮保")];
    const groups = recallAliasGroups(candidates, new Map([["老残", new Set([1])], ["老殘", new Set([20])]]));
    expect(groups).toEqual([["老残", "老殘"], ["黄人瑞", "黃人瑞"], ["庄宫保", "莊宮保"]]);
    expect(planAliasMerges(candidates, []).plans).toEqual([]);
  });
  it("retains original names and separate types, without using book-title edition stripping", () => {
    const groups = recallAliasGroups([ent("精校"), ent("精校版"), ent("長安"), ent("长安", { type: "Location" })], new Map());
    expect(groups).toEqual([]);
  });
  it("keeps spelling pairs together even across semantic batches", () => {
    const candidates = [ent("老残"), ...Array.from({ length: 15 }, (_, i) => ent(`角色${i}`)), ent("老殘")];
    const groups = recallAliasGroups(candidates, new Map(candidates.map(c => [c.name, new Set([1, 2])])));
    expect(groups).toContainEqual(["老残", "老殘"]);
  });
});
