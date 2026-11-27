import { z } from "zod";

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

export const KnowledgeGraphNodeSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["source", "index", "entity", "narrative", "seed", "simulation", "event", "action", "post", "comment"]),
  label: z.string().min(1),
  labels: z.array(z.string().min(1)).min(1),
  properties: z.record(z.string(), z.unknown()),
}).strict();

export const KnowledgeGraphEdgeSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  targetId: z.string().min(1),
  type: z.enum([
    "HAS_INDEX_ROOT",
    "HAS_CHILD",
    "EVIDENCED_BY",
    "RELATES_TO",
    "DRIVES",
    "DERIVED_FROM",
    "CONTAINS",
    "PERFORMED",
    "AUTHORED",
    "TARGETS",
    "REPLIED_TO",
    "CAUSED_BY",
  ]),
  properties: z.record(z.string(), z.unknown()),
}).strict();

export const KnowledgeGraphProjectionSchema = z.object({
  schemaVersion: z.literal(1),
  graphId: z.string().min(1),
  bookId: z.string().min(1),
  sourceRevision: Sha256Schema,
  indexRevision: Sha256Schema,
  assetGraphRevision: Sha256Schema,
  nodes: z.array(KnowledgeGraphNodeSchema).min(1),
  edges: z.array(KnowledgeGraphEdgeSchema),
}).strict().superRefine((graph, context) => {
  const nodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate knowledge graph node: ${node.id}` });
    }
    nodeIds.add(node.id);
  }
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate knowledge graph edge: ${edge.id}` });
    }
    edgeIds.add(edge.id);
    if (!nodeIds.has(edge.sourceId) || !nodeIds.has(edge.targetId)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `knowledge graph edge ${edge.id} is dangling` });
    }
  }
});

export const KnowledgeGraphSimulationProjectionSchema = z.object({
  schemaVersion: z.literal(1),
  graphId: z.string().min(1),
  runId: z.string().min(1),
  sourceRevision: Sha256Schema,
  indexRevision: Sha256Schema,
  assetGraphRevision: Sha256Schema,
  checkpointRevision: Sha256Schema,
  sourceSeedNodeId: z.string().min(1),
  nodes: z.array(KnowledgeGraphNodeSchema).min(1),
  edges: z.array(KnowledgeGraphEdgeSchema),
}).strict().superRefine((projection, context) => {
  const nodeIds = new Set<string>();
  for (const node of projection.nodes) {
    if (nodeIds.has(node.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate simulation graph node: ${node.id}` });
    }
    nodeIds.add(node.id);
  }
  const edgeIds = new Set<string>();
  for (const edge of projection.edges) {
    if (edgeIds.has(edge.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate simulation graph edge: ${edge.id}` });
    }
    edgeIds.add(edge.id);
  }
});

export type KnowledgeGraphNode = z.infer<typeof KnowledgeGraphNodeSchema>;
export type KnowledgeGraphEdge = z.infer<typeof KnowledgeGraphEdgeSchema>;
export type KnowledgeGraphProjection = z.infer<typeof KnowledgeGraphProjectionSchema>;
export type KnowledgeGraphSimulationProjection = z.infer<typeof KnowledgeGraphSimulationProjectionSchema>;
