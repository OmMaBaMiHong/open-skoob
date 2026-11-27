import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { PgWorkflowEventStore, ArtifactStore, setBookPersistence } from "@skoob/core";
import {
  __resetS3ForTest, readBook, readBookFile, saveBook, putBookFile, deleteBookFile, listBookFiles,
  putWorkflowArtifact, putSourceObject, agentUid, startLocalObjectStore, type LocalObjectStore, assertBookExecutionWritable, readBookExecutionTransfer, setSourceObjectCache, mergePreference, bookPrefix, listObjectKeys,
} from "@skoob/core/db";
import { __setPoolForTest } from "../../../core/src/db/pool.js";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "../../../core/src/__tests__/helpers/pg-catalog-schema.js";
import { exportContinuation, importContinuation, validateContinuation, ContinuationSchema } from "./book-continuation-data.js";
import { createBookContinuationRoutes } from "./book-continuation.js";
import { createBookPersistence } from "./book-persistence-adapter.js";
import { clientSyncRoutes } from "./client-sync-store.js";
import { workspaceDocument, workspaceRevision, workspaceDelta } from "./book-workspace-sync.js";
import * as workspaceSync from "./book-workspace-sync.js";
import { randomUUID } from "node:crypto";
import { resolveBookTemplateIds } from "./book-source-template.js";
import { ApiError } from "./errors.js";
import { GeneralAgentStore } from "@skoob/core/db";
import { GeneralAttachmentService, bookFs } from "@skoob/core";
import { PostgresDurableStorage } from "../../../core/src/agent/runtime/durable-storage.js";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const { BACKGROUND_CONTEXT } = await import(new URL("./dist/context/index.js",pathToFileURL(createRequire(new URL("../../../core/package.json",import.meta.url)).resolve("@earendil-works/chord/package.json"))).href);
import { AgentMemoryStore, type MemoryScope } from "@skoob/memory";

const identity = vi.hoisted(()=>({ userId:"u1",accessToken:"test-transfer-token",loggedIn:true }));
vi.mock("./auth-context.js",()=>({ identityOf:async()=>identity,currentIdentity:()=>identity }));
const describeDb = hasCatalogDatabase ? describe : describe.skip;
let source:PgCatalogSchema, local:PgCatalogSchema, store:LocalObjectStore, localStore:LocalObjectStore, dir:string;
let saved:Record<string,string | undefined>;
const bookId="云端原书", loopId="creation-transfer-test";
const transferId="9493a98d-1dbf-4e97-b7ac-d30130725ef1";
const graph={ executeRead:async<T>()=>[] as T[],executeWrite:async()=>undefined };
const activate=(pg:PgCatalogSchema)=>{
  __setPoolForTest(pg.pool);
  const objects=pg===source?store:localStore;
  if(objects) {process.env.SKOOB_S3_ENDPOINT=objects.endpoint;process.env.SKOOB_S3_ACCESS_KEY=objects.accessKeyId;process.env.SKOOB_S3_SECRET_KEY=objects.secretAccessKey;__resetS3ForTest();}
};
const events=()=>new PgWorkflowEventStore({pool:source.pool});
function errorApp(app:Hono) { app.onError((e,c)=>c.json({error:{code:e instanceof ApiError?e.code:e.message,message:e.message}},e instanceof ApiError?e.status as 400:500));return app; }

async function openLocal(client:Hono) {
  for(let tries=0;tries<100;tries++) {
    const response=await client.request("http://localhost/api/v1/local-books/open",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({bookId:`cloud:${bookId}`})});
    if(response.status!==202)return response;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  throw new Error("Opening did not finish");
}

