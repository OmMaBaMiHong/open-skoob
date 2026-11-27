import { describe, expect, it } from "vitest";
import { diffCurrentFacts, factTripleKey, planFactSync } from "./fact-sync.js";
import type { Fact } from "./narrative-memory.js";
import type { DecisionQuestion, MemoryDecisionPort } from "./decisions/port.js";

const f = (id: number | undefined, subject: string, predicate: string, object: string, from = 1): Fact => ({
  ...(id === undefined ? {} : { id }), subject, predicate, object, validFromChapter: from, validUntilChapter: null, sourceChapter: from,
});

function port(answer: (questionId: string) => number, calls: string[] = []): MemoryDecisionPort {
  return {
    async evaluate(operation: string, _state: unknown, questions: readonly DecisionQuestion[]) {
      calls.push(operation);
      return { model: "t", probabilities: Object.fromEntries(questions.map(q => [q.id, answer(q.id)])) };
    },
  };
}

describe("diffCurrentFacts", () => {
  it("三元组相同 → NOOP；改值 → 旧行失效(authority_changed)+新值插入；消失 → 失效(authority_removed)", async () => {
    const previous = [f(1, "林晚", "位置", "京城"), f(2, "林晚", "伤势", "重伤"), f(3, "沈青", "职位", "北门守将")];
    const incoming = [f(undefined, "林晚", "位置", "京城"), f(undefined, "林晚", "伤势", "痊愈", 10)];
    const plan = await planFactSync(previous, incoming, 10);
    expect(plan.unchanged).toBe(1);
    expect(plan.inserts.map(fact => fact.object)).toEqual(["痊愈"]);
    expect(plan.invalidations).toEqual([
      { id: 2, untilChapter: 10, reason: "authority_changed" },
      { id: 3, untilChapter: 10, reason: "authority_removed" },
    ]);
    expect(plan.decision).toBe("off");
  });

  it("投影里同三元组的重复行只保留一条，其余失效（不删）", () => {
    const diff = diffCurrentFacts([f(1, "a", "p", "o"), f(2, "a", "p", "o")], [f(undefined, "a", "p", "o")]);
    expect(diff.unchanged.map(fact => fact.id)).toEqual([1]);
    expect(diff.removed.map(fact => fact.id)).toEqual([2]);
    expect(diff.added).toHaveLength(0);
  });

  it("首次同步（投影为空）全量插入且零判定调用", async () => {
    const calls: string[] = [];
    const plan = await planFactSync([], [f(undefined, "a", "p", "o")], 3, { decisionPort: port(() => 0.9, calls) });
    expect(plan.inserts).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });
});

describe("planFactSync 判定生效", () => {
  const previous = [f(11, "林晚", "位置", "京城"), f(12, "林晚", "身份", "账房先生")];

  it("冗余 → 跳过插入并进入抑制台账；判过时 → 给候选旧行打戳", async () => {
    const incoming = [
      f(undefined, "林晚", "位置", "京城"),
      f(undefined, "林晚", "身份", "账房先生"),
      f(undefined, "林晚", "职务", "账房", 10),
      f(undefined, "林晚", "行踪", "离开京城", 10),
    ];
    // 第 0 条新事实（职务=账房）冗余；第 1 条新事实（行踪）使「位置=京城」过时。
    const answer = (id: string) => {
      if (id.startsWith("f0_") && id.endsWith("redundant")) return 0.95;
      if (id.startsWith("f1_c0_") && id.endsWith("obsolete")) return 0.95;
      return 0.05;
    };
    const plan = await planFactSync(previous, incoming, 10, { decisionPort: port(answer) });
    expect(plan.skippedRedundant.map(fact => fact.object)).toEqual(["账房"]);
    expect(plan.inserts.map(fact => fact.object)).toEqual(["离开京城"]);
    expect(plan.invalidations).toEqual([{ id: 11, untilChapter: 10, reason: "judged_obsolete" }]);
    expect(plan.newlySuppressed.sort()).toEqual([
      factTripleKey({ subject: "林晚", predicate: "位置", object: "京城" }),
      factTripleKey({ subject: "林晚", predicate: "职务", object: "账房" }),
    ].sort());
    expect(plan.decision).toBe("ok");
  });

  it("被抑制的权威三元组在下次同步视为 NOOP，不再重插/重判", async () => {
    const calls: string[] = [];
    const suppressed = new Set([factTripleKey({ subject: "林晚", predicate: "职务", object: "账房" })]);
    const plan = await planFactSync(previous, [...previous, f(undefined, "林晚", "职务", "账房")], 11,
      { decisionPort: port(() => 0.05, calls), suppressed });
    expect(plan.inserts).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("矛盾只记账，新事实照常写入，不打戳", async () => {
    const plan = await planFactSync(previous, [previous[1]!, f(undefined, "林晚", "位置", "城南", 10)], 10,
      { decisionPort: port(id => id.endsWith("contradiction") ? 0.95 : 0.05) });
    expect(plan.contradictions).toHaveLength(1);
    expect(plan.inserts.map(fact => fact.object)).toEqual(["城南"]);
    // 「位置=京城」由权威改值失效，不是判定打戳
    expect(plan.invalidations).toEqual([{ id: 11, untilChapter: 10, reason: "authority_changed" }]);
  });

  it("决策口不可用：显式标注 unavailable，按权威照常写入", async () => {
    const unavailable: MemoryDecisionPort = { async evaluate() { return null; } };
    const plan = await planFactSync(previous, [...previous, f(undefined, "林晚", "职务", "账房")], 10, { decisionPort: unavailable });
    expect(plan.decision).toBe("unavailable");
    expect(plan.unjudged).toBe(1);
    expect(plan.inserts).toHaveLength(1);
  });
});
