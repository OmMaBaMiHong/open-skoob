import { GraphBuilderService } from "../../../engines/tianyan/src/services/graph-builder.js";
import { randomUUID } from "node:crypto";
import neo4j from "neo4j-driver";
import { describe, expect, it } from "vitest";
import { governBookRelations } from "./deconstruction-relation-projection.js";
import { loremasterHandler } from "./deconstruction-masters.js";
import { buildAnalyzer } from "./deconstruction-run.js";
import { seedVocabulary, refreshVocabulary, setVocabulary } from "@skoob/core";
import { createPgCatalogSchema } from "./test-helpers/pg-store.js";

describe.runIf(process.env.RUN_NEO4J_TESTS === "1")("关系治理真实存储",()=>{
  it("incremental imports keep both events, deduplicate retries, and survive governance replay",async()=>{
    const driver=neo4j.driver(process.env.SKOOB_NEO4J_URI!,neo4j.auth.basic(process.env.SKOOB_NEO4J_USER??"neo4j",process.env.SKOOB_NEO4J_PASSWORD!));
    const graphId=`test-import-relations-${randomUUID()}`;
    const query=async(q:string,p:Record<string,unknown>={})=>{const session=driver.session();try{return (await session.run(q,p)).records.map(r=>r.toObject());}finally{await session.close();}};
    try {
      await query(`CREATE (g:Graph {graph_id:$graphId,writing_source_revision:'rev'})
        CREATE (a:Entity {graph_id:$graphId,name:'甲'}) CREATE (b:Entity {graph_id:$graphId,name:'乙'})
        CREATE (g)-[:HAS_ENTITY]->(a) CREATE (g)-[:HAS_ENTITY]->(b)`,{graphId});
      const builder=new GraphBuilderService({executeRead:query,executeWrite:query} as never,{} as never,{} as never);
      const first={from:'甲',to:'乙',type:'同盟',evidence:'早期结盟',chapters:[1],validFromChapter:1,validToChapter:2};
      const later={...first,type:'结盟',evidence:'再次结盟',chapters:[10],validFromChapter:10,validToChapter:20};
      await (builder as any).upsertEntityRelations(graphId,[first]);
      await (builder as any).upsertEntityRelations(graphId,[later]);
      await (builder as any).upsertEntityRelations(graphId,[later]);
      const rows=await query(`MATCH (:Entity {graph_id:$graphId})-[r:ALLIED_WITH]->(:Entity {graph_id:$graphId}) RETURN r.fact_records AS facts,r.chapters AS chapters`,{graphId});
      expect(rows).toHaveLength(1);expect(rows[0]!.facts).toHaveLength(2);
      expect(rows[0]!.chapters.map((n:any)=>typeof n==="number"?n:n.toNumber())).toEqual([1,10]);
      await governBookRelations({graph:{executeRead:query,executeWrite:query},graphId,sourceRevision:'rev',analyzer:{} as never,relations:[]});
      const projected=await query(`MATCH (:Entity {graph_id:$graphId})-[r:ALLIED_WITH]->(:Entity {graph_id:$graphId}) RETURN r.facts_json AS facts`,{graphId});
      expect(JSON.parse(projected[0]!.facts).map((f:any)=>f.validFromChapter).sort((a:number,b:number)=>a-b)).toEqual([1,10]);
    } finally {await query('MATCH (n) WHERE n.graph_id=$graphId DETACH DELETE n',{graphId});await driver.close();}
  },30000);
  it("PG alias receipt survives graph failure and resume pays for the meaning only once",async()=>{
    const pg=await createPgCatalogSchema("relation_projection");
    await seedVocabulary();await refreshVocabulary();
    const driver=neo4j.driver(process.env.SKOOB_NEO4J_URI!,neo4j.auth.basic(process.env.SKOOB_NEO4J_USER??"neo4j",process.env.SKOOB_NEO4J_PASSWORD!));
    const graphId=`test-resolver-projection-${randomUUID()}`;
    const query=async(q:string,p:Record<string,unknown>={})=>{const session=driver.session();try{return (await session.run(q,p)).records.map(r=>r.toObject());}finally{await session.close();}};
    let calls=0;
    const graph={executeRead:query,executeWrite:query};
    const analyzer=buildAnalyzer({slug:graphId,sourceRevision:"rev",graph,analyzerAgent:{vocabularyCleanup:async(request:any)=>{
      calls++;return {value:request.discovered.map((item:any)=>({key:item.key,raw:item.raw,action:"merge",into:"ALLIED_WITH",scope:"global",reason:"盟约关系"}))};
    }}} as never,{chapters:[]} as never);
    try {
      await query(`CREATE (g:Graph {graph_id:$graphId})
        CREATE (a:Entity {graph_id:$graphId,name:'甲',type:'Character'}) CREATE (b:Entity {graph_id:$graphId,name:'乙',type:'Character'})
        CREATE (g)-[:HAS_ENTITY]->(a) CREATE (g)-[:HAS_ENTITY]->(b)`,{graphId});
      const broken={...graph,executeWrite:(q:string,p:Record<string,unknown>)=>query(q.includes('RelationProjectionSnapshot')?q+' WITH g SET g.invalidProperty={nested:1}':q,p)};
      await expect(governBookRelations({graph:broken as never,graphId,sourceRevision:'rev',analyzer,
        relations:[{source:'甲',target:'乙',kind:'缔盟',summary:'双方缔盟',validFromChapter:10,validToChapter:20}]})).rejects.toThrow();
      await governBookRelations({graph:graph as never,graphId,sourceRevision:'rev',analyzer,relations:[]});
      expect(calls).toBe(1);
      const edges=await query(`MATCH (:Entity {graph_id:$graphId})-[r]->(:Entity {graph_id:$graphId}) RETURN type(r) AS kind,r.facts_json AS facts`,{graphId});
      expect(edges).toHaveLength(1);expect(edges[0]!.kind).toBe('ALLIED_WITH');
      expect(JSON.parse(edges[0]!.facts)[0]).toMatchObject({validFromChapter:10,validToChapter:20});
      const meanings=await query(`MATCH (o:WritingObservation {graph_id:$graphId,raw_label:'缔盟'})-[:CLASSIFIED_AS]->(c:WritingConcept) RETURN c.label AS label`,{graphId});
      expect(meanings.map(r=>r.label)).toEqual(['ALLIED_WITH']);
    } finally {await query('MATCH (n) WHERE n.graph_id=$graphId DETACH DELETE n',{graphId});await driver.close();await pg.cleanup();setVocabulary(undefined);}
  },30000);
  it("续跑治理旧同义边，保留原始记录，重复执行不增长",async()=>{
    const driver=neo4j.driver(process.env.SKOOB_NEO4J_URI!,neo4j.auth.basic(process.env.SKOOB_NEO4J_USER??"neo4j",process.env.SKOOB_NEO4J_PASSWORD!));
    const graphId=`test-relation-governance-${randomUUID()}`;
    const query=async(q:string,p:Record<string,unknown>={})=>{const session=driver.session();try{return (await session.run(q,p)).records.map(r=>r.toObject());}finally{await session.close();}};
    try {
      await query(`CREATE (g:Graph {graph_id:$graphId,structure_source_revision:'rev'})
        CREATE (a:Entity {graph_id:$graphId,entity_uid:'a',name:'杨间',type:'Character',appearance_count:1,first_chapter:1})
        CREATE (b:Entity {graph_id:$graphId,entity_uid:'b',name:'张伟',type:'Character',appearance_count:1,first_chapter:1})
        CREATE (g)-[:HAS_ENTITY]->(a) CREATE (g)-[:HAS_ENTITY]->(b)
        CREATE (a)-[:ALLIED_WITH {graph_id:$graphId,kind:'结盟',summary:'一章结盟'}]->(b)
        CREATE (a)-[:ALLIED_WITH {graph_id:$graphId,kind:'同盟',summary:'二章同盟'}]->(b)`,{graphId});
      const run=loremasterHandler({graph:{executeRead:query,executeWrite:query},graphId,sourceRevision:'rev',resumeProfiling:true,analyzer:{},index:undefined} as never);
      const context={slug:graphId,title:'测试',attempt:1,resumeStage:'profiling',report:async()=>{},reportUsage:async()=>{},enterStage:async()=>{},shouldStop:async()=>false};
      await run(context as never);
      const edges=await query('MATCH (a:Entity {graph_id:$graphId})-[r]->(b:Entity {graph_id:$graphId}) RETURN type(r) AS kind,r.evidence_summaries AS evidence',{graphId});
      expect(edges).toHaveLength(1);
      expect(edges[0]!.kind).toBe('ALLIED_WITH');
      expect(edges[0]!.evidence.sort()).toEqual(['一章结盟','二章同盟'].sort());
      const raw=await query('MATCH (o:WritingObservation {graph_id:$graphId,asset_kind:"relationship"}) RETURN o.raw_label AS raw',{graphId});
      expect(raw.map(o=>o.raw)).toEqual(expect.arrayContaining(['结盟','同盟']));
      await run(context as never);
      const counts=await query('MATCH (:Entity {graph_id:$graphId})-[r]->(:Entity {graph_id:$graphId}) RETURN count(r) AS n',{graphId});
      expect(counts[0]!.n.toNumber()).toBe(1);
      const concepts=await query(`MATCH (o:WritingObservation {graph_id:$graphId,asset_kind:'relationship'})-[:CLASSIFIED_AS]->(c:WritingConcept)
        RETURN collect(DISTINCT c.label) AS labels`,{graphId});
      expect(concepts[0]!.labels).toEqual(['ALLIED_WITH']);
      // Fail after the old projection is deleted inside the transaction: no partial graph escapes.
      const brokenWrite=async(q:string,p:Record<string,unknown>)=>query(q.includes('RelationProjectionSnapshot')
        ? q+' WITH g SET g.invalidProperty={nested:1}' : q,p);
      await expect(governBookRelations({graph:{executeRead:query,executeWrite:brokenWrite},graphId,sourceRevision:'rev',analyzer:{} as never,
        relations:[{source:'杨间',target:'张伟',kind:'帮助',summary:'三章提供帮助'}]})).rejects.toThrow();
      const unchanged=await query('MATCH (:Entity {graph_id:$graphId})-[r]->(:Entity {graph_id:$graphId}) RETURN type(r) AS kind',{graphId});
      expect(unchanged).toEqual([{kind:'ALLIED_WITH'}]);
      const retained=await query('MATCH (o:WritingObservation {graph_id:$graphId,raw_label:"帮助"}) RETURN count(o) AS n',{graphId});
      expect(retained[0]!.n.toNumber()).toBe(1);
      await run(context as never);
      const repaired=await query('MATCH (:Entity {graph_id:$graphId})-[r]->(:Entity {graph_id:$graphId}) RETURN type(r) AS kind ORDER BY kind',{graphId});
      expect(repaired.map(row=>row.kind)).toEqual(['ALLIED_WITH','HELPS']);

    } finally {await query('MATCH (n) WHERE n.graph_id=$graphId DETACH DELETE n',{graphId});await driver.close();}
  },30000);
});