async function seed() {
  activate(source);
  await saveBook({id:bookId,title:bookId,creationLoop:{loopId,model:"glm-5.3-flash",status:"paused"},templateIds:["fanfic-policy"]},"u1");
  await putSourceObject("covers/transfer-cover.png",Buffer.from("cover"),"image/png");
  await source.pool.query("UPDATE book SET cover_key='covers/transfer-cover.png' WHERE slug=$1",[bookId]);
  await putBookFile(bookId,"story/story_bible.md","已确认世界观",{memorySources:true});
  await putBookFile(bookId,"story/story_bible.md","第二次确认的世界观",{memorySources:true});
  const plan={id:loopId,mode:"write",steps:["intent","worldview","title_synopsis","outline","chapter_plan","chapter_write"].map((id,i)=>({id,type:id,version:1,input:{bookId},dependsOn:i?["intent"]:[],requiresReview:true}))};
  await events().append(loopId,0,[{type:"workflow.created",data:{plan}}]);
  const artifacts=new ArtifactStore();
  for (const id of ["intent","worldview","title_synopsis"]) {
    if (id === "worldview") await events().append(loopId,await events().version(loopId),[
      {type:"step.started",data:{stepId:id,attempt:1,fingerprint:"first"}}, {type:"step.rejected",data:{stepId:id,feedback:"保留第二版"}}]);
    const ref=await artifacts.write({workflowId:loopId,stepId:id,artifactId:"output",kind:"json",relativePath:"output.json",schemaVersion:1,content:JSON.stringify({title:id})});
    await putWorkflowArtifact({workflowId:loopId,stepId:id,artifactId:ref.id,kind:ref.kind,schemaVersion:ref.schemaVersion,objectKey:ref.key,bytes:Buffer.from(JSON.stringify({title:id}))});
    await events().append(loopId,await events().version(loopId),[
      {type:"step.started",data:{stepId:id,attempt:id==="worldview"?2:1,fingerprint:"confirmed"}},
      {type:"step.output-written",data:{stepId:id,artifacts:[ref],output:{title:id},usage:{tokens:12,costUsd:0}}},
      {type:"step.confirmed",data:{stepId:id}},
    ]);
  }
  await events().append(loopId,await events().version(loopId),[{type:"step.started",data:{stepId:"outline",attempt:1,fingerprint:"outline"}},{type:"workflow.paused",data:{stepId:"outline"}}]);
  await source.pool.query("INSERT INTO agent_session(slug,owner_user_id,book_id,session_kind,title) VALUES('session-original','u1',$1,'book','原会话')",[bookId]);
  await source.pool.query("INSERT INTO agent_session_event(session_id,seq,type,payload) VALUES('session-original',1,'message',$1)",[JSON.stringify({sessionId:"session-original",seq:1,type:"message",text:"不要丢掉我的要求"})]);
  const agent=(await source.pool.query("INSERT INTO agent(uid,owner_user_id,name,origin) VALUES($1,'u1','原角色',$2) RETURNING id",[agentUid(`book:${bookId}`,"原角色"),`book:${bookId}`])).rows[0];
  await source.pool.query("INSERT INTO agent_book(agent_id,book_id) VALUES($1,$2)",[agent.id,bookId]);
  const chat=(await source.pool.query("INSERT INTO chat_session(book_id,uid,kind,title) VALUES($1,'round:one','round','世界观仿真') RETURNING id",[bookId])).rows[0];
  await source.pool.query("INSERT INTO chat_message(session_id,seq,sender_kind,sender_name,content) VALUES($1,1,'agent','主角','保留仿真对话')",[chat.id]);
}

