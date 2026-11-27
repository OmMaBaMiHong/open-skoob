import { randomUUID } from "node:crypto";
import neo4j from "neo4j-driver";
import { describe, it, expect } from "vitest";
import { queryStrict, listAgents } from "@skoob/core/db";
import { loremasterHandler, type MasterHandlerDeps, type GraphWritePort } from "./deconstruction-masters.js";
import { syncDeconstructionExpertTeam } from "./deconstruction-expert-team.js";
import { Neo4jKnowledgeGraphStore, type MasterContext } from "@skoob/core";

describe.runIf(process.env.RUN_NEO4J_TESTS === "1")("档案真实落图与名册恢复",()=>{
  it("生成即落图，同步失败重试不调用模型，改名仍关联同一 UID",async()=>{
    const graphId=`test-profile-${randomUUID()}`;
    const driver=neo4j.driver(process.env.SKOOB_NEO4J_URI??process.env.NEO4J_URI!,neo4j.auth.basic(process.env.SKOOB_NEO4J_USER??process.env.NEO4J_USER??"neo4j",process.env.SKOOB_NEO4J_PASSWORD??process.env.NEO4J_PASSWORD!));
    const query=async(cypher:string,params:Record<string,unknown>={})=>{const session=driver.session();try{return(await session.run(cypher,params)).records.map(r=>r.toObject());}finally{await session.close();}};
    const graph:GraphWritePort={executeRead:query as GraphWritePort["executeRead"],executeWrite:query};
    let calls=0, failSync=true; const indexed:string[][]=[];
    const deps={graph,graphId,sourceRevision:"fixture",resumeProfiling:true,index:{upsertCollection:async(_key:string,items:any[])=>{indexed.push(items.map(i=>i.id));}},analyzer:{agentProfiles:async({entities,onResult}:any)=>{
      const profiles=[];
      for(const e of entities){calls++;const p={entityId:e.id,name:e.name,tier:"minor",type:"supporting",persona:"谨慎",appearance:"黑衣",bio:"经历",goal:"生存",conflict:"追杀",abilities:"推理",relationships:"伙伴",plotWeight:40};profiles.push(p);await onResult(p,{tokens:1,costUsd:0});
        const saved=await query("MATCH (e:Entity {graph_id:$graphId}) WHERE elementId(e)=$id RETURN e.persona AS persona",{graphId,id:e.id});expect(saved[0]?.persona).toBe("谨慎");}
      return{profiles,usage:{tokens:profiles.length,costUsd:0}};
    }},syncExpertTeam:async()=>{if(failSync)throw new Error("名册模拟故障");await syncDeconstructionExpertTeam(graph,graphId);}} as unknown as MasterHandlerDeps;
    const ctx={slug:graphId,report:async()=>{},reportUsage:async()=>{},enterStage:async()=>{},shouldStop:async()=>false} as unknown as MasterContext;
    try{
      const schema = new Neo4jKnowledgeGraphStore({uri:process.env.SKOOB_NEO4J_URI??process.env.NEO4J_URI!,username:process.env.SKOOB_NEO4J_USER??process.env.NEO4J_USER??"neo4j",password:process.env.SKOOB_NEO4J_PASSWORD??process.env.NEO4J_PASSWORD!});
      try { await schema.initializeSchema(); } finally { await schema.close(); }
      await queryStrict("INSERT INTO asset(type,slug,title,graph_id,creator_user_id,visibility) VALUES ('book',$1,'测试',$1,'test-owner','private')",[graphId]);
      await query("CREATE(g:Graph {graph_id:$graphId}) WITH g UNWIND [1,2] AS n CREATE(e:Entity {graph_id:$graphId,name:'同名',type:'Character'}) CREATE(g)-[:HAS_ENTITY]->(e)",{graphId});
      await expect(loremasterHandler(deps)(ctx)).rejects.toThrow("名册模拟故障");
      expect(calls).toBe(2); failSync=false;
      await loremasterHandler(deps)(ctx);expect(calls).toBe(2);expect(new Set(indexed.at(-1)).size).toBe(2);
      const agents=await listAgents({origin:`book:${graphId}`});expect(agents).toHaveLength(2);
      await query("MATCH(e:Entity {graph_id:$graphId,agent_uid:$uid}) SET e.name='新名字'",{graphId,uid:agents[0]!.uid});
      await syncDeconstructionExpertTeam(graph,graphId);
      expect((await listAgents({origin:`book:${graphId}`})).find(a=>a.name==="新名字")?.uid).toBe(agents[0]!.uid);
    }finally{await query("MATCH(n {graph_id:$graphId}) DETACH DELETE n",{graphId});await driver.close();}
  });
});
