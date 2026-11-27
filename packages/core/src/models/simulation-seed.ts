import { createHash } from "node:crypto";
import { z } from "zod";

export const SeedActorSchema = z.object({
  id: z.string().min(1),
  role: z.string().min(1),
  publicGoal: z.string().min(1),
  hiddenGoal: z.string(),
  resources: z.array(z.string()),
  constraints: z.array(z.string()),
}).strict();
export type SeedActor = z.infer<typeof SeedActorSchema>;

export type SimilarityRisk = "low" | "medium" | "high";

export const TransformationReportSchema = z.object({
  quotesRemoved: z.number().int().nonnegative(),
  protectedTermHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/u)),
  industryShift: z.string().min(1),
  locationShift: z.string().min(1),
  timeShift: z.string().min(1),
  similarityScore: z.number().min(0).max(1),
  similarityRisk: z.enum(["low", "medium", "high"]),
}).strict();
export type TransformationReport = z.infer<typeof TransformationReportSchema>;

export const TianmoEntityEvidenceSchema = z.object({
  sourceEventId: z.string().min(1),
  sourceUrl: z.string().url(),
  excerpt: z.string().min(1),
}).strict();
export type TianmoEntityEvidence = z.infer<typeof TianmoEntityEvidenceSchema>;

export const TianmoDetectedEntitySchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["person", "organization", "location"]),
  name: z.string().min(1),
  evidence: z.array(TianmoEntityEvidenceSchema).min(1),
}).strict();
export type TianmoDetectedEntity = z.infer<typeof TianmoDetectedEntitySchema>;

function entityAnalysisDigest(sourceClusterId: string, detectedEntities: ReadonlyArray<TianmoDetectedEntity>): string {
  return createHash("sha256").update(sourceClusterId + "\n" + JSON.stringify(detectedEntities)).digest("hex");
}

const TianmoEntityAnalysisBaseSchema = z.object({
  method: z.literal("llm-source-cluster"),
  status: z.literal("pending"),
  sourceClusterId: z.string().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  detectedEntities: z.array(TianmoDetectedEntitySchema),
}).strict();

export const TianmoEntityAnalysisSchema = TianmoEntityAnalysisBaseSchema.superRefine((analysis, context) => {
  const expected = entityAnalysisDigest(analysis.sourceClusterId, analysis.detectedEntities);
  if (analysis.digest !== expected) context.addIssue({ code: z.ZodIssueCode.custom, path: ["digest"], message: "Entity analysis digest does not match detected entities." });
});
export type TianmoEntityAnalysis = z.infer<typeof TianmoEntityAnalysisSchema>;

export const TianmoEntityResolutionSchema = z.object({
  entityId: z.string().min(1),
  resolution: z.enum(["confirmed_removed", "confirmed_fictionalized", "not_real"]),
}).strict();
export type TianmoEntityResolution = z.infer<typeof TianmoEntityResolutionSchema>;

export const TianyanEntityReviewSchema = z.object({
  status: z.enum(["pending", "approved", "rejected"]),
  analysisDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  reviewedAt: z.string().datetime(),
  reviewer: z.string().min(1),
  emptyAnalysisConfirmed: z.boolean(),
  resolutions: z.array(TianmoEntityResolutionSchema),
}).strict();
export type TianyanEntityReview = z.infer<typeof TianyanEntityReviewSchema>;

