import { z } from "zod";
import type { TianwangNovelIndex } from "@skoob/engine-contracts";
import {
  StoryEvidenceRefSchema,
  TianwangLongAssetAnalysisDraftSchema,
  TianwangDomainAssetSchema,
  TianwangDomainAssetDraftSchema,
  TianwangReverseConclusionSchema,
  type TianwangDomainAsset,
  type TianwangReverseConclusion,
} from "./deconstructor.js";
import { resolveEvidenceNodeIds } from "./validator.js";

const OptionalText = z.string().nullish().transform(value => value ?? "");
const EvidenceRefsSchema = z.array(StoryEvidenceRefSchema).min(1);

export const TianwangOpeningAnalysisSchema = z.object({
  premise: OptionalText,
  openingHook: OptionalText,
  incitingIncident: OptionalText,
  protagonistInitialState: OptionalText,
  centralMystery: OptionalText,
  evidenceRefs: EvidenceRefsSchema,
}).passthrough();

export const TianwangWorldviewProfileSchema = z.object({
  era: OptionalText,
  setting: OptionalText,
  socialOrder: OptionalText,
  powerSystem: OptionalText,
  hardRules: z.array(z.string()).default([]),
  evidenceRefs: EvidenceRefsSchema,
}).passthrough();

export const TianwangStyleProfileSchema = z.object({
  perspective: OptionalText,
  narrativeDistance: OptionalText,
  proseRhythm: OptionalText,
  dialoguePattern: OptionalText,
  suspensePattern: OptionalText,
  evidenceRefs: EvidenceRefsSchema,
}).passthrough();

export const TianwangForeshadowSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  setup: OptionalText,
  payoff: OptionalText,
  status: OptionalText,
  chapterStart: z.number().int().positive(),
  chapterEnd: z.number().int().positive(),
  evidenceRefs: EvidenceRefsSchema,
}).passthrough().refine((value) => value.chapterEnd >= value.chapterStart, {
  message: "foreshadow chapterEnd must not precede chapterStart",
});

export const TianwangAssetRelationSchema = z.object({
  id: z.string().min(1),
  sourceAssetId: z.string().min(1),
  targetAssetId: z.string().min(1),
  kind: z.string().min(1),
  summary: z.string().min(1),
  evidenceRefs: EvidenceRefsSchema,
}).passthrough().refine((value) => value.sourceAssetId !== value.targetAssetId, {
  message: "asset relation cannot target itself",
});

const CharacterAssetSchema = TianwangDomainAssetSchema.extend({ type: z.string().min(1).default("character") }).passthrough();
const FactionAssetSchema = TianwangDomainAssetSchema.extend({ type: z.string().min(1).default("faction") }).passthrough();
const LocationAssetSchema = TianwangDomainAssetSchema.extend({ type: z.string().min(1).default("location") }).passthrough();
const ArtifactAssetSchema = TianwangDomainAssetSchema.extend({ type: z.string().min(1).default("artifact") }).passthrough();
const RuleAssetSchema = TianwangDomainAssetSchema.extend({ type: z.string().min(1).default("rule") }).passthrough();
const ResourceAssetSchema = TianwangDomainAssetSchema.extend({ type: z.string().min(1).default("resource") }).passthrough();
const TimelineAssetSchema = TianwangDomainAssetSchema.extend({ type: z.string().min(1).default("timeline") }).passthrough();

const TianwangAssetAnalysisObjectSchema = z.object({
  opening: TianwangOpeningAnalysisSchema,
  worldview: TianwangWorldviewProfileSchema,
  style: TianwangStyleProfileSchema,
  foreshadows: z.array(TianwangForeshadowSchema),
  domain: z.object({
    characters: z.array(CharacterAssetSchema).default([]),
    factions: z.array(FactionAssetSchema),
    locations: z.array(LocationAssetSchema),
    artifacts: z.array(ArtifactAssetSchema),
    rules: z.array(RuleAssetSchema),
    resources: z.array(ResourceAssetSchema),
    relations: z.array(TianwangAssetRelationSchema),
    timelines: z.array(TimelineAssetSchema),
  }).passthrough(),
}).passthrough();
type TianwangAssetAnalysisValue = z.infer<typeof TianwangAssetAnalysisObjectSchema>;

export const TianwangAssetAnalysisSchema = TianwangAssetAnalysisObjectSchema.superRefine(validateAssetAnalysis);

export const TianwangCompleteAssetBundleSchema = TianwangAssetAnalysisObjectSchema.extend({
  schemaVersion: z.literal(1),
  reverseOutline: z.array(TianwangReverseConclusionSchema),
}).passthrough().superRefine(validateAssetAnalysis);

