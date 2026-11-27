import {beforeEach,expect,it,vi} from "vitest";
import type {AgentImageCreateInput} from "../../../core/src/agent-media/image-contracts.js";
const db=vi.hoisted(()=>({read:vi.fn(),byRequest:vi.fn(),write:vi.fn(),begin:vi.fn(),create:vi.fn(),list:vi.fn(),lock:vi.fn(),owner:vi.fn(),agentMedia:vi.fn(),productionMedia:vi.fn(),templateMedia:vi.fn(),bytes:vi.fn(),recoverable:vi.fn()}));
const media=vi.hoisted(()=>({save:vi.fn(),recover:vi.fn(),library:vi.fn()}));
vi.mock("@skoob/core/db",()=>({readAgentMediaExecutionTask:db.read,readAgentMediaExecutionTaskByRequest:db.byRequest,writeAgentMediaExecutionTask:db.write,
  beginAgentMediaSubmission:db.begin,createAgentMediaExecutionTask:db.create,listAgentMediaExecutionTasks:db.list,withAgentMediaExecutionTaskLock:db.lock,
  listRecoverableAgentMediaExecutions:db.recoverable,readAgentMediaOwner:db.owner,listAgentMedia:db.agentMedia,readProductionMedia:db.productionMedia,
  readProductionTemplateMediaForReader:db.templateMedia,readSourceObjectBytes:db.bytes}));
vi.mock("@skoob/core",()=>({saveAgentMediaOriginal:media.save,recoverAgentMediaOriginal:media.recover,readAgentMediaLibrary:media.library,generalTextResult:(value:unknown)=>value,
  AgentMediaIndexError:class AgentMediaIndexError extends Error{constructor(readonly objectKey:string,cause:unknown,readonly recoveryId:string){super("AGENT_MEDIA_INDEX_FAILED",{cause});}}}));