export const SimulationSeedSchema = z.object({
  id: z.string().min(1),
  sourceClusterId: z.string().min(1),
  trendSnapshotIds: z.array(z.string().min(1)).min(1),
  status: z.enum(["draft", "approved", "rejected"]),
  genre: z.string().min(1),
  premise: z.string().min(1),
  /** 双层产出:书名候选/简介/类型(工厂自动模式直接取用)。旧种子缺失时可选。 */
  titleCandidates: z.array(z.string().min(1)).optional(),
  synopsis: z.string().optional(),
  kind: z.enum(["story", "brief"]).optional(),
  incitingIncident: z.string().min(1),
  actors: z.array(SeedActorSchema).min(2),
  factions: z.array(z.string().min(1)).min(1),
  locations: z.array(z.string().min(1)).min(1),
  rules: z.array(z.string().min(1)).min(1),
  triggers: z.array(z.string().min(1)).min(1),
  sourceEventIds: z.array(z.string().min(1)).min(1),
  entityAnalysis: TianmoEntityAnalysisSchema,
  transformationReport: TransformationReportSchema,
  usageTokens: z.number().int().nonnegative(),
}).strict();
export type SimulationSeed = z.infer<typeof SimulationSeedSchema>;

export function createTianmoEntityAnalysis(
  sourceClusterId: string,
  detectedEntitiesInput: ReadonlyArray<Omit<TianmoDetectedEntity, "id"> & { readonly id?: string }>,
): TianmoEntityAnalysis {
  const detectedEntities = detectedEntitiesInput.map((entityInput) => {
    const { id: requestedId, ...entityWithoutId } = entityInput;
    const entity = TianmoDetectedEntitySchema.omit({ id: true }).parse(entityWithoutId);
    const identity = JSON.stringify({ kind: entity.kind, name: entity.name, evidence: entity.evidence });
    return TianmoDetectedEntitySchema.parse({
      ...entity,
      id: requestedId ?? "real-entity:" + createHash("sha256").update(identity).digest("hex").slice(0, 24),
    });
  });
  const ids = new Set<string>();
  for (const entity of detectedEntities) {
    if (ids.has(entity.id)) throw new Error("Duplicate Tianmo detected entity id " + entity.id + ".");
    ids.add(entity.id);
  }
  return TianmoEntityAnalysisSchema.parse({
    method: "llm-source-cluster",
    status: "pending",
    sourceClusterId,
    digest: entityAnalysisDigest(sourceClusterId, detectedEntities),
    detectedEntities,
  });
}

export function validateTianyanEntityReview(seedInput: SimulationSeed, reviewInput: TianyanEntityReview): TianyanEntityReview {
  const seed = SimulationSeedSchema.parse(seedInput);
  const review = TianyanEntityReviewSchema.parse(reviewInput);
  if (review.analysisDigest !== seed.entityAnalysis.digest) throw new Error("Entity review digest does not match simulation seed " + seed.id + ".");
  if (review.status !== "approved") return review;
  const expectedIds = seed.entityAnalysis.detectedEntities.map((entity) => entity.id);
  const resolutionIds = review.resolutions.map((resolution) => resolution.entityId);
  if (new Set(resolutionIds).size !== resolutionIds.length) throw new Error("Entity review contains duplicate resolutions.");
  const unknown = resolutionIds.filter((id) => !expectedIds.includes(id));
  if (unknown.length > 0) throw new Error("Entity review contains unknown entities: " + unknown.join(", ") + ".");
  const missing = expectedIds.filter((id) => !resolutionIds.includes(id));
  if (missing.length > 0) throw new Error("Entity review is missing resolutions for: " + missing.join(", ") + ".");
  if (expectedIds.length === 0 && !review.emptyAnalysisConfirmed) {
    throw new Error("Author must explicitly confirm an empty entity analysis.");
  }
  return review;
}

export function approveSimulationSeed(seedInput: SimulationSeed, reviewInput: TianyanEntityReview): SimulationSeed {
  const seed = SimulationSeedSchema.parse(seedInput);
  const review = validateTianyanEntityReview(seed, reviewInput);
  if (review.status !== "approved") throw new Error("Simulation seed " + seed.id + " requires an approved entity review.");
  if (seed.status !== "draft") throw new Error("Simulation seed " + seed.id + " is not a draft.");
  if (seed.transformationReport.similarityRisk !== "low") {
    throw new Error("Simulation seed " + seed.id + " cannot be approved with " + seed.transformationReport.similarityRisk + " similarity risk.");
  }
  return { ...seed, status: "approved" };
}
