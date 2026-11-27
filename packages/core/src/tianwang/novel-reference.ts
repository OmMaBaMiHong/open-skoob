import { createHash } from "node:crypto";
import { z } from "zod";
import { UnifiedBookSkillSchema, type UnifiedBookSkill } from "./template.js";

const SkillIdSchema = z.string().min(1);
// 单源模式只用一本母本：传了多本取第一本（宽松，不因多传报错）。
const SingleSkillIdsSchema = z.array(SkillIdSchema).min(1).transform((ids) => [ids[0]!] as [string]);
const TransformationSchema = z.object({
  sourceConcept: z.string().min(1),
  targetConcept: z.string().min(1),
});
const HybridSourceSchema = z.object({
  skillId: SkillIdSchema,
  role: z.enum(["world", "plot", "characters", "rules", "tone"]),
  weight: z.number().min(0).max(1),
});
const HybridConflictSchema = z.object({
  id: z.string().min(1),
  skillIds: z.array(SkillIdSchema).min(1),
  resolution: z.string(),
});

export const TianwangNovelReferenceRequestSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("fanfic"),
    skillIds: SingleSkillIdsSchema,
    branchEvidenceNodeId: z.string().min(1),
    entrant: z.string().min(1),
  }),
  z.object({
    mode: z.literal("transformation"),
    skillIds: SingleSkillIdsSchema,
    transformations: z.array(TransformationSchema).min(1),
  }),
  z.object({
    mode: z.literal("continuation"),
    skillIds: SingleSkillIdsSchema,
    cutoffEvidenceNodeId: z.string().min(1),
    timeJump: z.string().min(1),
    useTianyan: z.boolean().default(false),
  }),
  z.object({
    mode: z.literal("hybrid"),
    skillIds: z.array(SkillIdSchema).min(1),
    sources: z.array(HybridSourceSchema).min(1),
    conflictPolicy: z.literal("author-review").default("author-review"),
    conflicts: z.array(HybridConflictSchema).default([]),
  }),
]);
export type TianwangNovelReferenceRequest = z.infer<typeof TianwangNovelReferenceRequestSchema>;

export const TianwangContinuationSimulationSchema = z.object({
  runId: z.string().min(1),
  artifactRevision: z.string().regex(/^[a-f0-9]{64}$/u),
  reviewDecision: z.literal("approved"),
}).strict();
export type TianwangContinuationSimulation = z.infer<typeof TianwangContinuationSimulationSchema>;

export interface TianwangContinuationSimulationPort {
  simulate(input: {
    readonly skill: UnifiedBookSkill;
    readonly cutoffEvidenceNodeId: string;
    readonly timeJump: string;
  }): Promise<TianwangContinuationSimulation>;
}

interface ReferenceBase {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly sourceSkillIds: ReadonlyArray<string>;
  readonly sourceFactsImmutable: true;
  readonly surfaceCopyPolicy: "structured-only";
}

export type TianwangNovelReferenceArtifact =
  | ReferenceBase & {
    readonly mode: "fanfic";
    readonly targetBranchId: string;
    readonly branchEvidenceNodeId: string;
    readonly entrant: string;
  }
  | ReferenceBase & {
    readonly mode: "transformation";
    readonly mappings: ReadonlyArray<{
      readonly sourceConcept: string;
      readonly targetConcept: string;
      readonly targetId: string;
    }>;
  }
  | ReferenceBase & {
    readonly mode: "continuation";
    readonly cutoffEvidenceNodeId: string;
    readonly timeJump: string;
    readonly postCutoffFactStatus: "speculative";
    readonly simulation: TianwangContinuationSimulation | null;
  }
  | ReferenceBase & {
    readonly mode: "hybrid";
    readonly conflictPolicy: "author-review";
    readonly sources: ReadonlyArray<z.infer<typeof HybridSourceSchema>>;
    readonly conflicts: ReadonlyArray<z.infer<typeof HybridConflictSchema>>;
    /** 各来源的入口：按 skill 的链接到原处查，不在方案里存资产副本。 */
    readonly namespacedAssets: ReadonlyArray<{
      readonly namespace: string;
      readonly graphId: string;
    }>;
  };

