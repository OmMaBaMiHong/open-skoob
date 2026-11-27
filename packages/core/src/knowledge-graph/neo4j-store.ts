import { createHash } from "node:crypto";
import neo4j, { type Driver } from "neo4j-driver";
import {
  KnowledgeGraphEdgeSchema,
  KnowledgeGraphNodeSchema,
  KnowledgeGraphProjectionSchema,
  KnowledgeGraphSimulationProjectionSchema,
  type KnowledgeGraphEdge,
  type KnowledgeGraphNode,
  type KnowledgeGraphProjection,
  type KnowledgeGraphSimulationProjection,
} from "./model.js";

export interface Neo4jKnowledgeGraphStoreOptions {
  readonly uri: string;
  readonly username: string;
  readonly password: string;
  readonly database?: string;
}

export interface KnowledgeGraphNeighbor {
  readonly node: KnowledgeGraphNode;
  readonly edge: KnowledgeGraphEdge;
  readonly direction: "out" | "in";
}

export class Neo4jKnowledgeGraphStore {
  private readonly driver: Driver;
  private readonly database: string;

  constructor(options: Neo4jKnowledgeGraphStoreOptions) {
    if (!options.uri.trim() || !options.username.trim() || !options.password) {
      throw new Error("Neo4j URI, username and password are required.");
    }
    this.driver = neo4j.driver(options.uri, neo4j.auth.basic(options.username, options.password));
    this.database = options.database?.trim() || "neo4j";
  }

  async verifyConnectivity(): Promise<void> {
    await this.driver.verifyConnectivity({ database: this.database });
  }

  async initializeSchema(): Promise<void> {
    const statements = [
      "CREATE CONSTRAINT skoob_knowledge_graph_id IF NOT EXISTS FOR (g:SkoobKnowledgeGraph) REQUIRE g.id IS UNIQUE",
      "CREATE CONSTRAINT skoob_knowledge_node_identity IF NOT EXISTS FOR (n:SkoobKnowledgeNode) REQUIRE (n.graphId, n.id) IS UNIQUE",
      "CREATE CONSTRAINT skoob_simulation_projection_identity IF NOT EXISTS FOR (s:SkoobSimulationProjection) REQUIRE (s.graphId, s.runId) IS UNIQUE",
      "CREATE INDEX skoob_knowledge_node_kind IF NOT EXISTS FOR (n:SkoobKnowledgeNode) ON (n.graphId, n.kind)",
      "CREATE INDEX skoob_knowledge_edge_identity IF NOT EXISTS FOR ()-[r:SKOOB_KG_EDGE]-() ON (r.graphId, r.id)",
      /*
       * 拆书图谱的唯一约束（P1-5）。
       *
       * 之前全靠 `(graph_id, 主键)` 的 MERGE 纪律兜底——纪律是给人看的，
       * 约束才是给数据库看的。并发写或旧路径残留一旦撞上，没有约束就是
       * 静默双节点，门禁数出来的数从此对不上。
       */
      "CREATE CONSTRAINT skoob_analysis_unit_id IF NOT EXISTS FOR (u:AnalysisUnit) REQUIRE u.id IS UNIQUE",
      "CREATE INDEX skoob_analysis_unit_scope IF NOT EXISTS FOR (u:AnalysisUnit) ON (u.graph_id, u.source_revision, u.stage, u.status)",
      "CREATE INDEX skoob_observation_scope IF NOT EXISTS FOR (o:WritingObservation) ON (o.graph_id, o.source_revision, o.stage)",
      "CREATE INDEX skoob_concept_dimension IF NOT EXISTS FOR (c:WritingConcept) ON (c.dimension, c.normalized_label)",
      "CREATE CONSTRAINT skoob_writing_concept_id IF NOT EXISTS FOR (c:WritingConcept) REQUIRE c.id IS UNIQUE",
      "CREATE CONSTRAINT skoob_writing_observation_id IF NOT EXISTS FOR (o:WritingObservation) REQUIRE o.id IS UNIQUE",
      "CREATE CONSTRAINT skoob_decon_graph_id IF NOT EXISTS FOR (g:Graph) REQUIRE g.graph_id IS UNIQUE",
      "CREATE CONSTRAINT skoob_decon_entity_uid IF NOT EXISTS FOR (e:Entity) REQUIRE (e.graph_id, e.entity_uid) IS UNIQUE",
      "DROP CONSTRAINT skoob_decon_entity_identity IF EXISTS",
      "CREATE INDEX skoob_decon_entity_name IF NOT EXISTS FOR (e:Entity) ON (e.graph_id, e.name)",
      "CREATE RANGE INDEX entity_graph_id IF NOT EXISTS FOR (n:Entity) ON (n.graph_id)",
      "CREATE RANGE INDEX entity_graph_agent_uid IF NOT EXISTS FOR (n:Entity) ON (n.graph_id, n.agent_uid)",
      "CREATE RANGE INDEX graph_legacy_id IF NOT EXISTS FOR (g:Graph) ON (g.id)",
      "CREATE CONSTRAINT skoob_decon_chapter_identity IF NOT EXISTS FOR (c:Chapter) REQUIRE (c.graph_id, c.number) IS UNIQUE",
      "CREATE CONSTRAINT skoob_decon_volume_identity IF NOT EXISTS FOR (v:Volume) REQUIRE (v.graph_id, v.name) IS UNIQUE",
      "CREATE CONSTRAINT skoob_decon_cycle_identity IF NOT EXISTS FOR (c:Cycle) REQUIRE (c.graph_id, c.cycle_id) IS UNIQUE",
      "CREATE CONSTRAINT skoob_decon_arc_identity IF NOT EXISTS FOR (a:Arc) REQUIRE (a.graph_id, a.arc_id) IS UNIQUE",
      "CREATE CONSTRAINT skoob_decon_outline_identity IF NOT EXISTS FOR (o:Outline) REQUIRE (o.graph_id, o.outline_id) IS UNIQUE",
      "CREATE CONSTRAINT skoob_decon_foreshadow_identity IF NOT EXISTS FOR (f:Foreshadow) REQUIRE (f.graph_id, f.foreshadow_id) IS UNIQUE",
    ];
    const session = this.driver.session({ database: this.database });
    try {
      for (const statement of statements) await session.run(statement);
    } finally {
      await session.close();
    }
  }

