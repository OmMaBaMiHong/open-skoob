import { expect, it, vi } from "vitest";
import { runAdaptationPipeline, restoreMemberReviewedPlan } from "../adaptation-pipeline.js";
import { known } from "../adaptation-scoring.js";
import type { AdaptationEvidence } from "../adaptation-evidence.js";
const material = { id: "news-1", itemId: "item", boardId: "board", domain: "news" as const, title: "规则改变", summary: "规则改变使工作团队面临收入损失，他们重新分工应对。", url: "https://example.com/1", sourceHash: "h", capturedAt: "2026-09-13", firstSeenAt: "2026-09-13", heat: known(100), meta: {}, sourceIds: ["board"] };
const evidence: AdaptationEvidence = { materials: [material], books: [], snapshots: [], asOf: "2026-09-13T00:00:00Z", version: "context" };
const strategy = { id: "urban", label: "都市经营", focus: "职业困境", hook: "经营破局", synopsisStyle: "清楚具体" };
const fields = ["conflict","agency","progression","emotion","mapping","expectation","length","platform","difference","hook"];
const assessment = (grade: number) => ({ status: "eligible", reason: "有利益冲突和选择", directions: [{ strategyId: "urban", category: "都市", platform: "fanqie", mode: "long", pitch: "团队重新组织分工应对计费规则。", tags: ["经营"], rubric: Object.fromEntries(fields.map(f => [f,{grade,evidence:"规则改变使团队面临收入损失，需要重新分工"}])), materialEvidence: 2 }] });
const plan = { bookTitle: "最后一单", titleCandidates: ["最后一单"], genre: "都市经营", synopsis: "团队的计费规则一夜改变，队长必须组织伙伴接下最后一单，才能留住大家共同经营的工作室。", coreConflict: "规则与团队生计冲突", protagonist: "带队经营工作室的普通人", premise: "规则改变后重新分工", rules: [], factions: [], locations: [], triggers: [] };
const review = (grade: number) => ({ grades: { causality:grade, consistency:grade, mechanism:grade, genre:grade, difference:grade, clarity:grade }, issues: [], criticalIssues: [], evidence: "同一团队的经营困境与行动贯穿书名简介" });

it("returns not-suitable without generating and reports a completed assessment", async () => {
  const complete = vi.fn().mockResolvedValue(JSON.stringify({status:"not_suitable",reason:"仅发布消息，没有人物困境",directions:[]}));
  const result = await runAdaptationPipeline({ material, evidence, strategies:[strategy], complete });
  expect(result.status).toBe("not_suitable"); expect(result.plans).toEqual([]); expect(complete).toHaveBeenCalledOnce();
});
it("does not spend a model call on a title-only capture",async()=>{
  const complete=vi.fn().mockResolvedValue(JSON.stringify(assessment(4)));
  const result=await runAdaptationPipeline({material:{...material,summary:""},evidence,strategies:[strategy],complete});
  expect(result.status).toBe("needs_material");expect(complete).not.toHaveBeenCalled();
});
it("scores directions before generating and skips low-scoring matches", async () => {
  const complete = vi.fn().mockResolvedValue(JSON.stringify(assessment(1)));
  const result = await runAdaptationPipeline({ material,evidence,strategies:[strategy],complete });
  expect(result.plans).toEqual([]); expect(result.assessments[0]!.score.score).toBeLessThan(75); expect(complete).toHaveBeenCalledOnce();
});
it("generates and independently reviews only a direction that passes without unknown market evidence", async () => {
  const complete = vi.fn().mockResolvedValueOnce(JSON.stringify(assessment(4))).mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify(review(4)));
  const result = await runAdaptationPipeline({material,evidence,strategies:[strategy],complete});
  expect(result.status).toBe("ready"); expect(result.plans[0]!.bookTitle).toBe("最后一单"); expect(result.plans[0]!.score.low).toBeGreaterThanOrEqual(75);
  expect(complete).toHaveBeenCalledTimes(3);
  expect(complete.mock.calls[1]![0]).toContain("现实题材允许没有超自然规则");
});
it("repairs concatenated candidate titles once before publishing", async () => {
  const complete = vi.fn().mockResolvedValueOnce(JSON.stringify(assessment(4)))
    .mockResolvedValueOnce(JSON.stringify({...plan,bookTitle:"《甲》｜《乙》"}))
    .mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify(review(4)));
  const result=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete});
  expect(result.status).toBe("ready"); expect(result.plans[0]!.repairCount).toBe(1);
});
it("does not publish a weak review and stops after one repair", async () => {
  const complete=vi.fn().mockResolvedValueOnce(JSON.stringify(assessment(4)))
    .mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify(review(1)))
    .mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify(review(1)));
  const result=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete});
  expect(result.status).toBe("review_failed"); expect(result.plans).toEqual([]); expect(complete).toHaveBeenCalledTimes(5);
});
it("rejects a source or strategy invented by the model", async () => {
  const data=assessment(4); data.directions[0]!.strategyId="made-up";
  const complete=vi.fn().mockResolvedValue(JSON.stringify(data));
  await expect(runAdaptationPipeline({material,evidence,strategies:[strategy],complete})).rejects.toThrow("策略");
});
it("can stop after scoring without drafting a member-only plan",async()=>{
  const complete=vi.fn().mockResolvedValue(JSON.stringify(assessment(4)));
  const result=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete,maxPlans:0});
  expect(result.status).toBe("assessed");expect(result.assessments).toHaveLength(1);expect(result.plans).toEqual([]);
  expect(complete).toHaveBeenCalledOnce();
});
it("repairs a reasoning-only assessment response once and never exposes it as a plan",async()=>{
  const complete=vi.fn().mockResolvedValueOnce("我们需要回答用户。需要先分析……")
    .mockResolvedValueOnce(JSON.stringify(assessment(4)));
  const result=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete,maxPlans:0});
  expect(result.status).toBe("assessed");expect(complete).toHaveBeenCalledTimes(2);
});
it("reuses an existing public assessment for member generation",async()=>{
  const scored=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete:async()=>JSON.stringify(assessment(4)),maxPlans:0});
  const complete=vi.fn().mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify(review(4)));
  const result=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete,previousAssessments:scored.assessments});
  expect(result.status).toBe("ready");expect(complete).toHaveBeenCalledTimes(2);
});

