import { createHash } from "node:crypto";
import type { GraphWritePort } from "./deconstruction-masters.js";

/** Durable model responses, independent of whether their asset projection succeeded. */
export function createAnalysisCheckpointStore(graph: GraphWritePort, graphId: string, sourceRevision: string, stage = "analysis") {
  const identity = (key: string) => createHash("sha256").update(JSON.stringify([graphId, sourceRevision, stage, key])).digest("hex");
  return {
    async read(key: string): Promise<unknown | undefined> {
      const rows = await graph.executeRead<{ payload: string }>(
        `MATCH (u:AnalysisUnit {id:$id, graph_id:$graphId, source_revision:$sourceRevision})
         WHERE u.status IN ['received','stored'] RETURN u.payload_json AS payload`,
        { id: identity(key), graphId, sourceRevision });
      return rows[0]?.payload ? JSON.parse(rows[0].payload) : undefined;
    },
    async write(key: string, value: unknown, scope?: {chapterStart:number;chapterEnd:number}): Promise<void> {
      const payload = JSON.stringify(value);
      if (payload === undefined) throw new Error("Cannot checkpoint an absent analysis result");
      await graph.executeWrite(`MERGE (g:Graph {graph_id:$graphId})
        MERGE (u:AnalysisUnit {id:$id})
        SET u.graph_id=$graphId, u.source_revision=$sourceRevision, u.stage=$stage,
            u.scope_key=$key, u.payload_json=$payload, u.status='received',
            u.chapter_start=coalesce($chapterStart,u.chapter_start),u.chapter_end=coalesce($chapterEnd,u.chapter_end),
            u.created_at=coalesce(u.created_at,datetime()), u.updated_at=datetime()
        MERGE (g)-[:HAS_ANALYSIS_UNIT]->(u)`,
        {id:identity(key),graphId,sourceRevision,stage,key,payload,chapterStart:scope?.chapterStart ?? null,chapterEnd:scope?.chapterEnd ?? null});
    },
  };
}
