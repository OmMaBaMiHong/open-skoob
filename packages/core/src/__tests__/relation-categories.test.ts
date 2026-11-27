import { describe, expect, it } from "vitest";
import { RELATION_CATEGORIES, isRelationCategory, RELATED_TO } from "../tianwang/relation-categories.js";
import { classifyRelationTerm, relationLexicon } from "../tianwang/relation-lexicon.js";
import { governRelationObservations } from "../tianwang/relation-governance.js";
import { RELATION_TYPE_NAME_RE } from "../tianwang/vocabulary.js";

const cls = (term: string) => {
  const c = classifyRelationTerm({ kind: term, label: term });
  return c?.nature === "event" ? "EVENT" : c?.code;
};

describe("固定关系类别", () => {
  it("编码都能安全拼进 Cypher，且只认英文编码", () => {
    for (const c of RELATION_CATEGORIES) expect(RELATION_TYPE_NAME_RE.test(c.code), c.code).toBe(true);
    expect(isRelationCategory("MENTORS")).toBe(true);
    expect(isRelationCategory("师徒")).toBe(false);
    expect(isRelationCategory("DEFEATS")).toBe(false);
  });
});

describe("关系词库（词林/知网/亲属称谓/种子融合）", () => {
  it("随包发布，规模与版本可见", () => {
    const lexicon = relationLexicon();
    expect(lexicon.version).not.toBe("empty");
    expect(Object.keys(lexicon.entries).length).toBeGreaterThan(5000);
  });

  it.each([
    ["结盟", "ALLIED_WITH"], ["同盟", "ALLIED_WITH"], ["缔盟", "ALLIED_WITH"],
    ["道侣", "LOVES"], ["师尊", "MENTORS"], ["师兄", "FELLOW_OF"], ["宗主", "MEMBER_OF"],
    ["主上", "SUBORDINATE_TO"], ["契约兽", "SUBORDINATE_TO"], ["仇人", "HOSTILE_TO"], ["堂舅", "KIN_OF"],
    ["隶属", "MEMBER_OF"], ["本命法宝", "OWNS"], ["隐居", "LOCATED_IN"],
  ])("「%s」→ %s", (term, expected) => {
    expect(cls(term)).toBe(expected);
  });

  it.each(["询问", "提及", "前往", "击杀", "拍得", "病故", "查阅", "使用", "帮助", "救治", "下令斩杀"])(
    "一次性动作「%s」是事件，不是关系类型", (term) => {
      expect(cls(term)).toBe("EVENT");
    });

  it("「帮助」不并进结盟：它是事件", () => {
    expect(cls("帮助")).not.toBe("ALLIED_WITH");
  });

  it("模型声明的事件优先于词库", () => {
    expect(classifyRelationTerm({ kind: "", label: "结盟", nature: "event" })?.nature).toBe("event");
  });

  it("「关联」这类空壳词不硬塞类别，交给近邻/兜底", () => {
    expect(classifyRelationTerm({ kind: "关联", label: "关联" })).toBeUndefined();
  });
});

describe("观察 → 规范边", () => {
  const rel = (o: Record<string, unknown>) => ({ source: "药老", target: "萧炎", kind: "", summary: "", ...o });

  it("同义原词按类别合并成一条边，原词都留着", () => {
    const { relations } = governRelationObservations([
      rel({ kind: "MENTORS", label: "师父", summary: "收徒" }),
      rel({ kind: "师徒", label: "师徒", summary: "传授焚诀" }),
    ]);
    expect(relations).toHaveLength(1);
    expect(relations[0]).toMatchObject({ kind: "MENTORS", rawKinds: ["师父", "师徒"] });
  });

  it("事件挂在这对实体的关系边上当事实，不成类型", () => {
    const { relations, events } = governRelationObservations([
      rel({ kind: "MENTORS", label: "师父", summary: "收徒" }),
      rel({ nature: "event", label: "救下", summary: "药老救下萧炎", evidenceRanges: [{ start: 12, end: 12 }] }),
    ]);
    expect(events).toBe(1);
    expect(relations).toHaveLength(1);
    expect(relations[0]!.facts.some((f) => f.nature === "event" && f.rawKind === "救下")).toBe(true);
    expect(relations[0]!.rawKinds).toEqual(["师父"]);
  });

  it("只有事件的一对实体落「其他关联」边，互动不丢", () => {
    const { relations } = governRelationObservations([
      { source: "萧炎", target: "纳兰嫣然", kind: "", nature: "event" as const, label: "退婚", summary: "登门退婚" },
    ]);
    expect(relations).toHaveLength(1);
    expect(relations[0]!.kind).toBe(RELATED_TO);
  });

  it("对称类别端点排序去重；立场按多数", () => {
    const { relations } = governRelationObservations([
      { source: "甲", target: "乙", kind: "HOSTILE_TO", polarity: "hostile" },
      { source: "乙", target: "甲", kind: "HOSTILE_TO", polarity: "hostile" },
      { source: "乙", target: "甲", kind: "HOSTILE_TO", polarity: "neutral" },
    ]);
    expect(relations).toHaveLength(1);
    expect(relations[0]!.polarity).toBe("hostile");
  });

  it("认不出的进 pending，由调用方决定（近邻或其他关联）", () => {
    const { pending, relations } = governRelationObservations([rel({ kind: "关联", label: "关联" })]);
    expect(relations).toHaveLength(0);
    expect(pending).toHaveLength(1);
  });

  it("否定与传闻不成边", () => {
    const { relations, unasserted } = governRelationObservations([rel({ kind: "MENTORS", assertion: "negated" })]);
    expect(relations).toHaveLength(0);
    expect(unasserted).toHaveLength(1);
  });
});
