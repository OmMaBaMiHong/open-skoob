import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { GraphBuilderService } from "./graph-builder.js";
import { Neo4jService } from "../storage/neo4j.js";
import { normalizeSimulationMaterial } from "@skoob/engine-contracts";

it.skipIf(!process.env.SKOOB_NEO4J_PASSWORD)("preserves an id-only root and orphans while updating only this book's UID and changed fields", async () => {
  const graphIds = [`scope-own-${randomUUID()}`, `scope-other-${randomUUID()}`];
  const [own, other] = graphIds as [string, string];
  const neo4j = new Neo4jService({ uri: process.env.SKOOB_NEO4J_URI ?? "bolt://127.0.0.1:7687", user: process.env.SKOOB_NEO4J_USER ?? "neo4j", password: process.env.SKOOB_NEO4J_PASSWORD! });
  const graph = new GraphBuilderService(neo4j);
  try {
    await neo4j.executeWrite(`CREATE (:Graph {id:$own}), (:Graph {graph_id:$other}),
      (:Entity {graph_id:$own,agent_uid:'actor',name:'同名',kind:'character',type:'人类',tier:'minor',agentType:'background',plot_weight:20,flow_tags:['old'],bio:'旧经历',memory:'["保留记忆"]',realm:'保留境界'}),
      (:Entity {graph_id:$own,agent_uid:'target',name:'同名'}),
      (:Entity {graph_id:$other,agent_uid:'actor',name:'同名',bio:'其他书',state:'旧状态'})`, { own, other });
    await graph.writeAgentProfileToGraph(own, { uid: "actor", name: "同名", kind: "Location", tier: "major", agentType: "specialist", plotWeight: 75, flowTags: [], bio: "", abilities: "新能力", replaceKnownFields: true });
    const rows = await neo4j.executeRead<{ n: { properties: Record<string, unknown> } }>("MATCH (n:Entity {graph_id:$own,agent_uid:'actor'}) RETURN n", { own });
    expect(rows[0]?.n.properties).toMatchObject({ kind: "location", type: "人类", tier: "major", agentType: "specialist", flow_tags: [], bio: "", abilities: "新能力", memory: '["保留记忆"]', realm: "保留境界" });
    const weight = rows[0]?.n.properties.plot_weight;
    expect(typeof weight === "number" ? weight : (weight as { toNumber(): number }).toNumber()).toBe(75);
    expect(await graph.listAgentIdentities({ graphId: own })).toHaveLength(2);
    expect(await graph.readAgentProfiles({ graphId: own, agentUids: ["actor"] })).toMatchObject([{ uid: "actor", name: "同名", kind: "location", bio: "", abilities: "新能力" }]);
    await graph.recordAgentActivity({ graphId: own, agentUid: "actor", agentName: "同名", targetUids: ["target"], actionType: "speak", content: "完整对白", round: 2,
      entityState: { mood: "警觉" }, material: normalizeSimulationMaterial({}, { character: { uid: "actor", name: "同名" }, dialogue: "完整对白", source: { graphId: own, runId: "run" } }) });
    expect(await graph.getAgentEvents({ graphId: own, agentUids: ["actor"], runId: "run", throughRound: 2 })).toMatchObject([{ uid: "actor", content: "完整对白" }]);
    expect(await graph.getAgentRelations({ graphId: own, agentUids: ["actor"] })).toMatchObject([{ uid: "actor", targetUid: "target", target: "同名" }]);
    await graph.writeAgentProfileToGraph(own, { uid: "newcomer", name: "同名", bio: "新的已确认身份" });
    expect(await graph.listAgentIdentities({ graphId: own })).toHaveLength(3);
    const foreign = await neo4j.executeRead<{ n: { properties: Record<string, unknown> } }>("MATCH (n:Entity {graph_id:$other,agent_uid:'actor'}) RETURN n", { other });
    expect(foreign[0]?.n.properties).toMatchObject({ bio: "其他书", state: "旧状态" });
  } finally {
    await neo4j.executeWrite("UNWIND $graphIds AS graphId MATCH (n {graph_id:graphId}) DETACH DELETE n", { graphIds });
    await neo4j.executeWrite("MATCH (g:Graph {id:$own}) DETACH DELETE g", { own });
    await neo4j.close();
  }
}, 30_000);