  async replaceProjection(
    value: KnowledgeGraphProjection,
  ): Promise<{ readonly nodeCount: number; readonly edgeCount: number }> {
    const projection = KnowledgeGraphProjectionSchema.parse(value);
    const projectionSha256 = digestProjection(projection);
    const existing = await this.graphMetadata(projection.graphId);
    if (existing) {
      if (
        existing.sourceRevision !== projection.sourceRevision
        || existing.indexRevision !== projection.indexRevision
        || existing.assetGraphRevision !== projection.assetGraphRevision
        || existing.projectionSha256 !== projectionSha256
      ) {
        throw new Error(`Neo4j knowledge graph ${projection.graphId} is immutable and its revision or content changed.`);
      }
      return { nodeCount: existing.nodeCount, edgeCount: existing.edgeCount };
    }

    const session = this.driver.session({ database: this.database });
    try {
      await session.executeWrite(async (transaction) => {
        await transaction.run(
          `CREATE (g:SkoobKnowledgeGraph {
            id: $graphId,
            schemaVersion: $schemaVersion,
            bookId: $bookId,
            sourceRevision: $sourceRevision,
            indexRevision: $indexRevision,
            assetGraphRevision: $assetGraphRevision,
            projectionSha256: $projectionSha256,
            nodeCount: $nodeCount,
            edgeCount: $edgeCount,
            createdAt: datetime()
          })`,
          {
            graphId: projection.graphId,
            schemaVersion: projection.schemaVersion,
            bookId: projection.bookId,
            sourceRevision: projection.sourceRevision,
            indexRevision: projection.indexRevision,
            assetGraphRevision: projection.assetGraphRevision,
            projectionSha256,
            nodeCount: projection.nodes.length,
            edgeCount: projection.edges.length,
          },
        );
        await transaction.run(
          `UNWIND $nodes AS row
           MATCH (g:SkoobKnowledgeGraph {id: $graphId})
           CREATE (n:SkoobKnowledgeNode {
             graphId: $graphId,
             id: row.id,
             kind: row.kind,
             label: row.label,
             labels: row.labels,
             propertiesJson: row.propertiesJson
           })
           CREATE (g)-[:HAS_NODE]->(n)`,
          { graphId: projection.graphId, nodes: projection.nodes.map(storedNode) },
        );
        await transaction.run(
          `UNWIND $edges AS row
           MATCH (source:SkoobKnowledgeNode {graphId: $graphId, id: row.sourceId})
           MATCH (target:SkoobKnowledgeNode {graphId: $graphId, id: row.targetId})
           CREATE (source)-[:SKOOB_KG_EDGE {
             graphId: $graphId,
             id: row.id,
             type: row.type,
             propertiesJson: row.propertiesJson
           }]->(target)`,
          { graphId: projection.graphId, edges: projection.edges.map(storedEdge) },
        );
      });
    } finally {
      await session.close();
    }
    return { nodeCount: projection.nodes.length, edgeCount: projection.edges.length };
  }

