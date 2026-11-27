import { createHash } from "node:crypto";
import { AgentMediaIndexError, generalTextResult, readAgentMediaLibrary, recoverAgentMediaOriginal, saveAgentMediaOriginal,
  type AgentImageCreateInput, type AgentImageJobView, type ProductionImageCreateInput } from "@skoob/core";
import { beginAgentMediaSubmission, createAgentMediaExecutionTask, listAgentMediaExecutionTasks, listRecoverableAgentMediaExecutions,
  readAgentMediaExecutionTask, readAgentMediaExecutionTaskByRequest, writeAgentMediaExecutionTask, withAgentMediaExecutionTaskLock,
  readAgentMediaOwner, listAgentMedia, readProductionMedia, readSourceObjectBytes,
  type AgentMediaExecutionTaskRecord, type AgentMediaRecord, type ProductionExecutionContext,
  type GeneralRun, type GeneralExternalTask, type GeneralExternalObservation } from "@skoob/core/db";
import { runAsUser } from "./auth-context.js";
import { backgroundQueue } from "./background-queue.js";
import { ApiError } from "./errors.js";
import { assertAgentAccessForUser } from "./resource-access.js";
import { productionImageProvider, ProductionImageProviderError, type ProductionImageProvider, type ProductionImageConnection } from "./production-image-provider.js";

export type AgentImageTaskRecord = AgentMediaExecutionTaskRecord<AgentImageCreateInput>;
const terminal = (task: AgentImageTaskRecord) => ["completed","failed","cancelled"].includes(task.status);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,ordered(item)])) : value;
const hash = (input: AgentImageCreateInput) => createHash("sha256").update(JSON.stringify(ordered(input))).digest("hex");
const uidOf = (task: AgentImageTaskRecord) => (task.executionContext.source as {agentUid: string}).agentUid;
async function agentId(uid: string): Promise<number> {
  const owner = await readAgentMediaOwner(uid);
  if (!owner) throw new ApiError(404,"RESOURCE_NOT_FOUND","智能体不存在。");
  return owner.id;
}
const write = (task: AgentImageTaskRecord, patch: Parameters<typeof writeAgentMediaExecutionTask>[3]) =>
  writeAgentMediaExecutionTask<AgentImageCreateInput>(task.ownerId,task.agentId,task.id,patch);
