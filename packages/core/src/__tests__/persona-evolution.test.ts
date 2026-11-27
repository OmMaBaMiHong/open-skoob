import { describe, expect, it } from "vitest";
import { assessPersonaEvolution, agentEditableProfileExtra, personaAssessmentBasis, PERSONA_CAPABILITIES } from "@skoob/engine-contracts";
const complete = { name: "狗头军师", bio: "关系咨询", persona: "耐心", goal: "有依据的建议", behavior: "选资料再说明", abilities: "分析关系", boundaries: "保留用户决定权" };
const proof = (profile = complete, checks = Object.keys(PERSONA_CAPABILITIES)) => ({ basis: personaAssessmentBasis(profile), checks,
  evidenceRef: "verified:samples", assessedAt: "2026-10-14", methodVersions: {} });
describe("按可用能力分级", () => {
  it("空壳待完善；简单Skill和角色约束有单项效果", () => {
    expect(assessPersonaEvolution({ name: "军师", plot_weight: 100 }).stage).toBeNull();
    expect(assessPersonaEvolution({ instructions: "按原文分析" }, { kind: "skill" }).stage).toBe(1);
    expect(assessPersonaEvolution({ name: "黑暗主角", persona: "从自利动机决定行动" }).stage).toBe(1);
  });
  it("字段齐全和经历数量不升级，验证能力可以直接进入伪人", () => {
    expect(assessPersonaEvolution({ ...complete, sourceRevision: "book", memoryDigest: { experiences: 999 } }).stage).toBe(1);
    expect(assessPersonaEvolution(complete, { assessment: proof(complete, ["task", "context"]) }).stage).toBe(2);
    expect(assessPersonaEvolution(complete, { assessment: proof() }).stage).toBe(3);
    expect(assessPersonaEvolution({ instructions: "完整顾问流程" }, { kind: "skill", assessment: proof({ instructions: "完整顾问流程" } as any) }).stage).toBe(3);
  });
  it("新资料保留既有能力，真正失去方法才降低当前层级", () => {
    expect(assessPersonaEvolution({ ...complete, behavior: "表达更简练" }, { assessment: proof() })).toMatchObject({ stage: 3, missing: ["新增或调整的能力待复核，既有能力保留"] });
    expect(assessPersonaEvolution(complete, { assessment: { ...proof(), needsReview: true } }).stage).toBe(3);
    expect(assessPersonaEvolution(complete, { assessment: { ...proof(), methodVersions: { "12": 1 } } }).stage).toBe(1);
    expect(assessPersonaEvolution(complete, { assessment: { ...proof(), unavailable: true } }).stage).toBe(1);
    expect(assessPersonaEvolution({ ...complete, plot_weight: 1 }, { assessment: proof() }).stage).toBe(3);
    expect(assessPersonaEvolution(complete, { kind: "user", assessment: proof() }).stage).toBe(3);
  });
  it("模型不能写评定、关系记忆或绑定", () => {
    expect(agentEditableProfileExtra({ capabilityAssessment: proof(), relationshipMemory: { private: true }, skillAssetIds: ["12"], goal: "正常" })).toEqual({ goal: "正常" });
  });
});
