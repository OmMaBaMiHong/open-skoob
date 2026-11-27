import { randomUUID } from "node:crypto";
import neo4j from "neo4j-driver";
import { describe, it, expect } from "vitest";
import { weaverHandler, type MasterHandlerDeps, type GraphWritePort } from "./deconstruction-masters.js";
import { listAssetCategories, readAssetPage } from "./deconstruction-view.js";
import type { MasterContext } from "@skoob/core";

describe.runIf(process.env.RUN_NEO4J_TESTS === "1")("incremental structure against Neo4j", () => {
  it("shows partial results, resumes saved calls, and excludes candidates from completed coverage", async () => {
    const driver = neo4j.driver(process.env.SKOOB_NEO4J_URI ?? process.env.NEO4J_URI!, neo4j.auth.basic(
      process.env.SKOOB_NEO4J_USER ?? process.env.NEO4J_USER ?? "neo4j",
      process.env.SKOOB_NEO4J_PASSWORD ?? process.env.NEO4J_PASSWORD!,
    ));
    const graphId = `test-incremental-${randomUUID()}`;
    const query = async (cypher: string, params: Record<string, unknown> = {}) => {
      const session = driver.session();
      try { return (await session.run(cypher, params)).records.map(r => r.toObject()); }
      finally { await session.close(); }
    };
    const graph: GraphWritePort = { executeWrite: query, executeRead: query as GraphWritePort["executeRead"] };
    const ctx = { slug: graphId, shouldStop: async () => false, report: async () => {}, reportUsage: async () => {} } as unknown as MasterContext;
    let calls = 0, volumeCalls = 0, fail = true;
    const deps = { graph, graphId, sourceRevision: "fixture-v1", analyzer: {
      scoreEmotion: async () => { throw new Error("known emotion scores must be reused"); },
      summarizeCycle: async () => {
        calls++;
        if (fail && calls === 8) throw new Error("fixture interruption");
        return { title: `循环 ${calls}`, summary: "发生冲突并达成阶段目标", goal: "求生", coreConflict: "追捕",
          startState: "被困", endState: "脱困", escalations: "暴露身份\n遭遇追捕", midpointReversal: "获得援手",
          climax: "突围", settlement: "付出代价", nextHook: "追查幕后" };
      },
      summarizeVolume: async () => { volumeCalls++; return { title: "求生卷", goal: "脱困", stageGoal: "追查幕后",
        coreConflict: "追捕", startState: "被困", endState: "脱困", turningPoint: "获得援手", remainingGoal: "追凶",
        volume: { name: "求生卷", region: "边城", factions: "巡卫", constraints: "封城" } }; },
      reverseOutline: async () => ["story-engine", "protagonist-contract", "power-ladder", "major-thread", "ending-state"]
        .map(kind => ({ id: kind, kind, title: kind, summary: "全书结论" })),
    } } as unknown as MasterHandlerDeps;
    try {
      await query(`CREATE (g:Graph {graph_id:$graphId}) WITH g UNWIND range(1,120) AS number
        CREATE (c:Chapter {graph_id:$graphId, chapter_id:toString(number), number:number,
          summary:'章节剧情', emotion_intensity:5, place:'边城'}) CREATE (g)-[:HAS_CHAPTER]->(c)`, { graphId });
      await expect(weaverHandler(deps)(ctx)).rejects.toThrow("fixture interruption");
      const cycles = await readAssetPage(graph, graphId, "cycles");
      expect(cycles.items).toHaveLength(8);
      expect(cycles.items.filter(c => c.kind?.includes("候选边界"))).toHaveLength(1);
      expect(cycles.items[0]?.fields?.find(f => f.label === "升级过程")?.value).toBe("暴露身份\n遭遇追捕");
      expect((await readAssetPage(graph, graphId, "outlines")).items[0]?.kind).toBe("草稿 · 卷纲草稿");
      expect((await readAssetPage(graph, graphId, "volumes")).items).toHaveLength(1);
      const partial = await query(`MATCH (c:Cycle {graph_id:$graphId})-[:COVERS]->(ch) WHERE coalesce(c.current,true)
        RETURN count(DISTINCT ch) AS n`, { graphId });
      expect(partial[0]!.n.toNumber()).toBe(105);
      fail = false;
      await weaverHandler(deps)(ctx);
      expect(calls).toBe(9);
      expect(volumeCalls).toBe(2);
      const categories = await listAssetCategories(graph, graphId);
      expect(categories.find(c => c.kind === "outlines")?.count).toBe(5);
      expect(categories.find(c => c.kind === "volumes")?.count).toBe(2);
      expect((await readAssetPage(graph, graphId, "outlines")).items).toHaveLength(5);
      expect((await readAssetPage(graph, graphId, "cycles")).items.every(c => !c.kind?.includes("候选边界"))).toBe(true);
      // Superseded source results remain recoverable but do not appear as current output.
      await query(`CREATE (:Outline {graph_id:$graphId, kind:'old', current:false})`, { graphId });
      expect((await listAssetCategories(graph, graphId)).find(c => c.kind === "outlines")?.count).toBe(5);
    } finally {
      await query("MATCH (n {graph_id:$graphId}) DETACH DELETE n", { graphId });
      await driver.close();
    }
  }, 30_000);
});