async function references(ownerId: string,input: AgentImageCreateInput): Promise<ProductionExecutionContext["references"]> {
  const ref = input.reference;
  if (!ref) return [];
  let media: {mediaType: string;objectKey?: string | null;url?: string;contentType: string} | null | undefined;
  if (ref.kind === "agent_media") {
    await assertAgentAccessForUser(ref.agentUid,ownerId);
    media = (await listAgentMedia(ref.agentUid)).find(item=>item.id===ref.mediaId);
  } else media = await readProductionMedia(ownerId,ref.projectId,ref.mediaId);
  if (!media || media.mediaType !== "image" || (!media.objectKey && !media.url)) throw new ProductionImageProviderError("所选参考图片原件不存在或无权访问。",404,true,true);
  return [{ref,...(media.objectKey ? {objectKey:media.objectKey} : {url:media.url}),contentType:media.contentType || "image/png"}];
}
async function referenceOriginal(task: AgentImageTaskRecord) {
  const original = task.executionContext.references?.[0];
  if (!original) return undefined;
  await references(task.ownerId,task.request);
  let body: Uint8Array | null;
  if (original.objectKey) body = await readSourceObjectBytes(original.objectKey);
  else {
    const response = await fetch(original.url!,{redirect:"follow"});
    if (!response.ok) throw new ProductionImageProviderError(`参考原图读取返回 HTTP ${response.status}；尚未发送人物生图请求。`,503,false,true);
    body = new Uint8Array(await response.arrayBuffer());
  }
  if (!body) throw new ProductionImageProviderError("参考图片原件暂不可读；尚未发送人物生图请求。",503,false,true);
  return {body,contentType:original.contentType};
}
export async function agentImageJobView(task: AgentImageTaskRecord): Promise<AgentImageJobView> {
  const uid = uidOf(task), connection = task.executionContext.connection;
  const media = task.mediaId === null ? undefined : (await readAgentMediaLibrary(uid))?.media.find(item=>item.id===task.mediaId);
  return {id:task.id,jobId:task.id,agentUid:uid,status:task.status,prompt:task.request.prompt,size:task.request.size,
    service:connection.service,model:connection.model,protocol:connection.protocol,location:task.executionContext.location,
    ...(media?{media}:{}),...(task.error?{error:task.error}:{}),cancelRequestedAt:task.cancelRequestedAt,cancelReceipt:task.cancelReceipt,
    createdAt:task.createdAt,updatedAt:task.updatedAt};
}
export async function prepareAgentImageJob(ownerId: string,uid: string,input: AgentImageCreateInput,provider: ProductionImageProvider = productionImageProvider): Promise<AgentImageTaskRecord> {
  input = structuredClone(input);
  const id = await agentId(uid), requestHash = hash(input);
  const prior = await readAgentMediaExecutionTaskByRequest<AgentImageCreateInput>(ownerId,id,input.clientRequestId);
  if (prior) {
    if (hash(prior.request) !== requestHash) throw new ApiError(409,"AGENT_IMAGE_REQUEST_CONFLICT","该提交标识已有另一份人物生图输入；原任务保留，新重做请使用新提交标识。");
    return prior;
  }
  const connection = await provider.connection(input);
  const result = await createAgentMediaExecutionTask({ownerId,agentId:id,clientRequestId:input.clientRequestId,request:input,requestHash,
    executionContext:{location:input.location,connection,source:{agentUid:uid,agentId:id},references:await references(ownerId,input)}});
  if (hash(result.task.request) !== requestHash) throw new ApiError(409,"AGENT_IMAGE_REQUEST_CONFLICT","该提交标识已有另一份输入，请回读原任务。");
  return result.task;
}
export async function readAgentImageTask(ownerId: string,uid: string,id: string): Promise<AgentImageTaskRecord | null> {
  return readAgentMediaExecutionTask<AgentImageCreateInput>(ownerId,await agentId(uid),id);
}
async function finish(task: AgentImageTaskRecord,media: AgentMediaRecord,provider: ProductionImageProvider) {
  task = await write(task,{mediaId:media.id,status:"recoverable",error:null});
  const bytes = media.objectKey ? await readSourceObjectBytes(media.objectKey) : null;
  if (!bytes) throw new Error("已登记人物图片原件暂不可读，原任务和图库引用已保留。");
  return write(task,{status:"completed",mediaId:media.id,error:null,outputManifest:{...await provider.dimensions(bytes),
    refs:[{kind:"agent_media",agentUid:uidOf(task),mediaId:media.id}]}});
}
export async function refreshAgentImageTask(ownerId: string,uid: string,id: string,provider: ProductionImageProvider = productionImageProvider): Promise<AgentImageTaskRecord | null> {
  const initial = await readAgentImageTask(ownerId,uid,id);
  if (!initial) return null;
  const refreshed = await withAgentMediaExecutionTaskLock(ownerId,initial.agentId,id,async()=>{
    let task = await readAgentImageTask(ownerId,uid,id);
    if (!task || terminal(task)) return task;
    if (task.status === "queued" && task.cancelRequestedAt) return write(task,{status:"cancelled",cancelReceipt:{state:"cancelled",message:"人物图片尚未派发，已停止本次生成。",observedAt:new Date().toISOString()}});
    if (task.status === "queued" && !task.dispatchRequestedAt) return task;
    let original: AgentMediaRecord | null = null;
    try {
      try { original = await recoverAgentMediaOriginal(uid,task.originalRecoveryId); }
      catch(error) { if (!/AGENT_MEDIA_(RECOVERY|ORIGINAL)_NOT_FOUND/u.test(message(error))) throw error; }
      if (original) return await finish(task,original,provider);
      if (task.status !== "queued") return write(task,{status:"uncertain",error:task.error??"原人物生图请求受理结果尚未核实；该同步协议无可查句柄，未自动重新生成。"});
      const reference = await referenceOriginal(task);
      const submitting = await beginAgentMediaSubmission<AgentImageCreateInput>(ownerId,task.agentId,id);
      if (!submitting) return null;
      task = submitting;
      if (task.status !== "submitting") return task;
      // The shared provider consumes image inputs only; the output target stays the original Agent.
      const request: ProductionImageCreateInput = {...task.request,kind:"canvas"};
      const generated = await provider.submit(task.executionContext.connection as ProductionImageConnection,request,reference);
      original = (await saveAgentMediaOriginal({agentUid:uid,body:generated.body,contentType:generated.contentType,mediaType:"image",
        source:"generated",view:request.view,purpose:request.purpose,fileName:`agent-image-task-${id}.${generated.contentType==="image/jpeg"?"jpg":"png"}`,
        createdByUserId:ownerId,recoveryId:task.originalRecoveryId})).media;
      return await finish(task,original,provider);
    } catch(error) {
      const definitive = error instanceof ProductionImageProviderError && error.definitive;
      const notDispatched = error instanceof ProductionImageProviderError && error.notDispatched;
      return write(task,{status:original || task.status === "recoverable" || error instanceof AgentMediaIndexError ? "recoverable" : definitive ? "failed" : task.status === "queued" || notDispatched ? "queued" : "uncertain",error:message(error)});
    }
  });
  return refreshed ?? readAgentImageTask(ownerId,uid,id);
}
export function observeAgentImageInBackground(ownerId: string,uid: string,id: string,provider: ProductionImageProvider = productionImageProvider): void {
  void backgroundQueue.run(()=>runAsUser(ownerId,()=>refreshAgentImageTask(ownerId,uid,id,provider))).catch(async error=>{
    const task = await readAgentImageTask(ownerId,uid,id).catch(()=>null);
    if (!task || terminal(task)) return;
    await write(task,{status:task.status==="queued"?"queued":"uncertain",error:message(error)}).catch(()=>undefined);
  });
}
export async function dispatchAgentImageJob(ownerId: string,uid: string,id: string,provider: ProductionImageProvider = productionImageProvider): Promise<AgentImageTaskRecord> {
  let task = await readAgentImageTask(ownerId,uid,id);
  if (!task) throw new ApiError(404,"RESOURCE_NOT_FOUND","人物图片任务不存在或无权访问。");
  if (!terminal(task)) {
    if (!task.dispatchRequestedAt) task = await write(task,{dispatchRequestedAt:new Date().toISOString()});
    observeAgentImageInBackground(ownerId,uid,id,provider);
  }
  return task;
}
export async function createAgentImageJob(ownerId: string,uid: string,input: AgentImageCreateInput,provider: ProductionImageProvider = productionImageProvider): Promise<AgentImageTaskRecord> {
  const task = await prepareAgentImageJob(ownerId,uid,input,provider);
  await dispatchAgentImageJob(ownerId,uid,task.id,provider);
  return task;
}
export async function listAgentImageJobs(ownerId: string,uid: string,options: {before?: string;limit?: number} = {}): Promise<readonly AgentImageJobView[]> {
  return Promise.all((await listAgentMediaExecutionTasks<AgentImageCreateInput>(ownerId,await agentId(uid),options)).map(agentImageJobView));
}
export async function cancelAgentImageJob(ownerId: string,uid: string,id: string): Promise<AgentImageTaskRecord | null> {
  const initial = await readAgentImageTask(ownerId,uid,id);
  if (!initial) return null;
  const observedAt = new Date().toISOString();
  await write(initial,{cancelRequestedAt:initial.cancelRequestedAt??observedAt});
  const result = await withAgentMediaExecutionTaskLock(ownerId,initial.agentId,id,async()=>{
    const task = await readAgentImageTask(ownerId,uid,id);
    if (!task || terminal(task)) return task;
    return write(task,task.status === "queued"
      ? {status:"cancelled",cancelReceipt:{state:"cancelled",message:"人物图片尚未发送，已停止本次生成。",observedAt}}
      : {cancelReceipt:{state:"unsupported",message:"同步图片接口不能确认远端取消；已保存停止意图，原件返回后仍保留。",observedAt}});
  });
  return result ?? write(initial,{cancelReceipt:{state:"unsupported",message:"原人物生图请求正在执行，无法确认远端停止，原件仍会保留。",observedAt}});
}

