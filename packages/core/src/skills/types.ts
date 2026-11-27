import { z } from "zod";
import { SKILL_CATALOG_GROUPS } from "@skoob/engine-contracts";
import { SkillTaxonomySchema } from "./classification.js";

export const SkillContextTierSchema = z.enum(["protected", "compressible"]);
export type SkillContextTier = z.infer<typeof SkillContextTierSchema>;

export const SkillContextRetrievalSchema = z.enum(["full", "sections", "semantic"]);
export type SkillContextRetrieval = z.infer<typeof SkillContextRetrievalSchema>;

export const SkillContextNeedSchema = z.object({
  id: z.string().min(1),
  purpose: z.string().min(1),
  sources: z.array(z.string().min(1)).min(1),
  tier: SkillContextTierSchema,
  appliesTo: z.array(z.string().min(1)).default([]),
  retrieval: SkillContextRetrievalSchema.default("semantic"),
});
export type SkillContextNeed = z.infer<typeof SkillContextNeedSchema>;

export const CapabilitySkillManifestSchema = SkillTaxonomySchema.extend({
  id: z.string().min(1),
  catalogGroup: z.enum(SKILL_CATALOG_GROUPS).optional(),
  name: z.string().min(1),
  description: z.string().min(1),
  whenToUse: z.string().min(1),
  triggers: z.array(z.string().min(1)).default([]),
  sessionKinds: z.array(z.string().min(1)).default([]),
  promptPacks: z.array(z.string().min(1)).default([]),
  toolHints: z.array(z.string().min(1)).default([]),
  contextNeeds: z.array(SkillContextNeedSchema).default([]),
  body: z.string().default(""),
  /**
   * 这份技能哪来的。
   *
   * `db` 是新增的：技能内容已经进库（asset_content，见迁移 031），按订阅关系
   * 发给各人。诊断信息里要能一眼看出来源——同一个 id 从文件和从库各读到一份
   * 时，得知道用的是哪份。
   */
  source: z.enum(["builtin", "project", "user", "external", "db"]).default("builtin"),
  assetId: z.string().regex(/^[1-9][0-9]{0,18}$/).optional(),
  version: z.number().int().positive().optional(),
  packageHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  resources: z.array(z.object({ path: z.string(), byteLength: z.number().optional(), sha256: z.string().optional() })).optional(),
});
export type CapabilitySkillManifest = z.infer<typeof CapabilitySkillManifestSchema>;

export const PromptPackManifestSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  prompts: z.array(z.string().min(1)).default([]),
  source: z.enum(["builtin", "project", "user", "external"]).default("builtin"),
});
export type PromptPackManifest = z.infer<typeof PromptPackManifestSchema>;

export interface SkillResolutionInput {
  readonly requestedSkills?: ReadonlyArray<string>;
  readonly disabledSkills?: ReadonlyArray<string>;
  readonly sessionKind?: string;
  readonly instruction?: string;
  /**
   * Optional future seam for an agent/model to propose candidate skill ids.
   * The registry validates and filters those ids instead of relying on prose.
   */
  readonly candidateSkills?: ReadonlyArray<string>;
}

export interface SkillResolutionResult {
  readonly usedSkills: ReadonlyArray<CapabilitySkillManifest>;
  readonly forcedSkillIds: ReadonlyArray<string>;
  readonly autoSkillIds: ReadonlyArray<string>;
  readonly missingSkillIds: ReadonlyArray<string>;
  readonly disabledSkillIds: ReadonlyArray<string>;
  readonly availableSkillIds: ReadonlyArray<string>;
}

export interface SkillRegistry {
  listSkills(): ReadonlyArray<CapabilitySkillManifest>;
  getSkill(id: string): CapabilitySkillManifest | undefined;
  loadSkill(id: string): Promise<CapabilitySkillManifest | undefined>;
  resolveSkills(input: SkillResolutionInput): SkillResolutionResult;
}
