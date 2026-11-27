import { createHash } from "node:crypto";
import { z } from "zod";
import type { TianwangNarrativeUnit } from "./deconstructor.js";
import {
  TianwangCompleteAssetBundleSchema,
  tianwangDomainAssets,
  type TianwangCompleteAssetBundle,
} from "./assets.js";
import { TianwangSourceSeedSchema, type TianwangSourceSeed } from "./source-seed.js";

const GraphNodeSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["seed", "narrative-unit", "asset", "foreshadow", "reverse-outline", "evidence"]),
  label: z.string().min(1),
  recordId: z.string().min(1),
  assetId: z.string().min(1).optional(),
}).strict();
const GraphEdgeSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
  kind: z.string().min(1),
}).strict();

export const TianwangAssetGraphSchema = z.object({
  schemaVersion: z.literal(1),
  nodes: z.array(GraphNodeSchema).min(1),
  edges: z.array(GraphEdgeSchema),
}).strict().superRefine((graph, context) => {
  const nodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate graph node: ${node.id}` });
    nodeIds.add(node.id);
  }
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate graph edge: ${edge.id}` });
    edgeIds.add(edge.id);
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `dangling graph edge ${edge.id} references missing node` });
    }
  }
});
export type TianwangAssetGraph = z.infer<typeof TianwangAssetGraphSchema>;

export function buildTianwangAssetGraph(input: {
  readonly bundle: TianwangCompleteAssetBundle;
  readonly seed: TianwangSourceSeed;
  readonly narrativeUnits: ReadonlyArray<TianwangNarrativeUnit>;
}): TianwangAssetGraph {
  const bundle = TianwangCompleteAssetBundleSchema.parse(input.bundle);
  const seed = TianwangSourceSeedSchema.parse(input.seed);
  const nodes: z.infer<typeof GraphNodeSchema>[] = [{
    id: `seed:${seed.id}`,
    kind: "seed",
    label: seed.title,
    recordId: seed.id,
  }];
  const edges: z.infer<typeof GraphEdgeSchema>[] = [];
  const evidence = new Map<string, string>();
  const addEvidence = (recordNodeId: string, refs: ReadonlyArray<{ readonly nodeId: string }>) => {
    for (const ref of refs) {
      evidence.set(ref.nodeId, ref.nodeId);
      edges.push({
        id: `${recordNodeId}->evidence:${ref.nodeId}`,
        source: recordNodeId,
        target: `evidence:${ref.nodeId}`,
        kind: "evidenced-by",
      });
    }
  };
  addEvidence(`seed:${seed.id}`, seed.evidenceRefs);
  for (const unit of input.narrativeUnits) {
    const id = `narrative:${unit.id}`;
    nodes.push({ id, kind: "narrative-unit", label: unit.title, recordId: unit.id });
    addEvidence(id, unit.evidenceRefs);
  }
  for (const asset of tianwangDomainAssets(bundle)) {
    const id = `asset:${asset.id}`;
    nodes.push({ id, kind: "asset", label: asset.name, recordId: asset.id, assetId: asset.id });
    addEvidence(id, asset.evidenceRefs);
  }
  for (const foreshadow of bundle.foreshadows) {
    const id = `foreshadow:${foreshadow.id}`;
    nodes.push({ id, kind: "foreshadow", label: foreshadow.title, recordId: foreshadow.id });
    addEvidence(id, foreshadow.evidenceRefs);
  }
  for (const outline of bundle.reverseOutline) {
    const id = `outline:${outline.id}`;
    nodes.push({ id, kind: "reverse-outline", label: outline.title, recordId: outline.id });
    addEvidence(id, outline.evidenceRefs);
  }
  for (const assetId of seed.protagonistAssetIds) {
    edges.push(seedEdge(seed.id, assetId, "protagonist"));
  }
  for (const assetId of [
    ...seed.factionAssetIds,
    ...seed.locationAssetIds,
    ...seed.artifactAssetIds,
    ...seed.ruleAssetIds,
  ]) {
    edges.push(seedEdge(seed.id, assetId, "seed-context"));
  }
  for (const relation of bundle.domain.relations) {
    edges.push({
      id: `relation:${relation.id}`,
      source: `asset:${relation.sourceAssetId}`,
      target: `asset:${relation.targetAssetId}`,
      kind: relation.kind,
    });
    addEvidence(`asset:${relation.sourceAssetId}`, relation.evidenceRefs);
  }
  nodes.push(...[...evidence.keys()].sort().map((nodeId) => ({
    id: `evidence:${nodeId}`,
    kind: "evidence" as const,
    label: nodeId,
    recordId: nodeId,
  })));
  return TianwangAssetGraphSchema.parse({
    schemaVersion: 1,
    nodes: nodes.sort((left, right) => left.id.localeCompare(right.id)),
    edges: uniqueEdges(edges).sort((left, right) => left.id.localeCompare(right.id)),
  });
}

export function tianwangAssetGraphRevision(graph: TianwangAssetGraph): string {
  const validated = TianwangAssetGraphSchema.parse(graph);
  return createHash("sha256").update(JSON.stringify(validated)).digest("hex");
}

function seedEdge(seedId: string, assetId: string, kind: string): z.infer<typeof GraphEdgeSchema> {
  return {
    id: `seed:${seedId}->asset:${assetId}:${kind}`,
    source: `seed:${seedId}`,
    target: `asset:${assetId}`,
    kind,
  };
}

function uniqueEdges(edges: ReadonlyArray<z.infer<typeof GraphEdgeSchema>>) {
  return [...new Map(edges.map((edge) => [edge.id, edge])).values()];
}