  async getGraph(graphId: string): Promise<KnowledgeGraphProjection | null> {
    const metadata = await this.graphMetadata(graphId);
    if (!metadata) return null;
    const session = this.driver.session({ database: this.database });
    try {
      const nodeResult = await session.run(
        `MATCH (n:SkoobKnowledgeNode {graphId: $graphId})
         RETURN n.id AS id, n.kind AS kind, n.label AS label, n.labels AS labels,
                n.propertiesJson AS propertiesJson
         ORDER BY n.id`,
        { graphId },
      );
      const edgeResult = await session.run(
        `MATCH (source:SkoobKnowledgeNode {graphId: $graphId})-[edge:SKOOB_KG_EDGE {graphId: $graphId}]->(target)
         RETURN edge.id AS id, source.id AS sourceId, target.id AS targetId,
                edge.type AS type, edge.propertiesJson AS propertiesJson
         ORDER BY edge.id`,
        { graphId },
      );
      return KnowledgeGraphProjectionSchema.parse({
        schemaVersion: 1,
        graphId,
        bookId: metadata.bookId,
        sourceRevision: metadata.sourceRevision,
        indexRevision: metadata.indexRevision,
        assetGraphRevision: metadata.assetGraphRevision,
        nodes: nodeResult.records.map((record) => KnowledgeGraphNodeSchema.parse({
          id: record.get("id"),
          kind: record.get("kind"),
          label: record.get("label"),
          labels: record.get("labels"),
          properties: parseProperties(record.get("propertiesJson")),
        })),
        edges: edgeResult.records.map((record) => KnowledgeGraphEdgeSchema.parse({
          id: record.get("id"),
          sourceId: record.get("sourceId"),
          targetId: record.get("targetId"),
          type: record.get("type"),
          properties: parseProperties(record.get("propertiesJson")),
        })),
      });
    } finally {
      await session.close();
    }
  }

