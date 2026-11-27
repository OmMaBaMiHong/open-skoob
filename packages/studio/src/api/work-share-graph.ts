import type { AuditGraphPort } from "./deconstruction-audit.js";

export interface WorkShareGraph {
  nodes: Array<{ id: string; name: string; kind: string; weight?: number }>;
  edges: Array<{ source: string; target: string; label: string }>;
  capturedAt: string;
}

/** Only public presentation fields; both endpoints must belong to this graph. No sampling. */
export async function readWorkShareGraph(graph: AuditGraphPort, graphId: string): Promise<WorkShareGraph> {
  const rows = await graph.executeRead<{ nodes: WorkShareGraph["nodes"]; edges: WorkShareGraph["edges"] }>(`
    MATCH (g:Graph {graph_id:$graphId})
    CALL {
      WITH g
      MATCH (g)-[:HAS_ENTITY]->(e:Entity {graph_id:$graphId})
      RETURN collect(DISTINCT {id:coalesce(e.entity_uid,e.entity_id,elementId(e)),name:e.name,kind:coalesce(e.type,'Entity'),weight:coalesce(toFloat(e.plot_weight),0.0)}) AS nodes
    }
    CALL {
      WITH g
      MATCH (g)-[:HAS_ENTITY]->(a:Entity {graph_id:$graphId})-[r]->(b:Entity {graph_id:$graphId})<-[:HAS_ENTITY]-(g)
      RETURN collect(DISTINCT {source:coalesce(a.entity_uid,a.entity_id,elementId(a)),target:coalesce(b.entity_uid,b.entity_id,elementId(b)),label:coalesce(r.kind,r.label,type(r))}) AS edges
    }
    RETURN nodes,edges`, { graphId });
  return { nodes: rows[0]?.nodes ?? [], edges: rows[0]?.edges ?? [], capturedAt: new Date().toISOString() };
}
