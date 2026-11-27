import { z } from "zod";
import {
  StoryEvidenceRefSchema,
  TianwangSourceSeedDraftSchema,
} from "./deconstructor.js";
import {
  TianwangCompleteAssetBundleSchema,
  tianwangDomainAssets,
  type TianwangCompleteAssetBundle,
} from "./assets.js";

export const TianwangSourceSeedSchema = TianwangSourceSeedDraftSchema.omit({ evidenceNodeIds: true }).extend({
  schemaVersion: z.literal(1),
  evidenceRefs: z.array(StoryEvidenceRefSchema).min(1),
}).passthrough();
export type TianwangSourceSeed = z.infer<typeof TianwangSourceSeedSchema>;

export function createTianwangSourceSeed(input: {
  readonly bundle: TianwangCompleteAssetBundle;
  readonly draft: unknown;
  readonly narrativeUnits?: ReadonlyArray<{ readonly evidenceRefs: ReadonlyArray<z.infer<typeof StoryEvidenceRefSchema>> }>;
}): TianwangSourceSeed {
  const bundle = TianwangCompleteAssetBundleSchema.parse(input.bundle);
  const draft = TianwangSourceSeedDraftSchema.parse(input.draft);
  const assets = new Map(tianwangDomainAssets(bundle).map((asset) => [asset.id, asset]));
  requireAssetExists(draft.protagonistAssetIds, assets);
  requireAssetExists(draft.factionAssetIds, assets);
  requireAssetExists(draft.locationAssetIds, assets);
  requireAssetExists(draft.artifactAssetIds, assets);
  requireAssetExists(draft.ruleAssetIds, assets);
  const foreshadows = new Set(bundle.foreshadows.map((item) => item.id));
  for (const id of draft.unresolvedForeshadowIds) {
    if (!foreshadows.has(id)) throw new Error(`Tianwang source seed foreshadow ${id} not found.`);
  }
  const evidence = new Map<string, z.infer<typeof StoryEvidenceRefSchema>>();
  for (const record of [
    bundle.opening,
    bundle.worldview,
    bundle.style,
    ...bundle.foreshadows,
    ...tianwangDomainAssets(bundle),
    ...bundle.domain.relations,
    ...bundle.reverseOutline,
    ...(input.narrativeUnits ?? []),
  ]) {
    for (const ref of record.evidenceRefs) evidence.set(ref.nodeId, ref);
  }
  const evidenceRefs = draft.evidenceNodeIds.map((nodeId) => {
    const ref = evidence.get(nodeId);
    if (!ref) throw new Error(`Tianwang source seed evidence ${nodeId} not found.`);
    return ref;
  });
  const { evidenceNodeIds: _evidenceNodeIds, ...seed } = draft;
  return TianwangSourceSeedSchema.parse({ schemaVersion: 1, ...seed, evidenceRefs });
}

function requireAssetExists(
  ids: ReadonlyArray<string>,
  assets: ReadonlyMap<string, ReturnType<typeof tianwangDomainAssets>[number]>,
): void {
  for (const id of ids) {
    const asset = assets.get(id);
    if (!asset) throw new Error(`Tianwang source seed asset ${id} not found.`);
  }
}