describeDb("cloud book continuation",()=>{
  beforeAll(async()=>{
    source=await createPgCatalogSchema("continuation_source"); local=await createPgCatalogSchema("continuation_local");
    dir=await mkdtemp(join(tmpdir(),"skoob-continuation-"));store=await startLocalObjectStore({dataDir:join(dir,"cloud")});localStore=await startLocalObjectStore({dataDir:join(dir,"local")});
    saved=Object.fromEntries(["SKOOB_S3_ENDPOINT","SKOOB_S3_ACCESS_KEY","SKOOB_S3_SECRET_KEY"].map(k=>[k,process.env[k]]));
    process.env.SKOOB_S3_ENDPOINT=store.endpoint;process.env.SKOOB_S3_ACCESS_KEY=store.accessKeyId;process.env.SKOOB_S3_SECRET_KEY=store.secretAccessKey;__resetS3ForTest();
  },120_000);
  beforeEach(async()=>{await rm(join(dir,"cloud"),{recursive:true,force:true});await rm(join(dir,"local"),{recursive:true,force:true});setSourceObjectCache(undefined);await source.truncateAll();await local.truncateAll();await seed();});
  afterAll(async()=>{for(const [k,v] of Object.entries(saved??{}))if(v===undefined)delete process.env[k];else process.env[k]=v;__resetS3ForTest();await store?.stop();await localStore?.stop();await rm(dir,{recursive:true,force:true});await local?.cleanup();await source?.cleanup();});

  it("round-trips General questions, tool receipts, attachment bytes and native PI commits",async()=>{
    const general=new GeneralAgentStore(source.pool);
    const {sessionId}=await general.openInteraction("u1",{kind:"book",id:bookId});
    const attachmentService=new GeneralAttachmentService(source.pool,join(dir,"source-project"));
    const attachment=await attachmentService.upload("u1",sessionId,{clientUploadId:randomUUID(),filename:"原稿.txt",stream:(async function*(){yield Buffer.from("第一章 雨桥\n钥匙藏在红船灯。");})()});
    await attachmentService.parse("u1",sessionId,attachment.id,attachment.revision);
    const {runId}=await general.submitMessage("u1",{sessionId,messageId:randomUUID(),parts:[{type:"text",text:"保留原稿继续"}],model:{service:"fixture",model:"fixture"},selectedSkillAssetIds:[],selectedAgentAssetIds:[],capabilityRefs:[],creationStrategy:"fast"});
    const lease=(await general.claimRun(runId,"source-worker",60000))!;
    const pending=(await source.pool.query("SELECT message_id FROM agent_input WHERE run_id=$1",[runId])).rows;
    await general.saveRunCheckpoint(lease,{},pending.map(r=>r.message_id));
    const call=await general.prepareTool(lease,{stepKey:"read-once",tool:"read_book",input:{bookId},sideEffect:false});
    await general.startTool(lease,call.id);
    await general.finishTool(lease,call.id,{status:"succeeded",receipt:{content:[{type:"text",text:"读过原稿"}],details:{}}});
    const native=await general.openDurableRuntime(lease),conversationId=await native.mintId();
    await native.commit([{type:"conversation",value:{id:conversationId as never}}],BACKGROUND_CONTEXT);await native.close(BACKGROUND_CONTEXT);
    const question=await general.recordQuestion(lease,{callId:"question",question:"沿用这个结尾吗？"});
    await general.pauseRun(lease,"waiting_user","等待回答");
    const bundle=await exportContinuation(bookId,"u1",transferId,null);
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause:async()=>undefined}));
    const endpoint=`http://localhost/api/v1/books/${encodeURIComponent(bookId)}/workspace/snapshot`;
    const legacyResponse=await (await cloud.request(endpoint)).json();
    expect(legacyResponse.bundle.tables.agent_run).toBeUndefined();expect(legacyResponse.bundle.generalStateVersion).toBeUndefined();
    const currentResponse=await (await cloud.request(endpoint+"?generalStateVersion=1")).json();
    expect(currentResponse.bundle.tables.agent_run).toHaveLength(1);expect(currentResponse.revision).toBe(legacyResponse.revision);cloud.stop();
    expect(bundle.objects.filter(o=>o.key.startsWith("uploads/general-")).length).toBeGreaterThan(1);
    const legacy=structuredClone(bundle) as any;delete legacy.generalStateVersion;
    for(const table of Object.keys(legacy.tables).filter(t=>["agent_input","agent_run","agent_tool_call","agent_public_event","agent_interaction_binding","agent_attachment","agent_attachment_segment","agent_artifact","agent_workspace","agent_workspace_version","agent_durable_runtime","agent_durable_commit"].includes(t)))delete legacy.tables[table];
    expect(()=>validateContinuation(ContinuationSchema.parse(legacy))).not.toThrow();
    const broken=structuredClone(bundle);broken.tables.agent_durable_commit=[];
    expect(()=>validateContinuation(broken)).toThrow("TRANSFER_AGENT_HISTORY_INCOMPLETE");
    activate(local);await saveBook({id:"local-copy"},"u1");
    await importContinuation(bundle,"local-copy","u1",null,{projectRoot:join(dir,"local-project"),dataDir:join(dir,"data"),profilesDir:join(dir,"profiles")});
    const restored=new GeneralAgentStore(local.pool);
    expect(await restored.openInteraction("u1",{kind:"book",id:"local-copy"})).toEqual({sessionId});
    const snapshot=await restored.readSnapshot("u1",sessionId,true);
    expect(snapshot.runs.find(r=>r.id===runId)?.status).toBe("waiting_user");
    expect(snapshot.events.some(e=>e.type==="question"&&e.payload.questionId===question.questionId)).toBe(true);
    const savedAttachment=(await local.pool.query("SELECT storage_key FROM agent_attachment WHERE slug=$1",[attachment.id])).rows[0];
    expect(savedAttachment.storage_key).toContain("local-project/uploads/");
    expect(Buffer.from(await bookFs.readFileBinary(savedAttachment.storage_key)).toString()).toContain("钥匙藏在红船灯");
    expect((await local.pool.query("SELECT status,input FROM agent_tool_call WHERE slug=$1",[call.id])).rows[0]).toEqual({status:"succeeded",input:{bookId:"local-copy"}});
    const reexported=await exportContinuation("local-copy","u1",transferId,null);
    expect(workspaceDelta(workspaceDocument(bundle),workspaceDocument(reexported,bookId),randomUUID(),"baseline").changes.filter(c=>c.table.startsWith("agent_")&&!c.table.startsWith("agent_memory"))).toEqual([]);
    const opened=await PostgresDurableStorage.open(local.pool,`general:u1:${sessionId}`);
    expect(await opened.conversation(conversationId as never,BACKGROUND_CONTEXT)).toEqual({id:conversationId});await opened.close(BACKGROUND_CONTEXT);
  });

  it("restores original confirmations, attempt history, model, source revisions and sessions into a different local identity",async()=>{
    const before=await events().snapshot(loopId);
    const memoryScope:MemoryScope={ownerId:"u1",domain:"book",domainId:bookId,branchKey:"main"};
    const memory=new AgentMemoryStore(source.pool);
    const originalSource=(await memory.listSources(memoryScope))[0]!;
    const audit={actorId:"u1",reason:"confirmed transfer fixture",policyVersion:"v1"};
    const candidate=await memory.propose(memoryScope,{commandKey:"portable-proposal",logicalKey:"confirmed-world",kind:"fact",content:"第二次确认的世界观",expectedRevision:null,
      evidence:[{type:"source",sourceRef:originalSource.sourceRef,revisionId:originalSource.revisionId,contentHash:originalSource.contentHash!}],audit});
    expect((await memory.accept(memoryScope,{commandKey:"portable-accept",revisionId:candidate.revisionId,audit})).status).toBe("accepted");
    const originalMemory=(await memory.snapshot(memoryScope,["confirmed-world"])).memories;
    const bundle=await exportContinuation(bookId,"u1",transferId,null);
    const remoteCollection=bundle.tables.agent_memory_index_scopes[0]!.collection_key;
    activate(local);await saveBook({id:bookId,title:"已有本地书"},"u1");await saveBook({id:"local-copy"},"u1");
    await local.pool.query("UPDATE book SET execution_transfer=$2 WHERE slug=$1",["local-copy",JSON.stringify({id:transferId,direction:"incoming",status:"importing",origin:"https://skoob.cc",bookId})]);
    await importContinuation(bundle,"local-copy","u1",null);
    expect((await local.pool.query("SELECT uid,origin FROM agent")).rows[0]).toMatchObject({uid:agentUid("book:local-copy","原角色"),origin:"book:local-copy"});
    expect((await readBook(bookId))?.title).toBe("已有本地书");
    expect((await readBook("local-copy"))?.config.creationLoop).toMatchObject({loopId,model:"glm-5.3-flash"});
    expect((await readBook("local-copy"))?.coverKey).toBe("covers/transfer-cover.png");
    expect((await local.pool.query("SELECT count(*)::int AS n FROM agent_memory_jobs WHERE kind='source_changed' AND status='queued'")).rows[0].n).toBeGreaterThan(0);
    expect((await new AgentMemoryStore(local.pool).snapshot({...memoryScope,domainId:"local-copy"},["confirmed-world"])).memories).toEqual(originalMemory);
    expect((await local.pool.query("SELECT lock_version::int AS version FROM agent_memory_items")).rows[0].version).toBe(1);
    const localCollection=(await local.pool.query("SELECT collection_key FROM agent_memory_index_scopes")).rows[0].collection_key;
    expect(localCollection).not.toBe(remoteCollection);
    expect((await local.pool.query("SELECT collection_key,lease_owner,status,target_revision FROM agent_memory_jobs WHERE kind='memory_accepted'")).rows).toEqual([
      {collection_key:localCollection,lease_owner:null,status:"queued",target_revision:candidate.revisionId},
    ]);
    expect((await readBook("local-copy"))?.config.templateIds).toEqual(["fanfic-policy"]);
    const restored=new PgWorkflowEventStore({pool:local.pool});
    expect(await restored.snapshot(loopId)).toEqual(before);
    expect(await readBookFile("local-copy","story/story_bible.md")).toBe("第二次确认的世界观");
    expect((await local.pool.query("SELECT count(*)::int AS n FROM agent_memory_source_revisions")).rows[0].n).toBe(2);
    expect((await local.pool.query("SELECT payload->>'text' AS text FROM agent_session_event")).rows[0].text).toBe("不要丢掉我的要求");
    expect((await local.pool.query("SELECT content FROM chat_message")).rows[0].content).toBe("保留仿真对话");
    // Older cloud rows can contain only a relation's identity columns.
    bundle.tables.agent_book=bundle.tables.agent_book.map(({agent_id,book_id})=>({agent_id,book_id}));
    await importContinuation(bundle,"local-copy","u1",null,undefined,{merge:true});
    expect((await local.pool.query("SELECT collection_key FROM agent_memory_index_scopes")).rows[0].collection_key).toBe(localCollection);
    expect((await local.pool.query("SELECT count(*)::int AS n FROM agent_memory_jobs WHERE kind='memory_accepted'")).rows[0].n).toBe(1);
    expect((await local.pool.query("SELECT count(*)::int AS n FROM agent_book WHERE book_id='local-copy'")).rows[0].n).toBe(1);
    await expect(assertBookExecutionWritable("local-copy",true)).rejects.toThrow("工作台");
    expect(await restored.claim(loopId,"worker",10000)).toBe(false);
  });
  it("merges memory changes and removals in the existing transaction, rolls dry runs back and preserves local projection identity",async()=>{
    const insertFact=async(object:string)=>source.pool.query("INSERT INTO memory_fact(domain,domain_id,subject,predicate,object,valid_from_chapter,source_chapter) VALUES('book',$1,'主角','所在',$2,1,1) RETURNING *",[bookId,object]);
    await insertFact("旧城");
    await source.pool.query("INSERT INTO memory_summary(domain,domain_id,chapter,title,events) VALUES('book',$1,1,'第一章','已确认事件')",[bookId]);
    const initial=await exportContinuation(bookId,"u1",transferId,null);
    activate(local);await saveBook({id:bookId},"u1");await importContinuation(initial,bookId,"u1",null);
    const localCollection=(await local.pool.query("SELECT collection_key FROM agent_memory_index_scopes")).rows[0].collection_key;
    activate(source);
    await source.pool.query("DELETE FROM memory_fact WHERE domain='book' AND domain_id=$1",[bookId]);
    await insertFact("新城");
    await source.pool.query("UPDATE memory_summary SET events='下一次确认事件' WHERE domain='book' AND domain_id=$1",[bookId]);
    const changed=await exportContinuation(bookId,"u1",transferId,null);
    const removed=workspaceSync.workspaceRemovals(initial,workspaceDocument(changed));
    activate(local);
    await importContinuation(changed,bookId,"u1",null,undefined,{merge:true,removed,dryRun:true});
    expect((await local.pool.query("SELECT object FROM memory_fact")).rows).toEqual([{object:"旧城"}]);
    expect((await local.pool.query("SELECT events FROM memory_summary")).rows).toEqual([{events:"已确认事件"}]);
    await importContinuation(changed,bookId,"u1",null,undefined,{merge:true,removed});
    expect((await local.pool.query("SELECT object FROM memory_fact")).rows).toEqual([{object:"新城"}]);
    expect((await local.pool.query("SELECT events FROM memory_summary")).rows).toEqual([{events:"下一次确认事件"}]);
    expect((await local.pool.query("SELECT collection_key FROM agent_memory_index_scopes")).rows[0].collection_key).toBe(localCollection);
    expect((await local.pool.query("SELECT count(*)::int AS n FROM agent_memory_jobs WHERE kind='source_changed'")).rows[0].n).toBe(1);
    const invalid=structuredClone(changed);invalid.tables.memory_summary.push({...invalid.tables.memory_summary[0],chapter:2,title:"必须回滚"});
    invalid.tables.workflow_streams[0]!.unknown_column="force later business failure";
    await expect(importContinuation(invalid,bookId,"u1",null,undefined,{merge:true})).rejects.toThrow("TRANSFER_SCHEMA_MISMATCH");
    expect((await local.pool.query("SELECT chapter FROM memory_summary ORDER BY chapter")).rows).toEqual([{chapter:1}]);
  });
  it("refuses corrupted files and incomplete event histories before local writes",async()=>{
    const bundle=await exportContinuation(bookId,"u1",transferId,null);
    const corrupt=structuredClone(bundle);corrupt.objects[0]!.base64=Buffer.from("损坏").toString("base64");
    expect(()=>validateContinuation(corrupt)).toThrow("TRANSFER_CHECKSUM_MISMATCH");
    bundle.tables.workflow_events.pop();expect(()=>validateContinuation(bundle)).toThrow("TRANSFER_HISTORY_INCOMPLETE");
  });
  it("opens a cloud book without pausing or leasing it, then acquires a local execution lease only on write",async()=>{
    const pause=vi.fn(async()=>undefined);
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause}));
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{activate(source);try{return await cloud.request(String(url),init);}finally{activate(local);}});
    activate(local);
    const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:async()=>graph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    const client=errorApp(runtime);
    const open=()=>openLocal(client);
    const first=await open();expect(await first.clone().json()).toMatchObject({bookId});expect(first.status).toBe(200);
    expect((await readBookExecutionTransfer(bookId))?.status).toBe("ready");
    const localQueries=vi.spyOn(local.pool,"query");
    expect((await open()).status).toBe(200);expect(fakeFetch).toHaveBeenCalledTimes(2);expect(pause).not.toHaveBeenCalled();
    expect(localQueries.mock.calls.some(([sql])=>String(sql).startsWith("SELECT * FROM workflow_events"))).toBe(false);
    localQueries.mockRestore();
    activate(source);expect(await readBookExecutionTransfer(bookId)).toBeNull();
    activate(local);await runtime.prepareWrite(bookId,identity);
    expect((await readBookExecutionTransfer(bookId))?.expiresAt).toBeGreaterThan(Date.now());
    activate(source);await expect(assertBookExecutionWritable(bookId,true)).rejects.toThrow("另一台设备");
    runtime.stop();
  });
  it("retries a failed read without changing cloud ownership or creating duplicate local books",async()=>{
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause:async()=>undefined}));
    let reads=0;
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{
      if(reads++===0)return new Response(JSON.stringify({error:{code:"OFFLINE",message:"连接中断"}}),{status:503});
      activate(source);try{return await cloud.request(String(url),init);}finally{activate(local);}
    });
    activate(local);
    const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:async()=>graph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    const client=errorApp(runtime);
    const open=()=>openLocal(client);
    expect((await open()).status).toBe(503);expect((await readBookExecutionTransfer(bookId))?.status).toBe("importing");
    expect((await open()).status).toBe(200);
    expect((await local.pool.query("SELECT count(*)::int AS n FROM book")).rows[0].n).toBe(1);
    activate(source);expect(await readBookExecutionTransfer(bookId)).toBeNull();runtime.stop();
  });
  it("round-trips changed story sources and their memory revisions to the original book",async()=>{
    await saveBook({...((await readBook(bookId))!.config),id:bookId,tianyanGraphId:"original-graph"},"u1");
    const ownerGraph=vi.fn(async(ownerId:string)=>{expect(ownerId).toBe("u1");return graph;});
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:ownerGraph,pause:async()=>undefined}));
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{activate(source);try{return await cloud.request(String(url),init);}finally{activate(local);}});
    activate(local);
    const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:ownerGraph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    const response=await openLocal(errorApp(runtime));
    expect(response.status).toBe(200);
    await runtime.prepareWrite(bookId,identity);
    await putBookFile(bookId,"story/story_bible.md","本地修订的世界观",{memorySources:true});
    await mergePreference("u1","client_sync",{cloudEnabled:true});
    ownerGraph.mockClear();
    const localQueries=vi.spyOn(local.pool,"query");
    const documents=vi.spyOn(workspaceSync,"workspaceDocument");
    await local.pool.query("UPDATE workflow_streams SET status='running' WHERE book_id=$1",[bookId]);
    const connections=vi.spyOn(local.pool,"connect");
    await runtime.sync(bookId);
    // Pool queries use callback connections; exporting a book checks out a dedicated transaction client.
    expect(connections.mock.calls.some(args=>args.length===0)).toBe(false);
    connections.mockRestore();
    await local.pool.query("UPDATE workflow_streams SET status='paused' WHERE book_id=$1",[bookId]);
    localQueries.mockClear();
    await runtime.sync(bookId);
    const normalizations=new Map<unknown,number>();
    for(const [bundle] of documents.mock.calls)normalizations.set(bundle,(normalizations.get(bundle) ?? 0)+1);
    documents.mockRestore();
    // Snapshot, merge, preflight and apply each normalize once, never once per table.
    expect(Math.max(...normalizations.values())).toBeLessThanOrEqual(4);
    // The final activity check must use the open transaction's client: PGlite queues other connections.
    expect(localQueries.mock.calls.filter(([sql])=>String(sql).includes("UNION ALL SELECT 1 FROM book_write_lock"))).toHaveLength(1);
    localQueries.mockRestore();
    expect(ownerGraph).toHaveBeenCalledWith("u1");
    activate(source);
    expect(await readBookFile(bookId,"story/story_bible.md")).toBe("本地修订的世界观");
    expect((await events().snapshot(loopId))?.steps.filter(s=>s.status==="confirmed")).toHaveLength(3);
    runtime.stop();
  });

  it("keeps canonical source bindings across cloud references without making a clean copy dirty",async()=>{
    const skill="novel-source-mother-confirmed";
    const target=(await source.pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('book',$1,$1,'u1','private') RETURNING id",[bookId])).rows[0].id;
    const mother=(await source.pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('book','mother-book','母本','u1','private') RETURNING id")).rows[0].id;
    const template=(await source.pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('skill',$1,'模板','u1','private') RETURNING id",[skill])).rows[0].id;
    await source.pool.query("INSERT INTO book_source_template(book_asset_id,template_asset_id,source_book_asset_id,position,mode) VALUES($1,$2,$3,0,'fanfic-policy')",[target,template,mother]);
    await saveBook({...((await readBook(bookId))!.config),id:bookId,templateIds:[skill,"fanfic-policy"]},"u1");
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause:async()=>undefined}));
    let changes=0;
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{activate(source);try{if(String(url).endsWith("/changes"))changes++;return await cloud.request(String(url),init);}finally{activate(local);}});
    activate(local);const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:async()=>graph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    try {
      await openLocal(errorApp(runtime));await mergePreference("u1","client_sync",{cloudEnabled:true});await runtime.sync(bookId);
      expect(changes).toBe(0);
      expect(await resolveBookTemplateIds(bookId,["novel-source-stale-plan"])).toEqual(["cloud:mother-book","fanfic-policy"]);
      await runtime.prepareWrite(bookId,identity);await putBookFile(bookId,"scratch.md","保留母本继续写");await runtime.sync(bookId);
      activate(source);expect((await readBook(bookId))!.config.templateIds).toEqual([skill,"fanfic-policy"]);
      expect((await source.pool.query("SELECT source_book_asset_id FROM book_source_template WHERE book_asset_id=$1",[target])).rows[0].source_book_asset_id).toBe(mother);
    }finally {runtime.stop();}
  });
  it("loads source bytes only when read, and refreshes a clean workspace without claiming execution",async()=>{
    for(let i=0;i<3;i++)await putBookFile(bookId,`notes-${i}.md`,`云端笔记 ${i}`);
    const pause=vi.fn(async()=>undefined);
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause}));
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{activate(source);try{return await cloud.request(String(url),init);}finally{activate(local);}});
    activate(local);
    const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:async()=>graph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    const app=errorApp(runtime);
    expect((await openLocal(app)).status).toBe(200);
    expect(await listObjectKeys(bookPrefix(bookId))).toHaveLength(0);
    const queries=vi.spyOn(local.pool,"query");
    try {
      await exportContinuation(bookId,"u1",transferId,null,undefined,true);
      expect(queries.mock.calls.filter(([sql])=>String(sql).includes("AS objects FROM book"))).toHaveLength(1);
    } finally {queries.mockRestore();}
    expect(await listObjectKeys(bookPrefix(bookId))).toHaveLength(0);
    expect(await readBookFile(bookId,"story/story_bible.md")).toBe("第二次确认的世界观");
    expect((await listObjectKeys(bookPrefix(bookId))).length).toBeGreaterThan(0);
    activate(source);await putBookFile(bookId,"story/story_bible.md","网页端的新版本",{memorySources:true});activate(local);
    const refreshed=await openLocal(app);expect(await refreshed.clone().json()).toMatchObject({bookId});
    expect(await readBookFile(bookId,"story/story_bible.md")).toBe("网页端的新版本");
    expect(pause).not.toHaveBeenCalled();
    runtime.stop();
  });
  it("does not resurrect a deleted lazy file and syncs its deletion",async()=>{
    await putBookFile(bookId,"scratch.md","云端临时草稿");
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause:async()=>undefined}));
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{activate(source);try{return await cloud.request(String(url),init);}finally{activate(local);}});
    activate(local);
    const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:async()=>graph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    try {
      await openLocal(errorApp(runtime));await runtime.prepareWrite(bookId,identity);
      expect(await listBookFiles(bookId)).toContain("scratch.md");
      await deleteBookFile(bookId,"scratch.md");
      expect(await readBookFile(bookId,"scratch.md")).toBeNull();
      expect(await listBookFiles(bookId)).not.toContain("scratch.md");
      await mergePreference("u1","client_sync",{cloudEnabled:true});await runtime.sync(bookId);
      activate(source);expect(await readBookFile(bookId,"scratch.md")).toBeNull();
    } finally {runtime.stop();}
  });
  it("retries the same durable change after a lost acknowledgement and releases both leases",async()=>{
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause:async()=>undefined}));
    let lose=true;const requests:string[]=[];
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{
      activate(source);
      try {
        const result=await cloud.request(String(url),init);
        if(String(url).endsWith("/changes")) {requests.push(JSON.parse(String(init?.body)).delta.requestId);if(lose && result.ok){lose=false;throw new Error("response lost");}}
        return result;
      } finally {activate(local);}
    });
    activate(local);
    const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:async()=>graph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    await openLocal(errorApp(runtime));await runtime.prepareWrite(bookId,identity);
    await putBookFile(bookId,"story/story_bible.md","丢回执也不能丢稿",{memorySources:true});
    await mergePreference("u1","client_sync",{cloudEnabled:true});
    await expect(runtime.sync(bookId)).rejects.toThrow("response lost");
    expect((await readBookExecutionTransfer(bookId))?.syncPending).toBe(true);
    await runtime.sync(bookId);
    expect(requests).toHaveLength(2);expect(requests[0]).toBe(requests[1]);
    expect((await readBookExecutionTransfer(bookId))?.syncPending).toBe(false);
    expect((await readBookExecutionTransfer(bookId))?.expiresAt).toBe(0);
    activate(source);expect(await readBookFile(bookId,"story/story_bible.md")).toBe("丢回执也不能丢稿");
    expect((await source.pool.query("SELECT count(*)::int AS n FROM agent_memory_source_revisions")).rows[0].n).toBe(3);
    await expect(assertBookExecutionWritable(bookId,true)).resolves.toBeUndefined();
    runtime.stop();
  });
  it("renews an expired lease to retry an upload that never reached the cloud",async()=>{
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause:async()=>undefined}));
    let offline=true;const ids:string[]=[];
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{
      if(String(url).endsWith("/changes")){ids.push(JSON.parse(String(init?.body)).delta.requestId);if(offline)throw new Error("offline");}
      activate(source);try{return await cloud.request(String(url),init);}finally{activate(local);}
    });
    activate(local);const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:async()=>graph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    try {
      await openLocal(errorApp(runtime));await runtime.prepareWrite(bookId,identity);await putBookFile(bookId,"scratch.md","断网保留的草稿");
      await mergePreference("u1","client_sync",{cloudEnabled:true});await expect(runtime.sync(bookId)).rejects.toThrow("offline");
      await source.pool.query("UPDATE book SET execution_transfer=execution_transfer || '{\"expiresAt\":0}'::jsonb WHERE slug=$1",[bookId]);
      offline=false;await runtime.sync(bookId);
      expect(new Set(ids).size).toBe(1);expect((await readBookExecutionTransfer(bookId))?.syncPending).toBe(false);
      activate(source);expect(await readBookFile(bookId,"scratch.md")).toBe("断网保留的草稿");
    }finally {runtime.stop();}
  });
  it("does not publish a stale idle snapshot after local execution has started",async()=>{
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause:async()=>undefined}));
    let startDuringLease=false;let changes=0;
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{
      activate(source);let response:Response;
      try {response=await cloud.request(String(url),init);if(String(url).endsWith("/changes"))changes++;}
      finally {activate(local);}
      if(startDuringLease && String(url).endsWith("/lease"))await local.pool.query("UPDATE workflow_streams SET status='running' WHERE book_id=$1",[bookId]);
      return response;
    });
    activate(local);const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:async()=>graph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    try {
      await openLocal(errorApp(runtime));await putBookFile(bookId,"scratch.md","本地草稿");
      await mergePreference("u1","client_sync",{cloudEnabled:true});startDuringLease=true;
      await runtime.sync(bookId);
      expect(changes).toBe(0);expect((await readBookExecutionTransfer(bookId))?.syncPending).toBe(false);
      expect((await local.pool.query("SELECT status,execution_fence FROM workflow_streams WHERE book_id=$1",[bookId])).rows[0]).toMatchObject({status:"running",execution_fence:expect.stringMatching(/^local:/)});
    } finally {runtime.stop();}
  });
  it("keeps unsynced local edits when the cloud version also changed",async()=>{
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause:async()=>undefined}));
    const fakeFetch=vi.fn(async(url:unknown,init?:RequestInit)=>{activate(source);try{return await cloud.request(String(url),init);}finally{activate(local);}});
    activate(local);const runtime=createBookContinuationRoutes({cloudOrigin:()=>"https://skoob.cc",graph:async()=>graph,pause:async()=>undefined,fetch:fakeFetch as typeof fetch});
    const app=errorApp(runtime);await openLocal(app);
    await putBookFile(bookId,"story/story_bible.md","本地未上传的修改",{memorySources:true});
    activate(source);await putBookFile(bookId,"story/story_bible.md","另一端修改",{memorySources:true});activate(local);
    expect((await openLocal(app)).status).toBe(200);
    expect((await readBookExecutionTransfer(bookId))?.error).toContain("保留两端");
    expect(await readBookFile(bookId,"story/story_bible.md")).toBe("本地未上传的修改");
    activate(source);expect(await readBookFile(bookId,"story/story_bible.md")).toBe("另一端修改");runtime.stop();
  });
  it("rejects cross-book IDs and path traversal before persisting a sync batch",async()=>{
    const cloud=errorApp(createBookContinuationRoutes({cloudOrigin:()=>null,graph:async()=>graph,pause:async()=>undefined}));
    const base=workspaceDocument(await exportContinuation(bookId,"u1",transferId,null,undefined,true));
    await saveBook({id:"other-book"},"u1");
    await source.pool.query("INSERT INTO agent_session(slug,owner_user_id,book_id,session_kind,title) VALUES('other-session','u1','other-book','book','别的书')");
    await source.pool.query("UPDATE book SET execution_transfer=$2 WHERE slug=$1",[bookId,JSON.stringify({id:transferId,direction:"outgoing",status:"away",bookId,expiresAt:Date.now()+180000,revision:workspaceRevision(base)})]);
    const changed=structuredClone(base);changed.tables.agent_session.push({...changed.tables.agent_session[0],slug:"other-session"});
    const post=(delta:unknown)=>cloud.request(`http://cloud/api/v1/books/${encodeURIComponent(bookId)}/workspace/changes`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({deviceId:transferId,delta})});
    const collision=await post(workspaceDelta(base,changed,randomUUID(),workspaceRevision(base)));
    expect(collision.status).toBe(500);expect(JSON.stringify(await collision.json())).toContain("WORKSPACE_ID_COLLISION");
    expect((await source.pool.query("SELECT book_id FROM agent_session WHERE slug='other-session'")).rows[0].book_id).toBe("other-book");
    const unsafe=structuredClone(base);unsafe.objects.push({key:bookPrefix(bookId)+"../other-book/secret",sha256:"0".repeat(64)});
    const delta=workspaceDelta(base,unsafe,randomUUID(),workspaceRevision(base));delta.objects[0]!.base64="";delta.objects[0]!.sha256="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    expect((await post(delta)).status).toBe(409);
    expect((await source.pool.query("SELECT cloud_sync_pending FROM book WHERE slug=$1",[bookId])).rows[0].cloud_sync_pending).toBeNull();
  });
  it("syncs to the original only with its transfer receipt and retains full configuration and visibility",async()=>{
    activate(source);setBookPersistence(createBookPersistence());
    await source.pool.query("UPDATE book SET execution_transfer=$2 WHERE slug=$1",[bookId,JSON.stringify({id:transferId,direction:"outgoing",status:"away",expiresAt:Date.now()+180000,bookId})]);
    await source.pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('book',$1,'原书','u1','private')",[bookId]);
    const sync=clientSyncRoutes();
    const post=(id:string)=>sync.request("http://cloud/api/v1/client-sync/progress",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({localBookId:"local-copy",cloudBookId:bookId,transferId:id,bookTitle:bookId,version:25,stepType:"chapter_write",chapters:[{chapterNo:1,title:"第一章",content:"客户端确认的正文",words:10}]})});
    expect((await post("0b5c28e0-1b2f-45b3-b3a9-65906192b1ab")).status).toBe(409);
    expect((await post(transferId)).status).toBe(200);
    expect((await readBook(bookId))?.config.creationLoop).toMatchObject({loopId,model:"glm-5.3-flash"});
    expect((await source.pool.query("SELECT visibility FROM asset WHERE slug=$1",[bookId])).rows[0].visibility).toBe("private");
    expect((await source.pool.query("SELECT status FROM book_chapter WHERE book_id=$1",[bookId])).rows[0].status).toBe("approved");
    await expect(assertBookExecutionWritable(bookId,true)).rejects.toThrow("另一台设备");
  });

  it("never overwrites an existing same-name book during ordinary local sync",async()=>{
    activate(source);setBookPersistence(createBookPersistence());
    const app=clientSyncRoutes();
    const post=()=>app.request("http://cloud/api/v1/client-sync/progress",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({localBookId:bookId,bookTitle:"本地同名书",version:1,stepType:"intent"})});
    const [a,b]=await Promise.all([post(),post()]);
    expect(a.status).toBe(200);expect(b.status).toBe(200);
    const result=await a.json();expect(result.bookId).not.toBe(bookId);expect(await b.json()).toMatchObject({bookId:result.bookId});
    expect((await readBook(bookId))?.config.creationLoop).toMatchObject({loopId});
    await source.pool.query("UPDATE book SET execution_transfer=$2 WHERE slug=$1",[result.bookId,JSON.stringify({id:transferId,direction:"outgoing",status:"away",bookId:result.bookId})]);
    expect((await post()).status).toBe(409);
  });

});
