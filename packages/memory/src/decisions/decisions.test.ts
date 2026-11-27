import { describe, expect, it } from "vitest";
import { buildDecisionUserPrompt, validateDecisionOutcome, type DecisionQuestion } from "./port.js";
import { decideRecallContinuation } from "./recall-reassess.js";
import { judgeFactConflictsBatch, pickConflictCandidates, reportFromOutcome } from "./fact-conflict.js";
import { MEMORY_DECISION_DEFAULTS } from "./config.js";
import { factConflictQuestions, recallStoppingQuestions } from "./questions.js";
import type { Fact } from "../narrative-memory.js";

const questions: DecisionQuestion[] = [
  { id: "a", instructions: "题干A", trueCriteria: "真", falseCriteria: "假" },
  { id: "b", instructions: "题干B", trueCriteria: "真", falseCriteria: "假" },
];

describe("validateDecisionOutcome", () => {
  it("接受合法响应", () => {
    const outcome = validateDecisionOutcome({ answers: { a: 0.9, b: 0.1 }, model: "m1" }, questions);
    expect(outcome?.probabilities).toEqual({ a: 0.9, b: 0.1 });
    expect(outcome?.model).toBe("m1");
  });

  it("缺命题整体作废（缺答案不得冒充否定）", () => {
    expect(validateDecisionOutcome({ answers: { a: 0.9 } }, questions)).toBeNull();
  });

  it("多出未知命题整体作废", () => {
    expect(validateDecisionOutcome({ answers: { a: 0.9, b: 0.1, c: 0.5 } }, questions)).toBeNull();
  });

  it("概率越界/非有限值作废", () => {
    expect(validateDecisionOutcome({ answers: { a: 1.5, b: 0.1 } }, questions)).toBeNull();
    expect(validateDecisionOutcome({ answers: { a: Number.NaN, b: 0.1 } }, questions)).toBeNull();
    expect(validateDecisionOutcome({ answers: "nope" }, questions)).toBeNull();
  });
});

describe("decideRecallContinuation", () => {
  const probs = (sufficient: number, missing: number, contradiction: number, useful: number) => ({
    probabilities: {
      evidence_sufficient: sufficient,
      missing_evidence: missing,
      contradiction,
      continue_useful: useful,
    },
    model: "test",
  });

  it("证据充分即停", () => {
    const decision = decideRecallContinuation(probs(0.96, 0.05, 0.05, 0.8), 1);
    expect(decision.action).toBe("stop_sufficient");
  });

  it("再查无益即停", () => {
    const decision = decideRecallContinuation(probs(0.5, 0.5, 0.05, 0.1), 1);
    expect(decision.action).toBe("stop_unhelpful");
  });

  it("证据不足且再查有用则继续", () => {
    const decision = decideRecallContinuation(probs(0.5, 0.6, 0.05, 0.8), 1);
    expect(decision.action).toBe("continue");
  });

  it("达到轮数上限强制停", () => {
    const decision = decideRecallContinuation(probs(0.5, 0.6, 0.05, 0.8), 2);
    expect(decision.action).toBe("stop_round_limit");
  });

  it("决策口不可用返回 unavailable", () => {
    expect(decideRecallContinuation(null, 1).action).toBe("unavailable");
  });
});

describe("pickConflictCandidates", () => {
  const fact = (subject: string, object: string, sourceChapter: number): Fact => ({
    subject, predicate: "状态", object, validFromChapter: sourceChapter, validUntilChapter: null, sourceChapter,
  });
  const existing = [
    { id: 1, fact: fact("林晚", "重伤未愈", 3) },
    { id: 2, fact: fact("沈青", "镇守北门", 4) },
    { id: 3, fact: fact("林晚", "藏身城南", 9) },
  ];

  it("同主语候选优先；既不同主语又无词重合的事实不送判（邻近度只排序不构成候选）", () => {
    const picked = pickConflictCandidates(existing, fact("林晚", "伤势痊愈", 10));
    expect(picked.map(entry => entry.id)).toEqual([3, 1]);
  });
});