function validateAssetAnalysis(
  bundle: TianwangAssetAnalysisValue,
  context: z.RefinementCtx,
): void {
  const assetIds = new Set<string>();
  for (const asset of tianwangDomainAssets(bundle)) {
    if (assetIds.has(asset.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate asset id: ${asset.id}` });
    }
    assetIds.add(asset.id);
  }
  for (const relation of bundle.domain.relations) {
    if (assetIds.has(relation.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate asset id: ${relation.id}` });
    }
    assetIds.add(relation.id);
    if (!assetIds.has(relation.sourceAssetId) || !assetIds.has(relation.targetAssetId)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `asset relation ${relation.id} references missing asset`,
      });
    }
  }
}

export type TianwangCompleteAssetBundle = z.infer<typeof TianwangCompleteAssetBundleSchema>;
export type TianwangAssetAnalysis = z.infer<typeof TianwangAssetAnalysisSchema>;
export type TianwangAssetRelation = z.infer<typeof TianwangAssetRelationSchema>;

export function materializeTianwangAssetAnalysis(input: {
  readonly index: TianwangNovelIndex;
  readonly draft: unknown;
}): TianwangAssetAnalysis {
  const draft = TianwangLongAssetAnalysisDraftSchema.parse(input.draft);
  const refs = (label: string, evidenceNodeIds: ReadonlyArray<string>) => resolveEvidenceNodeIds(
    input.index,
    evidenceNodeIds,
    { label },
  );
  const domain = <Value extends { readonly id: string; readonly evidenceNodeIds: ReadonlyArray<string> }>(value: Value) => {
    const { evidenceNodeIds, ...record } = value;
    return { ...record, evidenceRefs: refs(`asset ${value.id}`, evidenceNodeIds) };
  };
  return TianwangAssetAnalysisSchema.parse({
    ...draft,
    opening: materializeEvidenceRecord(draft.opening, refs("opening analysis", draft.opening.evidenceNodeIds)),
    worldview: materializeEvidenceRecord(draft.worldview, refs("worldview profile", draft.worldview.evidenceNodeIds)),
    style: materializeEvidenceRecord(draft.style, refs("style profile", draft.style.evidenceNodeIds)),
    foreshadows: draft.foreshadows.map((item) => materializeEvidenceRecord(
      item,
      refs(`foreshadow ${item.id}`, item.evidenceNodeIds),
    )),
    domain: {
      ...Object.fromEntries(Object.entries(draft.domain).filter(([key]) => !["characters", "factions", "locations", "artifacts", "rules", "resources", "relations", "timelines"].includes(key)).map(([key, value]) => [key, Array.isArray(value) ? value.map(item => { const parsed = TianwangDomainAssetDraftSchema.safeParse(item); return parsed.success ? domain(parsed.data) : item; }) : value])),
      characters: draft.domain.characters.map(domain),
      factions: draft.domain.factions.map(domain),
      locations: draft.domain.locations.map(domain),
      artifacts: draft.domain.artifacts.map(domain),
      rules: draft.domain.rules.map(domain),
      resources: draft.domain.resources.map(domain),
      relations: draft.domain.relations.map(domain),
      timelines: draft.domain.timelines.map(domain),
    },
  });
}

export function createTianwangCompleteAssetBundle(input: {
  readonly analysis: TianwangAssetAnalysis;
  readonly reverseOutline: ReadonlyArray<TianwangReverseConclusion>;
}): TianwangCompleteAssetBundle {
  return TianwangCompleteAssetBundleSchema.parse({
    schemaVersion: 1,
    ...TianwangAssetAnalysisSchema.parse(input.analysis),
    reverseOutline: input.reverseOutline,
  });
}

export function flattenTianwangDomainAssets(bundle: TianwangCompleteAssetBundle): ReadonlyArray<TianwangDomainAsset> {
  const validated = TianwangCompleteAssetBundleSchema.parse(bundle);
  return [
    ...tianwangDomainAssets(validated),
    ...validated.domain.relations.map((relation) => TianwangDomainAssetSchema.parse({
      ...relation,
      id: relation.id,
      type: "relation",
      name: relation.kind,
      summary: relation.summary,
      evidenceRefs: relation.evidenceRefs,
    })),
  ];
}

export function tianwangDomainAssets(bundle: { readonly domain: TianwangAssetAnalysisValue["domain"] }) {
  return Object.entries(bundle.domain).flatMap(([key, value]) => {
    if (key === "relations" || !Array.isArray(value)) return [];
    return value.flatMap(item => { const parsed = TianwangDomainAssetSchema.safeParse(item); return parsed.success ? [parsed.data] : []; });
  });
}

function materializeEvidenceRecord<Value extends { readonly evidenceNodeIds: ReadonlyArray<string> }>(
  value: Value,
  evidenceRefs: ReadonlyArray<z.infer<typeof StoryEvidenceRefSchema>>,
) {
  const { evidenceNodeIds: _evidenceNodeIds, ...record } = value;
  return { ...record, evidenceRefs };
}