it.each([0,1])("generates member-requested directions even at grade %s without inflating scores",async grade=>{
  const data=assessment(grade);data.status="not_suitable";
  const complete=vi.fn().mockResolvedValueOnce(JSON.stringify(data)).mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify(review(4)));
  const result=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete,generationMode:"member",maxPlans:1});
  expect(result.status).toBe("ready");expect(result.plans[0]!.score.score).toBeLessThan(75);expect(complete).toHaveBeenCalledTimes(3);
});
it("lets a member turn title-only inspiration into fiction while recording missing evidence",async()=>{
  const complete=vi.fn().mockResolvedValueOnce(JSON.stringify(assessment(1))).mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify(review(4)));
  const result=await runAdaptationPipeline({material:{...material,summary:""},evidence,strategies:[strategy],complete,generationMode:"member"});
  expect(result.status).toBe("ready");expect(result.plans[0]!.score.decision).toBe("needs_material");
  expect(complete.mock.calls[0]![0]).toContain("虚构");
});
it("public interactive scoring retains low-score directions but never drafts",async()=>{
  const data=assessment(0);data.status="not_suitable";
  const complete=vi.fn().mockResolvedValue(JSON.stringify(data));
  const result=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete,generationMode:"member",maxPlans:0});
  expect(result.status).toBe("assessed");expect(result.assessments).toHaveLength(1);expect(result.plans).toEqual([]);expect(complete).toHaveBeenCalledOnce();
});

it("returns a member draft with review advice after one repair instead of hiding low quality scores",async()=>{
  const complete=vi.fn().mockResolvedValueOnce(JSON.stringify(assessment(1)))
    .mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify({...review(3),issues:["独特性仍可加强"]}))
    .mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify({...review(3),issues:["独特性仍可加强"]}));
  const result=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete,generationMode:"member",maxPlans:1});
  expect(result.status).toBe("ready");expect(result.plans[0]!.review.score).toBe(75);expect(result.plans[0]!.review.issues).toContain("独特性仍可加强");expect(result.reason).not.toContain("通过内容评审");
});
it("recovers a previously rejected member draft from recorded review without rewriting it",async()=>{
  const scored=await runAdaptationPipeline({material,evidence,strategies:[strategy],complete:async()=>JSON.stringify(assessment(1)),generationMode:"member",maxPlans:0});
  const rejected={...scored,status:"review_failed" as const};
  const trace=[{stage:"reviewed",data:{payload:{plan,review:review(3),score:75,attempt:1}}}];
  const restored=restoreMemberReviewedPlan(rejected,trace,material,[strategy]);
  expect(restored.status).toBe("ready");expect(restored.plans[0]!.synopsis).toBe(plan.synopsis);expect(restored.plans[0]!.score).toEqual(scored.assessments[0]!.score);
  expect(restoreMemberReviewedPlan(rejected,[{stage:"reviewed",data:{plan:{},review:review(3),score:75,attempt:1}}],material,[strategy]).status).toBe("review_failed");
});

it('把运营选定简介模板同时交给生成与评审',async()=>{
 const complete=vi.fn().mockResolvedValueOnce(JSON.stringify(assessment(4))).mockResolvedValueOnce(JSON.stringify(plan)).mockResolvedValueOnce(JSON.stringify(review(4)));
 await runAdaptationPipeline({material,evidence,strategies:[strategy],complete,synopsisTemplate:'唯一验收样例：标签+机制词条+反差对白'} as any);
 expect(complete.mock.calls[1]![0]).toContain('唯一验收样例');expect(complete.mock.calls[2]![0]).toContain('唯一验收样例');
});
it('不允许不用书名号的多候选拼接进入最终书名',async()=>{
 const bad={...plan,bookTitle:'甲候选｜乙候选',titleCandidates:['甲候选｜乙候选']};
 const complete=vi.fn().mockResolvedValueOnce(JSON.stringify(assessment(4))).mockResolvedValue(JSON.stringify(bad));
 expect((await runAdaptationPipeline({material,evidence,strategies:[strategy],complete})).plans).toHaveLength(0);
});