vi.mock("./background-queue.js",()=>({backgroundQueue:{run:vi.fn(async()=>undefined)}}));
vi.mock("./auth-context.js",()=>({runAsUser:(_owner:string,fn:()=>unknown)=>fn()}));
vi.mock("./resource-access.js",()=>({assertAgentAccessForUser:vi.fn()}));
vi.mock("./production-image-provider.js",()=>({productionImageProvider:{},ProductionImageProviderError:class ProductionImageProviderError extends Error{constructor(message:string,readonly status?:number,readonly definitive=false,readonly notDispatched=false){super(message);}}}));
import {prepareAgentImageJob,dispatchAgentImageJob,refreshAgentImageTask,cancelAgentImageJob,agentImageJobView,type AgentImageTaskRecord} from "./agent-media-jobs.js";
import {ProductionImageProviderError,type ProductionImageProvider} from "./production-image-provider.js";
import {AgentMediaIndexError} from "@skoob/core";
const request:AgentImageCreateInput={clientRequestId:"image-1",prompt:"仙子侧面定妆",size:"1024x1024",location:"cloud",view:"侧面",purpose:"角色定妆"};
const original={id:19,agentId:7,mediaType:"image",objectKey:"agents/7/media/source",fileName:"image.png",contentType:"image/png",byteSize:3,source:"generated"};
const provider={connection:vi.fn(),submit:vi.fn(),dimensions:vi.fn()} satisfies ProductionImageProvider;
let task:AgentImageTaskRecord;
beforeEach(()=>{
  vi.clearAllMocks();
  task={id:"3",ownerId:"alice",projectId:null,agentId:7,episodeId:null,nodeId:null,shotId:null,dialogueId:null,documentRevision:null,
    kind:"image",requestHash:"hash",request:{...request},status:"queued",executionContext:{location:"cloud",source:{agentUid:"agent-a",agentId:7},
      connection:{service:"custom:image",model:"agnes-image-2.5-flash",protocol:"images",baseUrl:"https://original.example/v1",credentialReference:{id:"10",credentialId:"3",serviceKey:"custom:image"}}},
    providerRequestId:null,originalRecoveryId:"f9330dc5-a70a-47be-87bb-f5544cf46727",mediaId:null,outputManifest:null,error:null,
    dispatchRequestedAt:"2026-10-26T00:00:00.000Z",cancelRequestedAt:null,cancelReceipt:null,createdAt:"now",updatedAt:"now"};
  db.owner.mockResolvedValue({id:7,uid:"agent-a",ownerUserId:"alice"});
  db.read.mockImplementation(async(owner,agent,id)=>owner===task.ownerId&&agent===task.agentId&&id===task.id?structuredClone(task):null);
  db.lock.mockImplementation(async(_owner,_agent,_id,work)=>work());db.byRequest.mockResolvedValue(null);
  db.write.mockImplementation(async(_owner,_agent,_id,patch)=>{task={...task,...patch};return structuredClone(task);});
  db.begin.mockImplementation(async()=>{if(task.status==="queued"&&!task.cancelRequestedAt&&task.dispatchRequestedAt)task={...task,status:"submitting",error:null};return structuredClone(task);});
  db.create.mockImplementation(async input=>({task:{...task,request:input.request,requestHash:input.requestHash,executionContext:input.executionContext,dispatchRequestedAt:null},created:true}));
  db.bytes.mockResolvedValue(new Uint8Array([1,2,3]));db.agentMedia.mockResolvedValue([original]);
  media.recover.mockRejectedValue(new Error("AGENT_MEDIA_RECOVERY_NOT_FOUND"));media.save.mockResolvedValue({objectKey:original.objectKey,media:original});
  media.library.mockResolvedValue({agentUid:"agent-a",media:[{id:19,agentUid:"agent-a",url:"/original",mediaType:"image"}]});
  provider.connection.mockResolvedValue(task.executionContext.connection);provider.submit.mockResolvedValue({body:new Uint8Array([1,2,3]),contentType:"image/png"});provider.dimensions.mockResolvedValue({width:1024,height:1024});
});
it("prepares the numeric original Agent scope and frozen cloud connection before any side effect",async()=>{
  const prepared=await prepareAgentImageJob("alice","agent-a",request,provider);
  expect(prepared).toMatchObject({projectId:null,agentId:7,status:"queued",dispatchRequestedAt:null});
  expect(db.create).toHaveBeenCalledWith(expect.objectContaining({agentId:7,executionContext:expect.objectContaining({source:{agentUid:"agent-a",agentId:7}})}));
  expect(provider.submit).not.toHaveBeenCalled();
  task={...task,dispatchRequestedAt:null};expect((await refreshAgentImageTask("alice","agent-a","3",provider))?.status).toBe("queued");
  await dispatchAgentImageJob("alice","agent-a","3",provider);expect(task.dispatchRequestedAt).not.toBeNull();expect(provider.submit).not.toHaveBeenCalled();
});
it("saves generated originals exclusively to the same Agent and publishes an Agent media ref",async()=>{
  const result=await refreshAgentImageTask("alice","agent-a","3",provider);
  expect(result).toMatchObject({status:"completed",mediaId:19,outputManifest:{width:1024,height:1024,refs:[{kind:"agent_media",agentUid:"agent-a",mediaId:19}]}});
  expect(media.save).toHaveBeenCalledWith(expect.objectContaining({agentUid:"agent-a",body:new Uint8Array([1,2,3]),recoveryId:task.originalRecoveryId,source:"generated",view:"侧面"}));
  expect(media.save.mock.calls[0][0]).not.toHaveProperty("projectId");
  expect(JSON.stringify(await agentImageJobView(result!))).not.toMatch(/baseUrl|credentialReference/u);
  await refreshAgentImageTask("alice","agent-a","3",provider);expect(provider.submit).toHaveBeenCalledOnce();
});
it("recovers only the index after a PG failure and never charges for another generation",async()=>{
  media.save.mockRejectedValueOnce(new AgentMediaIndexError(original.objectKey,new Error("PG unavailable"),task.originalRecoveryId));
  expect((await refreshAgentImageTask("alice","agent-a","3",provider))?.status).toBe("recoverable");
  media.recover.mockResolvedValue(original);
  expect((await refreshAgentImageTask("alice","agent-a","3",provider))?.status).toBe("completed");
  expect(provider.submit).toHaveBeenCalledOnce();expect(media.save).toHaveBeenCalledOnce();
});
it("does not POST again after accepted status is unknown, but resumes a proven unsent credential error",async()=>{
  task={...task,status:"submitting"};expect((await refreshAgentImageTask("alice","agent-a","3",provider))?.status).toBe("uncertain");
  await refreshAgentImageTask("alice","agent-a","3",provider);expect(provider.submit).not.toHaveBeenCalled();
  task={...task,status:"queued"};provider.submit.mockRejectedValueOnce(new ProductionImageProviderError("credential unavailable",503,false,true));
  expect((await refreshAgentImageTask("alice","agent-a","3",provider))?.status).toBe("queued");
  expect((await refreshAgentImageTask("alice","agent-a","3",provider))?.status).toBe("completed");
});
it("retains the known saved-original recovery state when storage is temporarily unavailable",async()=>{
  task={...task,status:"recoverable"};media.recover.mockRejectedValue(new Error("storage unavailable"));
  expect((await refreshAgentImageTask("alice","agent-a","3",provider))?.status).toBe("recoverable");
  expect(provider.submit).not.toHaveBeenCalled();
});
it("returns the captured request after configuration changes and detects only changed input on the same attempt",async()=>{
  const first=await prepareAgentImageJob("alice","agent-a",request,provider);db.byRequest.mockResolvedValue(first);
  provider.connection.mockRejectedValue(new Error("current settings changed"));
  expect(await prepareAgentImageJob("alice","agent-a",request,provider)).toEqual(first);expect(provider.connection).toHaveBeenCalledOnce();
  await expect(prepareAgentImageJob("alice","agent-a",{...request,prompt:"changed"},provider)).rejects.toMatchObject({status:409});
});
it("records stop intent without pretending that an in-flight synchronous request can be cancelled",async()=>{
  task={...task,status:"submitting"};expect(await cancelAgentImageJob("alice","agent-a","3")).toMatchObject({status:"submitting",cancelReceipt:{state:"unsupported"}});
  task={...task,status:"queued"};expect(await cancelAgentImageJob("alice","agent-a","3")).toMatchObject({status:"cancelled",cancelReceipt:{state:"cancelled"}});
  expect(provider.submit).not.toHaveBeenCalled();
});
it("rechecks and freezes the chosen same-Agent reference rather than silently substituting a new cover",async()=>{
  const selected={...request,reference:{kind:"agent_media" as const,agentUid:"agent-a",mediaId:19}};
  const first=await prepareAgentImageJob("alice","agent-a",selected,provider);task={...first,dispatchRequestedAt:"now"};
  expect(task.executionContext.references).toEqual([{ref:selected.reference,objectKey:original.objectKey,contentType:"image/png"}]);
  await refreshAgentImageTask("alice","agent-a","3",provider);
  expect(provider.submit).toHaveBeenCalledWith(task.executionContext.connection,expect.objectContaining({reference:selected.reference}),{body:new Uint8Array([1,2,3]),contentType:"image/png"});
});