describe("judgeFactConflictsBatch", () => {
  const fact = (subject: string, object: string, sourceChapter = 10): Fact => ({
    subject, predicate: "状态", object, validFromChapter: sourceChapter, validUntilChapter: null, sourceChapter,
  });
  const existing = [{ id: 101, fact: fact("林晚", "重伤未愈", 3) }, { id: 202, fact: fact("沈青", "镇守北门", 4) }];
  const answerAll = (redundant = 0.1, obsolete = 0.1) => {
    const calls: { questions: number; ids: string[] }[] = [];
    const port = {
      async evaluate(_op: string, state: Record<string, unknown>, qs: readonly DecisionQuestion[]) {
        calls.push({ questions: qs.length, ids: (state.existing_facts as { id: number }[]).map(entry => String(entry.id)) });
        return {
          model: "t",
          probabilities: Object.fromEntries(qs.map(q => [q.id,
            q.id.endsWith("redundant") ? redundant : q.id.endsWith("obsolete") ? obsolete : 0.05])),
        };
      },
    };
    return { port, calls };
  };

  it("多条新事实合并成批量调用，候选携带真实 id", async () => {
    const { port, calls } = answerAll(0.1, 0.9);
    const incoming = [fact("林晚", "伤势痊愈"), fact("林晚", "离开京城"), fact("沈青", "调往南门"), fact("林晚", "拜师"), fact("沈青", "负伤")];
    const result = await judgeFactConflictsBatch(port, existing, incoming, { ...MEMORY_DECISION_DEFAULTS, factsPerDecisionCall: 4 });
    expect(result.decisionCalls).toBe(2);
    expect(result.unjudged).toHaveLength(0);
    expect(calls[0]!.ids.sort()).toEqual(["101", "202"]);
    expect(result.reports.find(report => report.incoming.object === "伤势痊愈")?.obsoleteFactIds).toEqual([101]);
  });

  it("调用上限截断：剩余新事实记为未判定", async () => {
    const { port } = answerAll();
    const incoming = [fact("林晚", "甲"), fact("林晚", "乙"), fact("林晚", "丙")];
    const result = await judgeFactConflictsBatch(port, existing, incoming,
      { ...MEMORY_DECISION_DEFAULTS, factsPerDecisionCall: 1, factMaxDecisionCalls: 2 });
    expect(result.decisionCalls).toBe(2);
    expect(result.unjudged.map(entry => entry.object)).toEqual(["丙"]);
    expect(result.stopReason).toBe("call_limit");
  });

  it("无候选的新事实不送判，零调用", async () => {
    const { port, calls } = answerAll();
    const result = await judgeFactConflictsBatch(port, existing, [fact("路人甲", "路过")]);
    expect(calls).toHaveLength(0);
    expect(result.reports).toHaveLength(1);
  });

  it("决策口返回 null：未判定且标注 unavailable", async () => {
    const port = { async evaluate() { return null; } };
    const result = await judgeFactConflictsBatch(port, existing, [fact("林晚", "痊愈")]);
    expect(result.unjudged).toHaveLength(1);
    expect(result.stopReason).toBe("unavailable");
  });
});

describe("reportFromOutcome", () => {
  const incoming: Fact = { subject: "林晚", predicate: "主角状态", object: "伤势痊愈", validFromChapter: 10, validUntilChapter: null, sourceChapter: 10 };
  const candidates = [{ id: 7, fact: { ...incoming, object: "重伤未愈", sourceChapter: 3 } }];
  const probs = (redundant: number, contradiction: number, obsolete: number) => ({
    probabilities: { c0_redundant: redundant, c0_contradiction: contradiction, c0_obsolete: obsolete },
    model: "test",
  });

  it("过时达阈值且无矛盾 → 建议打戳", () => {
    const report = reportFromOutcome(probs(0.1, 0.1, 0.9), incoming, candidates);
    expect(report.obsoleteFactIds).toEqual([7]);
    expect(report.redundant).toBe(false);
    expect(report.contradictionDetected).toBe(false);
  });

  it("冗余达阈值 → 建议跳过写入", () => {
    const report = reportFromOutcome(probs(0.9, 0.1, 0.2), incoming, candidates);
    expect(report.redundant).toBe(true);
    expect(report.obsoleteFactIds).toEqual([]);
  });

  it("矛盾达阈值 → 只上报不动数据", () => {
    const report = reportFromOutcome(probs(0.1, 0.9, 0.9), incoming, candidates);
    expect(report.contradictionDetected).toBe(true);
    expect(report.obsoleteFactIds).toEqual([]);
  });
});

describe("命题库", () => {
  it("提示词组装包含题干与判据", () => {
    const prompt = buildDecisionUserPrompt({ query: "本章目标" }, recallStoppingQuestions());
    expect(prompt).toContain("query");
    expect(prompt).toContain("证据");
    expect(prompt).toContain("evidence_sufficient");
    expect(factConflictQuestions().length).toBe(3);
    expect(recallStoppingQuestions().length).toBe(4);
  });
});