  async replaceSimulationProjection(
    value: KnowledgeGraphSimulationProjection,
  ): Promise<{ readonly nodeCount: number; readonly edgeCount: number }> {
    const projection = KnowledgeGraphSimulationProjectionSchema.parse(value);
    const graph = await this.graphMetadata(projection.graphId);
    if (!graph) throw new Error(`Neo4j knowledge graph ${projection.graphId} does not exist.`);
    if (
      graph.sourceRevision !== projection.sourceRevision
      || graph.indexRevision !== projection.indexRevision
      || graph.assetGraphRevision !== projection.assetGraphRevision
    ) {
      throw new Error(`Tianyan simulation ${projection.runId} does not match graph ${projection.graphId} revisions.`);
    }
    const projectionSha256 = digestProjection(projection);
    const existing = await this.simulationMetadata(projection.graphId, projection.runId);
    if (existing?.checkpointRevision === projection.checkpointRevision) {
      if (existing.projectionSha256 !== projectionSha256) {
        throw new Error(`Tianyan simulation ${projection.runId} checkpoint content changed without a revision change.`);
      }
      return { nodeCount: existing.nodeCount, edgeCount: existing.edgeCount };
    }

    const dynamicNodeIds = new Set(projection.nodes.map((node) => node.id));
    const externalNodeIds = [...new Set(projection.edges.flatMap((edge) => [edge.sourceId, edge.targetId]))]
      .filter((nodeId) => !dynamicNodeIds.has(nodeId));
    const session = this.driver.session({ database: this.database });
    try {
      await session.executeWrite(async (transaction) => {
        const collisionResult = await transaction.run(
          `UNWIND $nodeIds AS nodeId
           MATCH (node:SkoobKnowledgeNode {graphId: $graphId, id: nodeId})
           WHERE NOT node:SkoobSimulationNode OR node.simulationRunId <> $runId
           RETURN collect(node.id) AS nodeIds`,
          { graphId: projection.graphId, runId: projection.runId, nodeIds: [...dynamicNodeIds] },
        );
        const collisions = stringArray(collisionResult.records[0]?.get("nodeIds"));
        if (collisions.length > 0) {
          throw new Error(`Tianyan simulation nodes collide with immutable graph nodes: ${collisions.join(", ")}.`);
        }
        const externalResult = await transaction.run(
          `UNWIND $nodeIds AS nodeId
           OPTIONAL MATCH (node:SkoobKnowledgeNode {graphId: $graphId, id: nodeId})
           WHERE NOT node:SkoobSimulationNode
           RETURN collect(node.id) AS nodeIds`,
          { graphId: projection.graphId, nodeIds: externalNodeIds },
        );
        const existingExternalIds = new Set(stringArray(externalResult.records[0]?.get("nodeIds")));
        const missingExternalIds = externalNodeIds.filter((nodeId) => !existingExternalIds.has(nodeId));
        if (missingExternalIds.length > 0) {
          throw new Error(`Tianyan simulation graph has missing external endpoints: ${missingExternalIds.join(", ")}.`);
        }
        const seedResult = await transaction.run(
          `MATCH (seed:SkoobKnowledgeNode {graphId: $graphId, id: $sourceSeedNodeId, kind: "seed"})
           WHERE NOT seed:SkoobSimulationNode
           RETURN count(seed) AS count`,
          { graphId: projection.graphId, sourceSeedNodeId: projection.sourceSeedNodeId },
        );
        if (integerValue(seedResult.records[0]?.get("count")) !== 1) {
          throw new Error(`Tianyan source seed ${projection.sourceSeedNodeId} is missing from graph ${projection.graphId}.`);
        }

        await transaction.run(
          `MATCH (simulation:SkoobSimulationProjection {graphId: $graphId, runId: $runId})
           OPTIONAL MATCH (simulation)-[:HAS_SIMULATION_NODE]->(node:SkoobSimulationNode)
           DETACH DELETE node, simulation`,
          { graphId: projection.graphId, runId: projection.runId },
        );
        await transaction.run(
          `MATCH (graph:SkoobKnowledgeGraph {id: $graphId})
           CREATE (simulation:SkoobSimulationProjection {
             graphId: $graphId,
             runId: $runId,
             sourceRevision: $sourceRevision,
             indexRevision: $indexRevision,
             assetGraphRevision: $assetGraphRevision,
             checkpointRevision: $checkpointRevision,
             projectionSha256: $projectionSha256,
             sourceSeedNodeId: $sourceSeedNodeId,
             nodeCount: $nodeCount,
             edgeCount: $edgeCount,
             createdAt: datetime()
           })
           CREATE (graph)-[:HAS_SIMULATION]->(simulation)`,
          {
            graphId: projection.graphId,
            runId: projection.runId,
            sourceRevision: projection.sourceRevision,
            indexRevision: projection.indexRevision,
            assetGraphRevision: projection.assetGraphRevision,
            checkpointRevision: projection.checkpointRevision,
            projectionSha256,
            sourceSeedNodeId: projection.sourceSeedNodeId,
            nodeCount: projection.nodes.length,
            edgeCount: projection.edges.length,
          },
        );
        await transaction.run(
          `UNWIND $nodes AS row
           MATCH (graph:SkoobKnowledgeGraph {id: $graphId})
           MATCH (simulation:SkoobSimulationProjection {graphId: $graphId, runId: $runId})
           CREATE (node:SkoobKnowledgeNode:SkoobSimulationNode {
             graphId: $graphId,
             simulationRunId: $runId,
             id: row.id,
             kind: row.kind,
             label: row.label,
             labels: row.labels,
             propertiesJson: row.propertiesJson
           })
           CREATE (graph)-[:HAS_NODE]->(node)
           CREATE (simulation)-[:HAS_SIMULATION_NODE]->(node)`,
          { graphId: projection.graphId, runId: projection.runId, nodes: projection.nodes.map(storedNode) },
        );
        await transaction.run(
          `UNWIND $edges AS row
           MATCH (source:SkoobKnowledgeNode {graphId: $graphId, id: row.sourceId})
           MATCH (target:SkoobKnowledgeNode {graphId: $graphId, id: row.targetId})
           CREATE (source)-[:SKOOB_KG_EDGE {
             graphId: $graphId,
             simulationRunId: $runId,
             id: row.id,
             type: row.type,
             propertiesJson: row.propertiesJson
           }]->(target)`,
          { graphId: projection.graphId, runId: projection.runId, edges: projection.edges.map(storedEdge) },
        );
      });
    } finally {
      await session.close();
    }
    return { nodeCount: projection.nodes.length, edgeCount: projection.edges.length };
  }

