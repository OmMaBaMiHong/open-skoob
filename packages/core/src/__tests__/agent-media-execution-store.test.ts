import { afterAll,beforeAll,beforeEach,expect,it,vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
const mock=vi.hoisted(()=>({query:vi.fn(),pool:vi.fn()}));
vi.mock("../db/pool.js",()=>({queryStrict:mock.query,requirePool:mock.pool}));
import {createAgentMediaExecutionTask,readAgentMediaExecutionTask,listAgentMediaExecutionTasks,writeAgentMediaExecutionTask,
  beginAgentMediaSubmission,listRecoverableAgentMediaExecutions} from "../db/agent-media-execution-store.js";
import {createProductionExecutionTask,readProductionExecutionTask,listRecoverableProductionExecutionTasks} from "../db/production-execution-store.js";
let database:PGlite;
beforeAll(async()=>{
  database=await PGlite.create({dataDir:"memory://"});
  await database.exec("CREATE TABLE agent_media(id BIGSERIAL PRIMARY KEY,agent_id BIGINT NOT NULL,object_key TEXT)");
  for(const file of ["183_production_execution_task.sql","184_agent_media_execution_scope.sql"])
    await database.exec(await readFile(new URL(`../db/migrations/${file}`,import.meta.url),"utf8"));
});
afterAll(async()=>{await database?.close();});
beforeEach(async()=>{await database.exec("TRUNCATE production_execution_task RESTART IDENTITY");mock.query.mockReset().mockImplementation(async(sql:string,params:unknown[])=>(await database.query(sql,params)).rows);});
const connection={location:"cloud" as const,connection:{service:"custom:image",model:"image-1",baseUrl:"https://original.example/v1",protocol:"images"},source:{agentUid:"agent-a",agentId:7}};
const input={ownerId:"alice",agentId:7,clientRequestId:"same-attempt",request:{prompt:"仙子侧面"},requestHash:"one",executionContext:connection};
it("keeps Agent ownership numeric in the existing table and never invents a production project",async()=>{
  const first=await createAgentMediaExecutionTask(input),again=await createAgentMediaExecutionTask({...input,request:{prompt:"changed"}});
  expect(first.created).toBe(true);expect(again.created).toBe(false);
  expect(again.task).toMatchObject({id:first.task.id,projectId:null,agentId:7,request:{prompt:"仙子侧面"},executionContext:connection});
  expect(again.task.originalRecoveryId).toBe(first.task.originalRecoveryId);
  expect(await readAgentMediaExecutionTask("bob",7,first.task.id)).toBeNull();
  expect(await readAgentMediaExecutionTask("alice",8,first.task.id)).toBeNull();
  const project=await createProductionExecutionTask({ownerId:"alice",projectId:"7",clientRequestId:"same-attempt",kind:"image",requestHash:"one",request:{prompt:"场景"},executionContext:connection});
  expect(await readProductionExecutionTask("alice","7",first.task.id)).toBeNull();
  expect((await readProductionExecutionTask("alice","7",project.task.id))?.projectId).toBe("7");
  await expect(database.exec("INSERT INTO production_execution_task(owner_user_id,project_id,agent_id,kind,client_request_id,request_hash,status,request_snapshot,execution_context,original_recovery_id) VALUES('alice',7,7,'image','bad','bad','queued','{}','{}','x')")).rejects.toThrow();
});
it("recovers each target through its original reconciler and persists output and cancellation separately",async()=>{
  const {task}=await createAgentMediaExecutionTask(input);
  expect(await listRecoverableAgentMediaExecutions()).toEqual([]);
  const now="2026-10-26T00:00:00.000Z";
  await writeAgentMediaExecutionTask("alice",7,task.id,{dispatchRequestedAt:now,cancelRequestedAt:now});
  expect(await beginAgentMediaSubmission("alice",7,task.id)).toMatchObject({status:"queued",cancelRequestedAt:now});
  expect((await listRecoverableAgentMediaExecutions()).map(item=>item.id)).toEqual([task.id]);
  expect(await listRecoverableProductionExecutionTasks()).toEqual([]);
  const manifest={refs:[{kind:"agent_media" as const,agentUid:"agent-a",mediaId:18}],width:1024,height:1024};
  expect(await writeAgentMediaExecutionTask("alice",7,task.id,{status:"completed",mediaId:18,outputManifest:manifest,error:null})).toMatchObject({mediaId:18,outputManifest:manifest});
  expect((await listAgentMediaExecutionTasks("alice",7,{limit:1})).map(item=>item.id)).toEqual([task.id]);
  expect(mock.query.mock.calls.every(([sql])=>!/\bJOIN\b/iu.test(sql))).toBe(true);
});
