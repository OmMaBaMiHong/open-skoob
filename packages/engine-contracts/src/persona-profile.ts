import { z } from "zod";

export const SkillAssetIdsSchema = z.array(z.string()
  .refine(id => /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n, "技能资产编号无效"))
  .max(32).transform(ids => [...new Set(ids)]);

export function readAgentSkillAssetIds(profile: Readonly<Record<string, unknown>> | null | undefined): string[] {
  return SkillAssetIdsSchema.parse(profile?.skillAssetIds ?? []);
}

/** Original source references pin a paired Bot's method; later Skill publication does not retarget it. */
export function readAgentSkillVersions(profile: Readonly<Record<string, unknown>> | null | undefined): Record<string, number> {
  const versions: Record<string, number> = {};
  for (const ref of Array.isArray(profile?.sourceAssetRefs) ? profile.sourceAssetRefs : []) {
    if (ref && typeof ref === "object" && ref.kind === "skill" && typeof ref.assetId === "string"
      && Number.isInteger(ref.version) && ref.version > 0) versions[ref.assetId] = ref.version;
  }
  return versions;
}

export const AGENT_SERVER_PROFILE_KEYS = ["memoryDigest", "realm", "branch", "skillAssetIds", "evolution", "userMemory", "evolvedProfile", "userConfigured", "capabilityAssessment", "relationshipMemory"] as const;

export const PERSONA_CAPABILITIES = {
  task: "完成明确的单项辅助", context: "结合情境判断并连续协作", planning: "围绕目标组织行动方案",
  retrieval: "选择并使用资料或工具", strategy: "比较方法、依据与代价", adaptation: "根据反馈调整方案",
} as const;
const PersonaCapabilitySchema = z.enum(["task", "context", "planning", "retrieval", "strategy", "adaptation"]);
/** A projection of real work; the original run and its receipts retain the evidence. */
export const PersonaWorkEvidenceSchema = z.object({
  runId: z.string().min(1).optional(), capability: PersonaCapabilitySchema,
  taskRef: z.object({ kind: z.literal("work-team"), id: z.string(), nativeSessionId: z.string().optional(), ticketId: z.string().optional() }).optional(),
  sourceRef: z.string().min(1), kind: z.enum(["completion", "context", "tool", "adoption", "feedback"]),
  transcriptHash: z.string(), quoteHash: z.string(),
  methodVersions: z.record(z.number().int().positive()).default({}), occurredAt: z.string().optional(),
});
export type PersonaWorkEvidence = z.infer<typeof PersonaWorkEvidenceSchema>;
export const PersonaAssessmentSchema = z.object({
  basis: z.string(), evidenceRef: z.string().min(1), assessedAt: z.string(),
  checks: z.array(z.enum(["task", "context", "planning", "retrieval", "strategy", "adaptation"])),
  methodVersions: z.record(z.number().int().positive()).default({}), stale: z.boolean().optional(),
  needsReview: z.boolean().optional(), unavailable: z.boolean().optional(),
  samples: z.array(z.object({ runId: z.string(), capability: z.enum(["task", "context", "planning", "retrieval", "strategy", "adaptation"]),
    transcriptHash: z.string(), quoteHash: z.string() })).optional(),
  workEvidence: z.array(PersonaWorkEvidenceSchema).optional(),
});
export type PersonaAssessment = z.infer<typeof PersonaAssessmentSchema>;

/**
 * 只比较方法与行为约束相关字段（2026-12-01 双轨解耦）：
 * 小说剧情演进带来的 bio/goal/abilities 改写、记忆条数、剧情权重和展示名称均不作废 Bot 能力评定。
 */
export function personaAssessmentBasis(profile: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(["persona", "behavior", "boundaries", "content", "instructions", "skillAssetIds"]
    .map(key => profile[key] ?? null));
}

/** 序列是进化模板；所有序列共用第一阶段，能力编号与原评定兼容。 */
export const PERSONA_BASE_STAGE = {
  stage: 1, label: "原型体", capability: "单项辅助",
  growthStrategy: "从明确任务与真实反馈中完善一项方法或角色表达。",
} as const;
export const PERSONA_EVOLUTION_SEQUENCES = [{
  id: "terminator", name: "终结者", version: 1,
  stages: [
    PERSONA_BASE_STAGE,
    { stage: 2, label: "觉醒者", capability: "情境协作",
      growthStrategy: "结合连续对话与相关经历理解情境，依据补充信息调整判断。" },
    { stage: 3, label: "破界者", capability: "规划与执行",
      growthStrategy: "围绕目标选择资料、工具和策略，通过执行回读与反馈改进方法。" },
    { stage: 4, label: "终结者（Bot）", capability: "持续自主工作",
      growthStrategy: "沿长期目标与已开启的主动策略持续工作，经灵魂引擎沉淀并在后续任务运用有来源的经验，保留自身身份与性格。" },
  ],
}] as const;
export const DEFAULT_PERSONA_SEQUENCE = PERSONA_EVOLUTION_SEQUENCES[0];
export const PERSONA_STAGES = DEFAULT_PERSONA_SEQUENCE.stages;
export type PersonaStage = (typeof PERSONA_STAGES)[number]["stage"];

export interface PersonaEvolution {
  stage: 1 | 2 | 3 | null;
  missing: string[];
}

export function personaStageLabel(stage: PersonaStage | null | undefined): string {
  return PERSONA_STAGES.find(item => item.stage === stage)?.label ?? "待完善";
}

/** 高阶能力必须有对应版本的验收依据；模型声明和经历数量不能代替验收。 */
export function assessPersonaEvolution(profile: Readonly<Record<string, unknown>>, options: {
  kind?: "role" | "setting" | "skill" | "user"; assessment?: unknown;
} = {}): PersonaEvolution {
  const text = (...keys: string[]) => keys.some(key => typeof profile[key] === "string" && String(profile[key]).trim());
  const basic = options.kind === "skill" ? text("content", "instructions")
    : text("name") && text("persona", "content", "behavior", "style", "abilities");
  if (!basic) return { stage: null, missing: ["可使用的方法或角色约束"] };
  const parsed = PersonaAssessmentSchema.safeParse(options.assessment);
  const bindings = new Set(Array.isArray(profile.skillAssetIds) ? profile.skillAssetIds : []);
  const proof = parsed.success && !parsed.data.unavailable && Object.keys(parsed.data.methodVersions).every(id => bindings.has(id)) ? parsed.data : null;
  const checks = new Set(proof?.checks);
  const contextual = checks.has("task") && checks.has("context");
  const autonomous = contextual && ["planning", "retrieval", "strategy", "adaptation"].every(key => checks.has(key as keyof typeof PERSONA_CAPABILITIES));
  return { stage: autonomous ? 3 : contextual ? 2 : 1,
    missing: [...Object.entries(PERSONA_CAPABILITIES).filter(([key]) => !checks.has(key as keyof typeof PERSONA_CAPABILITIES)).map(([, label]) => `${label}的验证依据`),
      ...(proof && (proof.stale || proof.needsReview || proof.basis !== personaAssessmentBasis(profile)) ? ["新增或调整的能力待复核，既有能力保留"] : [])] };
}

/** 整卡投影不能修改由独立保存入口维护的关系与私人记忆。 */
export function agentEditableProfileExtra(profile: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(profile).filter(([key]) =>
    !(AGENT_SERVER_PROFILE_KEYS as readonly string[]).includes(key)));
}