// Added to the original reconciler, not a new task queue or independent Agent loop.
let recoveryCursor = "0";
export async function reconcileAgentImageExecutions(): Promise<void> {
  const tasks = await listRecoverableAgentMediaExecutions(recoveryCursor);
  recoveryCursor = tasks.length === 50 ? tasks[tasks.length-1]!.id : "0";
  for (const task of tasks) observeAgentImageInBackground(task.ownerId,uidOf(task as AgentImageTaskRecord),task.id);
}
export async function observeAgentImageExecution(run: GeneralRun,external: GeneralExternalTask): Promise<GeneralExternalObservation | null> {
  if (external.kind !== "agent_media_image") return null;
  const uid = external.resourceId;
  let task = await readAgentImageTask(run.ownerId,uid,external.externalId);
  if (!task) return {state:"running",summary:"原人物图片任务暂不可读，保留同一任务等待恢复。"};
  if (run.cancelRequested) task = await cancelAgentImageJob(run.ownerId,uid,task.id) ?? task;
  else if (task.status === "queued") task = await dispatchAgentImageJob(run.ownerId,uid,task.id);
  if (!terminal(task)) task = await refreshAgentImageTask(run.ownerId,uid,task.id) ?? task;
  if (!terminal(task)) return {state:"running",summary:task.error??"正在回收同一 Agent 的原图片任务。"};
  const state = task.status === "completed" ? "succeeded" : task.status === "cancelled" ? "cancelled" : "failed";
  const summary = state === "succeeded" ? "人物原图已保存到同一 Agent 图库。" : task.error??"原人物图片任务已停止。";
  return {state,summary,receipt:generalTextResult({status:state,agentUid:uid,taskId:task.id,job:await agentImageJobView(task),summary})};
}
