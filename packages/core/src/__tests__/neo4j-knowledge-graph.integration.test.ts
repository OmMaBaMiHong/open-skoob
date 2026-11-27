import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as core from "../index.js";

interface StoreLike {
  verifyConnectivity(): Promise<void>;
  initializeSchema(): Promise<void>;
  replaceProjection(projection: unknown): Promise<{ readonly nodeCount: number; readonly edgeCount: number }>;
  replaceSimulationProjection(projection: unknown): Promise<{ readonly nodeCount: number; readonly edgeCount: number }>;
  getGraph(graphId: string): Promise<{ readonly nodes: ReadonlyArray<{ readonly id: string }>; readonly edges: ReadonlyArray<{ readonly id: string }> } | null>;
  getNode(graphId: string, nodeId: string): Promise<{ readonly id: string; readonly label: string } | null>;
  neighbors(graphId: string, nodeId: string, limit?: number): Promise<ReadonlyArray<{ readonly node: { readonly id: string }; readonly edge: { readonly id: string } }>>;
  deleteGraph(graphId: string): Promise<void>;
  close(): Promise<void>;
}

// 需要本地 Neo4j:未配置 SKOOB_NEO4J_PASSWORD 时整组跳过(CI/无数据库环境)。
const neo4jAvailable = Boolean(process.env.SKOOB_NEO4J_PASSWORD?.trim());

describe.skipIf(!neo4jAvailable)("Neo4j knowledge-graph store", () => {
  it("persists an immutable projection idempotently and reads neighbors after reopening", async () => {
    const Store = Reflect.get(core, "Neo4jKnowledgeGraphStore") as unknown;
    expect(Store).toBeTypeOf("function");
    const password = requiredEnvironment("SKOOB_NEO4J_PASSWORD");
    const options = {
      uri: process.env.SKOOB_NEO4J_URI ?? "bolt://127.0.0.1:7687",
      username: process.env.SKOOB_NEO4J_USER ?? "neo4j",
      password,
      database: process.env.SKOOB_NEO4J_DATABASE ?? "neo4j",
    };
    const graphId = `skoob-integration-${randomUUID()}`;
    const projection = graphProjection(graphId);
    const first = new (Store as new (options: unknown) => StoreLike)(options);
    try {
      await first.verifyConnectivity();
      await first.initializeSchema();
      await expect(first.replaceProjection(projection)).resolves.toEqual({ nodeCount: 3, edgeCount: 1 });
      await expect(first.replaceProjection(projection)).resolves.toEqual({ nodeCount: 3, edgeCount: 1 });
      await expect(first.replaceProjection({ ...projection, assetGraphRevision: "d".repeat(64) }))
        .rejects.toThrow(/immutable|revision|content/iu);
      const simulation = simulationProjection(graphId);
      await expect(first.replaceSimulationProjection(simulation)).resolves.toEqual({ nodeCount: 2, edgeCount: 2 });
      await expect(first.replaceSimulationProjection(simulation)).resolves.toEqual({ nodeCount: 2, edgeCount: 2 });
      await expect(first.replaceSimulationProjection({ ...simulation, sourceRevision: "f".repeat(64) }))
        .rejects.toThrow(/revision/iu);
    } finally {
      await first.close();
    }

    const reopened = new (Store as new (options: unknown) => StoreLike)(options);
    try {
      const graph = await reopened.getGraph(graphId);
      expect(graph?.nodes.map((node) => node.id).sort()).toEqual([
        "asset:hero",
        "index:scene-1",
        "seed:book-1",
        "simulation:run-1",
        "simulation:run-1:post:post-1",
      ]);
      expect(graph?.edges.map((edge) => edge.id).sort()).toEqual([
        "edge:hero-evidence",
        "simulation-edge:CONTAINS:simulation:run-1:simulation:run-1:post:post-1",
        "simulation-edge:DRIVES:seed:book-1:simulation:run-1",
      ]);
      await expect(reopened.getNode(graphId, "asset:hero")).resolves.toMatchObject({
        id: "asset:hero",
        label: "主角",
      });
      await expect(reopened.getNode(graphId, "missing")).resolves.toBeNull();
      await expect(reopened.neighbors(graphId, "asset:hero")).resolves.toEqual([
        expect.objectContaining({
          node: expect.objectContaining({ id: "index:scene-1" }),
          edge: expect.objectContaining({ id: "edge:hero-evidence" }),
        }),
      ]);
      await expect(reopened.neighbors(graphId, "simulation:run-1")).resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({
          node: expect.objectContaining({ id: "seed:book-1" }),
          edge: expect.objectContaining({ type: "DRIVES" }),
        }),
        expect.objectContaining({
          node: expect.objectContaining({ id: "simulation:run-1:post:post-1" }),
          edge: expect.objectContaining({ type: "CONTAINS" }),
        }),
      ]));
    } finally {
      await reopened.deleteGraph(graphId);
      await reopened.close();
    }
  });
});

function graphProjection(graphId: string) {
  return {
    schemaVersion: 1 as const,
    graphId,
    bookId: "book-1",
    sourceRevision: "a".repeat(64),
    indexRevision: "b".repeat(64),
    assetGraphRevision: "c".repeat(64),
    nodes: [
      {
        id: "asset:hero",
        kind: "entity" as const,
        label: "主角",
        labels: ["Entity", "Character"],
        properties: { importance: 10 },
      },
      {
        id: "seed:book-1",
        kind: "seed" as const,
        label: "来源种子",
        labels: ["SourceSeed"],
        properties: { seedId: "seed-1" },
      },
      {
        id: "index:scene-1",
        kind: "index" as const,
        label: "第一幕",
        labels: ["NovelIndex", "ChapterEvidence"],
        properties: { sourcePath: "chapters/1.md", startOffset: 0, endOffset: 10 },
      },
    ],
    edges: [{
      id: "edge:hero-evidence",
      sourceId: "asset:hero",
      targetId: "index:scene-1",
      type: "EVIDENCED_BY" as const,
      properties: { relationType: "evidenced-by" },
    }],
  };
}

function simulationProjection(graphId: string) {
  return {
    schemaVersion: 1 as const,
    graphId,
    runId: "run-1",
    sourceRevision: "a".repeat(64),
    indexRevision: "b".repeat(64),
    assetGraphRevision: "c".repeat(64),
    checkpointRevision: "d".repeat(64),
    sourceSeedNodeId: "seed:book-1",
    nodes: [
      {
        id: "simulation:run-1",
        kind: "simulation" as const,
        label: "天衍推演 run-1",
        labels: ["Simulation"],
        properties: { completedRound: 1 },
      },
      {
        id: "simulation:run-1:post:post-1",
        kind: "post" as const,
        label: "雨城消息",
        labels: ["SocialPost", "Twitter"],
        properties: { postId: "post-1" },
      },
    ],
    edges: [
      {
        id: "simulation-edge:DRIVES:seed:book-1:simulation:run-1",
        sourceId: "seed:book-1",
        targetId: "simulation:run-1",
        type: "DRIVES" as const,
        properties: {},
      },
      {
        id: "simulation-edge:CONTAINS:simulation:run-1:simulation:run-1:post:post-1",
        sourceId: "simulation:run-1",
        targetId: "simulation:run-1:post:post-1",
        type: "CONTAINS" as const,
        properties: {},
      },
    ],
  };
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for the Neo4j integration test.`);
  return value;
}