export async function planTianwangNovelReference(input: {
  readonly request: TianwangNovelReferenceRequest;
  readonly skills: ReadonlyArray<UnifiedBookSkill>;
  readonly tianyan?: TianwangContinuationSimulationPort;
}): Promise<TianwangNovelReferenceArtifact> {
  const request = TianwangNovelReferenceRequestSchema.parse(input.request);
  const skills = new Map<string, UnifiedBookSkill>();
  for (const value of input.skills) {
    const skill = UnifiedBookSkillSchema.parse(value);
    if (skills.has(skill.id)) throw new Error(`Duplicate Tianwang novel Skill revision: ${skill.id}.`);
    skills.set(skill.id, skill);
  }
  const selected = request.skillIds.map((id) => {
    const skill = skills.get(id);
    if (!skill) throw new Error(`Tianwang novel Skill ${id} is not available.`);
    if (!skill.capabilities.includes(request.mode)) throw new Error(`Tianwang novel Skill ${id} does not support ${request.mode}.`);
    return skill;
  });
  if (new Set(request.skillIds).size !== request.skillIds.length) {
    throw new Error("Tianwang novel reference requires distinct immutable Skill revisions.");
  }
  const base = {
    schemaVersion: 1 as const,
    id: referenceId(request),
    sourceSkillIds: [...request.skillIds],
    sourceFactsImmutable: true as const,
    surfaceCopyPolicy: "structured-only" as const,
  };

  if (request.mode === "fanfic") {
    requireEvidence(selected[0]!, request.branchEvidenceNodeId);
    return {
      ...base,
      mode: "fanfic",
      targetBranchId: `fanfic-${digest(`${request.skillIds[0]}:${request.branchEvidenceNodeId}:${request.entrant}`).slice(0, 16)}`,
      branchEvidenceNodeId: request.branchEvidenceNodeId,
      entrant: request.entrant,
    };
  }
  if (request.mode === "transformation") {
    assertUniqueMappings(request.transformations);
    return {
      ...base,
      mode: "transformation",
      mappings: request.transformations.map((mapping) => ({
        ...mapping,
        targetId: `target-${digest(`${request.skillIds[0]}:${mapping.sourceConcept}:${mapping.targetConcept}`).slice(0, 16)}`,
      })),
    };
  }
  if (request.mode === "continuation") {
    requireEvidence(selected[0]!, request.cutoffEvidenceNodeId);
    if (request.useTianyan && !input.tianyan) {
      throw new Error("Tianyan continuation simulation port is required when useTianyan is enabled.");
    }
    const simulation = request.useTianyan
      ? TianwangContinuationSimulationSchema.parse(await input.tianyan!.simulate({
        skill: selected[0]!,
        cutoffEvidenceNodeId: request.cutoffEvidenceNodeId,
        timeJump: request.timeJump,
      }))
      : null;
    return {
      ...base,
      mode: "continuation",
      cutoffEvidenceNodeId: request.cutoffEvidenceNodeId,
      timeJump: request.timeJump,
      postCutoffFactStatus: "speculative",
      simulation,
    };
  }

  assertHybridRequest(request, selected);
  return {
    ...base,
    mode: "hybrid",
    conflictPolicy: "author-review",
    sources: request.sources,
    conflicts: request.conflicts,
    namespacedAssets: selected.map((skill) => ({ namespace: skill.id, graphId: skill.graphId })),
  };
}

function requireEvidence(skill: UnifiedBookSkill, nodeId: string): void {
  // 统一 skill 无 graph 快照;证据节点 = 全书索引章节 id(chapter-N)。
  if (!/^chapter-\d+$/u.test(nodeId)) {
    throw new Error(`Tianwang novel reference evidence ${nodeId} does not belong to Skill ${skill.id}.`);
  }
}

function assertUniqueMappings(mappings: ReadonlyArray<z.infer<typeof TransformationSchema>>): void {
  const sources = new Set<string>();
  const targets = new Set<string>();
  for (const mapping of mappings) {
    const source = mapping.sourceConcept.trim();
    const target = mapping.targetConcept.trim();
    if (!source || !target || source === target || sources.has(source) || targets.has(target)) {
      throw new Error("Tianwang transformation mappings must have distinct source and target concepts.");
    }
    sources.add(source);
    targets.add(target);
  }
}

function assertHybridRequest(
  request: Extract<TianwangNovelReferenceRequest, { readonly mode: "hybrid" }>,
  selected: ReadonlyArray<UnifiedBookSkill>,
): void {
  const selectedIds = new Set(selected.map((skill) => skill.id));
  const sourceIds = request.sources.map((source) => source.skillId);
  if (new Set(sourceIds).size !== sourceIds.length
    || sourceIds.length !== selectedIds.size
    || sourceIds.some((id) => !selectedIds.has(id))) {
    throw new Error("Tianwang hybrid source roles must cover each selected Skill exactly once.");
  }
  const totalWeight = request.sources.reduce((sum, source) => sum + source.weight, 0);
  if (Math.abs(totalWeight - 1) > 1e-9) throw new Error("Tianwang hybrid source weights must sum to 1.");
  for (const conflict of request.conflicts) {
    if (!conflict.resolution.trim() || conflict.skillIds.some((id) => !selectedIds.has(id))) {
      throw new Error(`Tianwang hybrid conflict ${conflict.id} requires author review resolution.`);
    }
  }
}

function referenceId(request: TianwangNovelReferenceRequest): string {
  return `novel-reference.${request.mode}.${digest(JSON.stringify(request)).slice(0, 20)}`;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