  async getNode(graphId: string, nodeId: string): Promise<KnowledgeGraphNode | null> {
    const session = this.driver.session({ database: this.database });
    try {
      const result = await session.run(
        `MATCH (n:SkoobKnowledgeNode {graphId: $graphId, id: $nodeId})
         RETURN n.id AS id, n.kind AS kind, n.label AS label, n.labels AS labels,
                n.propertiesJson AS propertiesJson`,
        { graphId, nodeId },
      );
      const record = result.records[0];
      if (!record) return null;
      return KnowledgeGraphNodeSchema.parse({
        id: record.get("id"),
        kind: record.get("kind"),
        label: record.get("label"),
        labels: record.get("labels"),
        properties: parseProperties(record.get("propertiesJson")),
      });
    } finally {
      await session.close();
    }
  }

  async neighbors(graphId: string, nodeId: string, limit = 100): Promise<ReadonlyArray<KnowledgeGraphNeighbor>> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new Error("Neo4j neighbor limit must be between 1 and 1000.");
    }
    const session = this.driver.session({ database: this.database });
    try {
      const result = await session.run(
        `MATCH (origin:SkoobKnowledgeNode {graphId: $graphId, id: $nodeId})-[edge:SKOOB_KG_EDGE {graphId: $graphId}]-(neighbor)
         RETURN neighbor.id AS id, neighbor.kind AS kind, neighbor.label AS label,
                neighbor.labels AS labels, neighbor.propertiesJson AS nodePropertiesJson,
                edge.id AS edgeId, startNode(edge).id AS sourceId, endNode(edge).id AS targetId,
                edge.type AS edgeType, edge.propertiesJson AS edgePropertiesJson
         ORDER BY edge.id, neighbor.id
         LIMIT $limit`,
        { graphId, nodeId, limit: neo4j.int(limit) },
      );
      return result.records.map((record) => {
        const edge = KnowledgeGraphEdgeSchema.parse({
          id: record.get("edgeId"),
          sourceId: record.get("sourceId"),
          targetId: record.get("targetId"),
          type: record.get("edgeType"),
          properties: parseProperties(record.get("edgePropertiesJson")),
        });
        return {
          node: KnowledgeGraphNodeSchema.parse({
            id: record.get("id"),
            kind: record.get("kind"),
            label: record.get("label"),
            labels: record.get("labels"),
            properties: parseProperties(record.get("nodePropertiesJson")),
          }),
          edge,
          direction: edge.sourceId === nodeId ? "out" as const : "in" as const,
        };
      });
    } finally {
      await session.close();
    }
  }

  async deleteGraph(graphId: string): Promise<void> {
    const session = this.driver.session({ database: this.database });
    try {
      await session.executeWrite(async (transaction) => {
        await transaction.run("MATCH (n:SkoobKnowledgeNode {graphId: $graphId}) DETACH DELETE n", { graphId });
        await transaction.run("MATCH (g:SkoobKnowledgeGraph {id: $graphId}) DETACH DELETE g", { graphId });
      });
    } finally {
      await session.close();
    }
  }

  async close(): Promise<void> {
    await this.driver.close();
  }

  private async graphMetadata(graphId: string): Promise<{
    readonly bookId: string;
    readonly sourceRevision: string;
    readonly indexRevision: string;
    readonly assetGraphRevision: string;
    readonly projectionSha256: string;
    readonly nodeCount: number;
    readonly edgeCount: number;
  } | null> {
    const session = this.driver.session({ database: this.database });
    try {
      const result = await session.run(
        `MATCH (g:SkoobKnowledgeGraph {id: $graphId})
         RETURN g.bookId AS bookId, g.sourceRevision AS sourceRevision,
                g.indexRevision AS indexRevision, g.assetGraphRevision AS assetGraphRevision,
                g.projectionSha256 AS projectionSha256, g.nodeCount AS nodeCount, g.edgeCount AS edgeCount`,
        { graphId },
      );
      const record = result.records[0];
      if (!record) return null;
      return {
        bookId: record.get("bookId"),
        sourceRevision: record.get("sourceRevision"),
        indexRevision: record.get("indexRevision"),
        assetGraphRevision: record.get("assetGraphRevision"),
        projectionSha256: record.get("projectionSha256"),
        nodeCount: integerValue(record.get("nodeCount")),
        edgeCount: integerValue(record.get("edgeCount")),
      };
    } finally {
      await session.close();
    }
  }

  private async simulationMetadata(graphId: string, runId: string): Promise<{
    readonly checkpointRevision: string;
    readonly projectionSha256: string;
    readonly nodeCount: number;
    readonly edgeCount: number;
  } | null> {
    const session = this.driver.session({ database: this.database });
    try {
      const result = await session.run(
        `MATCH (simulation:SkoobSimulationProjection {graphId: $graphId, runId: $runId})
         RETURN simulation.checkpointRevision AS checkpointRevision,
                simulation.projectionSha256 AS projectionSha256,
                simulation.nodeCount AS nodeCount, simulation.edgeCount AS edgeCount`,
        { graphId, runId },
      );
      const record = result.records[0];
      if (!record) return null;
      return {
        checkpointRevision: record.get("checkpointRevision"),
        projectionSha256: record.get("projectionSha256"),
        nodeCount: integerValue(record.get("nodeCount")),
        edgeCount: integerValue(record.get("edgeCount")),
      };
    } finally {
      await session.close();
    }
  }
}

function storedNode(node: KnowledgeGraphNode) {
  return { id: node.id, kind: node.kind, label: node.label, labels: node.labels, propertiesJson: JSON.stringify(node.properties) };
}

function storedEdge(edge: KnowledgeGraphEdge) {
  return { id: edge.id, sourceId: edge.sourceId, targetId: edge.targetId, type: edge.type, propertiesJson: JSON.stringify(edge.properties) };
}

function parseProperties(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") throw new Error("Neo4j graph properties must be stored as JSON text.");
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Neo4j graph properties must decode to an object.");
  }
  return parsed as Record<string, unknown>;
}

function integerValue(value: unknown): number {
  if (typeof value === "number") return value;
  if (neo4j.isInt(value)) return value.toNumber();
  throw new Error("Neo4j graph count is not an integer.");
}

function stringArray(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("Neo4j graph query did not return a string array.");
  }
  return value;
}

function digestProjection(projection: KnowledgeGraphProjection | KnowledgeGraphSimulationProjection): string {
  return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}
