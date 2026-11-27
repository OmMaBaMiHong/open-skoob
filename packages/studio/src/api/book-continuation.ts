import { GENERAL_TRANSFER_TABLES, generalDirectories, generalFileKey } from "./general-agent/continuation.js";
import { runsBackgroundWork } from "./process-role.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import {
  queryStrict, requirePool, readBook, ensureBookExpertTeamAsset, readBookExecutionTransfer, type BookExecutionTransfer, bookPrefix, readSourceObjectBytes, putSourceObject, withBookTransferImport, setSourceObjectCache, type SourceObjectCache, readPreference, deleteObjects,
} from "@skoob/core/db";
import { identityOf, currentIdentity } from "./auth-context.js";
import { ApiError } from "./errors.js";
import { cloudResourceId } from "./cloud-templates.js";
import { ContinuationSchema, exportContinuation, importContinuation, hashBytes, remap, TABLES, type Continuation, type Table } from "./book-continuation-data.js";
import { exportContinuationRuntime, importContinuationRuntime, runtimeFileKey, runtimeBookDirectory, validateRuntimeFiles, type ContinuationRuntime } from "./book-continuation-runtime.js";
import { exportBookBackup, replaceGraph, replaceWorkspaceGraph, validateWorkspaceGraph, type BackupGraph } from "./book-cloud-backup.js";
import { basename } from "node:path";

import { workspaceDocument, workspaceRevision, WorkspaceDeltaSchema, mergeWorkspaceDelta, workspaceDelta, workspaceRemovals, workspaceRowKey, executionManifest, type ExecutionData, type ExecutionManifest } from "./book-workspace-sync.js";

import { isCloudSyncEnabled, setClientWorkspaceLinker } from "./client-sync-uplink.js";

const idSchema = z.string().min(1).max(200).refine(s => !/[\\/\0]/u.test(s) && s !== "." && s !== "..");
function workspaceKeys(bundle:Continuation):Record<Table,Set<string>> {
  const document=workspaceDocument(bundle);
  return Object.fromEntries(TABLES.map(table=>[table,new Set(document.tables[table].map(row=>workspaceRowKey(table,row)))])) as Record<Table,Set<string>>;
}
interface Options {
  cloudOrigin: () => string | null;
  graph: (ownerId:string) => Promise<BackupGraph>;
  pause: (loopId: string) => Promise<void>;
  fetch?: typeof fetch;
  runtime?: ContinuationRuntime;
}

async function setTransfer(bookId: string, transfer: BookExecutionTransfer, fence: string | null) {
  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    // Same lock order as workflow append: stream before book.
    await db.query("UPDATE workflow_streams SET execution_fence=$2 WHERE book_id=$1", [bookId, fence]);
    await db.query("UPDATE book SET execution_transfer=$2::jsonb WHERE slug=$1", [bookId, JSON.stringify(transfer)]);
    await db.query("COMMIT");
  } catch (e) { await db.query("ROLLBACK"); throw e; } finally { db.release(); }
}

async function reserveLocal(bookId: string, ownerId: string, origin: string): Promise<{ id: string; transfer: BookExecutionTransfer & { dataReady?: boolean } }> {
  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`local-book:${ownerId}:${origin}:${bookId}`]);
    const previous = await db.query<{ slug: string; execution_transfer: BookExecutionTransfer }>(
      "SELECT slug,execution_transfer FROM book WHERE owner_user_id=$1 AND execution_transfer->>'direction'='incoming' AND execution_transfer->>'origin'=$2 AND execution_transfer->>'bookId'=$3", [ownerId,origin,bookId]);
    if (previous.rows[0]) { await db.query("COMMIT"); return { id: previous.rows[0].slug, transfer: previous.rows[0].execution_transfer }; }
    const transfer: BookExecutionTransfer = { id: randomUUID(), direction: "incoming", status: "importing", origin, bookId };
    for (let i=0; i<20; i++) {
      const id = i === 0 ? bookId : `${bookId.slice(0,170)}-cloud-${hashBytes(`${origin}:${ownerId}:${bookId}`).slice(0,8)}${i>1?`-${i}`:""}`;
      if ((await db.query("SELECT id FROM book_deletion WHERE slug=$1", [id])).rowCount) continue;
      const inserted = await db.query("INSERT INTO book(slug,title,config,owner_user_id,execution_transfer) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING slug", [id,bookId,JSON.stringify({id,title:bookId}),ownerId,JSON.stringify(transfer)]);
      if (inserted.rowCount) { await db.query("COMMIT"); return { id,transfer }; }
    }
    throw new ApiError(409,"BOOK_ID_TAKEN","无法分配本地作品标识，请稍后重试。");
  } catch (e) { await db.query("ROLLBACK"); throw e; } finally { db.release(); }
}

export function createBookContinuationRoutes(options: Options) {
  const app = new Hono();
  const running = new Map<string,Promise<{ bookId:string; creationMode:unknown }>>();
  const tokens = new Map<string,string>();
  const request = async (origin:string,owner:string,token:string,book:string,path:string,body?:unknown) => {
    const response=await (options.fetch ?? fetch)(`${origin}/api/v1/books/${encodeURIComponent(book)}/workspace/${path}${path.startsWith("snapshot")?`${path.includes("?")?"&":"?"}generalStateVersion=1`:""}`, {
      method:body===undefined?"GET":"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${token}`,"X-Skoob-User":owner},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(120_000),redirect:"error",
    });
    if(!response.ok) {
      const data=await response.json().catch(()=>null) as {error?:{code?:string;message?:string}} | null;
      throw new ApiError(response.status===404?503:response.status as 400,data?.error?.code ?? "WORKSPACE_UNAVAILABLE",data?.error?.message ?? "暂时无法读取云端作品，本地内容已保留，请稍后重试。");
    }
    return response;
  };
  const owner = async (bookId:string,userId:string | null) => {
    const book=await readBook(bookId);
    if(!userId || !book || book.ownerUserId!==userId)throw new ApiError(403,"NOT_OWNER","只能同步自己的作品。");
    return book;
  };
  const snapshot = async (bookId:string,ownerId:string,id:string) => {
    const bundle=await exportContinuation(bookId,ownerId,id,null,undefined,true);
    return {bundle,revision:workspaceRevision(workspaceDocument(bundle))};
  };
  const active = async (bookId:string,db:Pick<ReturnType<typeof requirePool>,"query">=requirePool()) => {
    const {rows}=await db.query(`SELECT 1 FROM workflow_streams WHERE book_id=$1 AND status IN ('running','queued')
      UNION ALL SELECT 1 FROM book_write_lock WHERE book_id=$1 AND heartbeat_at>now()-interval '3 minutes'
      UNION ALL SELECT 1 FROM agent_subtasks WHERE (spec->'context'->>'bookId'=$1 OR context_packet->'scope'->>'bookId'=$1) AND status IN ('running','queued','uncertain')
      UNION ALL SELECT 1 FROM agent_run WHERE session_id IN (SELECT session_id FROM agent_interaction_binding WHERE resource_kind='book' AND resource_id=$1) AND status IN ('queued','running','cancelling')
      UNION ALL SELECT 1 FROM studio_task_snapshots WHERE session_id IN (SELECT slug FROM agent_session WHERE book_id=$1) AND snapshot->'execution'->>'status' IN ('running','processing') LIMIT 1`,[bookId]);
    return rows.length>0;
  };
  app.get("/api/v1/books/:id/workspace/snapshot",async c=>{
    const book=idSchema.parse(c.req.param("id")),identity=await identityOf(c);await owner(book,identity.userId);
    const result=await snapshot(book,identity.userId!,idSchema.parse(c.req.query("device") ?? randomUUID()));
    if(c.req.query("generalStateVersion")!=="1") {
      // Older desktops parse tables strictly. Negotiate the extension while
      // retaining the server revision and existing book-only sync protocol.
      const {generalStateVersion:_,...bundle}=result.bundle;
      const roots=generalDirectories(bundle.tables.agent_session);
      return c.json({...result,bundle:{...bundle,tables:Object.fromEntries(Object.entries(bundle.tables).filter(([table])=>!(GENERAL_TRANSFER_TABLES as readonly string[]).includes(table))),objects:bundle.objects.filter(o=>!generalFileKey(o.key,roots))}});
    }
    return c.json(result);
  });
  app.get("/api/v1/books/:id/workspace/object",async c=>{
    const bookId=idSchema.parse(c.req.param("id")),identity=await identityOf(c),book=await owner(bookId,identity.userId);
    const key=z.string().min(1).parse(c.req.query("key"));
    const workflows=await queryStrict<{workflow_id:string}>("SELECT workflow_id FROM workflow_streams WHERE book_id=$1",[bookId]);
    const artifacts=await queryStrict<{object_key:string}>("SELECT object_key FROM workflow_artifact WHERE workflow_id=ANY($1::text[])",[workflows.map(r=>r.workflow_id)]);
    const agents=await queryStrict<{agent_id:string}>("SELECT agent_id FROM agent_book WHERE book_id=$1",[bookId]);
    const covers=await queryStrict<{cover_key:string}>("SELECT cover_key FROM agent WHERE id=ANY($1::bigint[])",[agents.map(r=>r.agent_id)]);
    const sessions=await queryStrict<{slug:string}>("SELECT s.slug FROM agent_session s WHERE s.owner_user_id=$1 AND (s.book_id=$2 OR s.slug IN (SELECT session_id FROM agent_interaction_binding WHERE owner_id=$1 AND resource_kind='book' AND resource_id=$2))",[identity.userId,bookId]);
    const generalKey=generalFileKey(key,generalDirectories(sessions));
    if(key.split("/").some(p=>p==="..") || key.includes("\\") || key.includes("\0") || !(generalKey || key.startsWith(bookPrefix(bookId)) || key===book.coverKey || artifacts.some(r=>r.object_key===key) || covers.some(r=>r.cover_key===key)))throw new ApiError(403,"WORKSPACE_SCOPE_INVALID","文件不属于这本作品。");
    const bytes=await readSourceObjectBytes(key);
    if(!bytes)throw new ApiError(404,"FILE_NOT_FOUND","文件不存在。");
    if(c.req.query("sha256") && hashBytes(bytes)!==c.req.query("sha256"))throw new ApiError(409,"WORKSPACE_VERSION_CONFLICT","云端文件已经更新，请重新打开作品。");
    return new Response(Buffer.from(bytes),{headers:{"Content-Type":"application/octet-stream","Cache-Control":"private, no-store"}});
  });
  const execution=async(bookId:string,ownerId:string):Promise<ExecutionData>=>{
    const book=await owner(bookId,ownerId);
    const graphId=String(book.config.tianyanGraphId ?? "");
    const runs=await queryStrict<{run_id:string}>("SELECT run_id FROM tianyan_run WHERE book_id=$1",[bookId]);
    const graph=graphId?(await exportBookBackup(bookId,await options.graph(ownerId),false)).graph:null;
    const runtime=options.runtime?await exportContinuationRuntime(options.runtime,ownerId,bookId,graphId,String(book.config.tianyanSimDir ?? ""),runs.map(r=>r.run_id)):[];
    return {graph,runtime};
  };
  app.get("/api/v1/books/:id/workspace/execution",async c=>{
    const bookId=idSchema.parse(c.req.param("id")),identity=await identityOf(c);
    return c.json(await execution(bookId,identity.userId!));
  });
  app.post("/api/v1/books/:id/workspace/lease",async c=>{
    const bookId=idSchema.parse(c.req.param("id")),identity=await identityOf(c),book=await owner(bookId,identity.userId);
    const input=z.object({deviceId:z.string().uuid(),revision:z.string()}).parse(await c.req.json());
    const db=await requirePool().connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT workflow_id FROM workflow_streams WHERE book_id=$1 FOR UPDATE",[bookId]);
      const state=(await db.query<{execution_transfer:BookExecutionTransfer;cloud_sync_pending:unknown}>("SELECT execution_transfer,cloud_sync_pending FROM book WHERE slug=$1 FOR UPDATE",[bookId])).rows[0];
      if(state?.cloud_sync_pending)throw new ApiError(409,"WORKSPACE_SYNC_PENDING","上一批修改正在同步，请稍后重试。");
      const prior=state?.execution_transfer;
      if(prior && prior.id!==input.deviceId && (prior.expiresAt ?? 0)>Date.now())throw new ApiError(409,"WORKSPACE_BUSY","这本书正在另一台设备上执行。");
      const expiresAt=Date.now()+180_000;
      if(prior?.id===input.deviceId && prior.status==="away" && prior.revision===input.revision && (prior.expiresAt ?? 0)>Date.now()) {
        await db.query("UPDATE book SET execution_transfer=execution_transfer || jsonb_build_object('expiresAt',$2::bigint) WHERE slug=$1",[bookId,expiresAt]);
        await db.query("UPDATE workflow_streams SET execution_fence=$2 WHERE book_id=$1",[bookId,`remote:${expiresAt}`]);
        await db.query("COMMIT");return c.json({expiresAt});
      }
      await db.query("UPDATE book SET execution_transfer=$2 WHERE slug=$1",[bookId,JSON.stringify({id:input.deviceId,direction:"outgoing",status:"preparing",origin:"",bookId,expiresAt})]);
      await db.query("UPDATE workflow_streams SET execution_fence='preparing' WHERE book_id=$1",[bookId]);
      await db.query("COMMIT");
      const loop=book.config.creationLoop as {loopId?:string}|undefined;
      if(loop?.loopId)await options.pause(loop.loopId);
      const streams=await queryStrict<{workflow_id:string}>("SELECT workflow_id FROM workflow_streams WHERE book_id=$1",[bookId]);
      const leases=await queryStrict("SELECT workflow_id FROM workflow_leases WHERE workflow_id=ANY($1::text[]) AND lease_expires_at>$2",[streams.map(r=>r.workflow_id),Date.now()]);
      const locks=await queryStrict("SELECT book_id FROM book_write_lock WHERE book_id=$1 AND heartbeat_at>now()-interval '3 minutes'",[bookId]);
      if(leases.length || locks.length || await active(bookId))throw new ApiError(409,"TRANSFER_DRAINING","正在等待云端任务安全暂停，请稍后再继续。");
      const current=await snapshot(bookId,identity.userId!,input.deviceId);
      if(current.revision!==input.revision)throw new ApiError(409,"WORKSPACE_VERSION_CONFLICT","云端作品已经更新，请重新打开作品；本地修改已保留。");
      await setTransfer(bookId,{id:input.deviceId,direction:"outgoing",status:"away",origin:"",bookId,expiresAt,revision:current.revision},`remote:${expiresAt}`);
      return c.json({expiresAt});
    } catch(error) {
      await db.query("ROLLBACK");
      if(!(error instanceof ApiError && error.code==="TRANSFER_DRAINING")) {
        await db.query("BEGIN");
        await db.query("SELECT workflow_id FROM workflow_streams WHERE book_id=$1 FOR UPDATE",[bookId]);
        const cleared=await db.query("UPDATE book SET execution_transfer=NULL WHERE slug=$1 AND execution_transfer->>'id'=$2 AND execution_transfer->>'status'='preparing' RETURNING id",[bookId,input.deviceId]);
        if(cleared.rowCount)await db.query("UPDATE workflow_streams SET execution_fence=NULL WHERE book_id=$1 AND execution_fence='preparing'",[bookId]);
        await db.query("COMMIT");
      }
      throw error;
    } finally {db.release();}
  });
  type PendingCloud={requestId:string;hash:string;deviceId:string;before:Continuation;merged:Continuation;removedObjects:string[];executionBefore?:ExecutionData;executionAfter?:ExecutionData;executionManifest?:ExecutionManifest};
  const applying=new Map<string,Promise<string>>();
  const finishCloud=async(bookId:string,ownerId:string,pending:PendingCloud):Promise<string>=>{
    const existing=applying.get(bookId);if(existing)return existing;
    const action=(async()=>{
      const lock=await requirePool().connect();
      try {
      await lock.query("SELECT pg_advisory_lock(hashtext($1))",[`workspace-apply:${bookId}`]);
      const state=(await lock.query("SELECT cloud_sync_pending,execution_transfer FROM book WHERE slug=$1",[bookId])).rows[0];
      if(!state.cloud_sync_pending && state.execution_transfer?.requestId===pending.requestId)return String(state.execution_transfer.revision);
      if(state.cloud_sync_pending?.requestId!==pending.requestId)throw new Error("WORKSPACE_REQUEST_CONFLICT");
      if(pending.executionAfter) {
        if(pending.executionAfter.graph && executionManifest(pending.executionBefore!).graphHash!==executionManifest(pending.executionAfter).graphHash)await replaceWorkspaceGraph(await options.graph(ownerId),pending.executionAfter.graph);
        if(pending.executionAfter.runtime.length) {
          if(!options.runtime)throw new Error("WORKSPACE_RUNTIME_UNAVAILABLE");
          const graphId=String(pending.merged.backup.book.config.tianyanGraphId ?? "");
          await importContinuationRuntime(pending.executionAfter.runtime,options.runtime,ownerId,bookId,bookId,graphId,graphId,pending.executionBefore!.runtime);
        }
      }
      const keys=workspaceKeys(pending.before);
      await withBookTransferImport(bookId,()=>importContinuation(pending.merged,bookId,ownerId,null,options.runtime,{merge:true,removed:workspaceRemovals(pending.before,pending.merged),existingKeys:keys}));
      await deleteObjects(pending.removedObjects);
      const revision=(await snapshot(bookId,ownerId,pending.deviceId)).revision;
      const db=await requirePool().connect();
      try {
        await db.query("BEGIN");
        await db.query("UPDATE workflow_streams SET execution_fence=NULL WHERE book_id=$1",[bookId]);
        await db.query("UPDATE book SET execution_transfer=execution_transfer || jsonb_build_object('requestId',$2::text,'revision',$3::text,'requestHash',$4::text,'expiresAt',0,'executionBaseline',$5::jsonb),cloud_sync_pending=NULL WHERE slug=$1",[bookId,pending.requestId,revision,pending.hash,JSON.stringify(pending.executionManifest ?? null)]);
        await db.query("COMMIT");
      } catch(error) {await db.query("ROLLBACK");throw error;} finally {db.release();}
      return revision;
      } finally {await lock.query("SELECT pg_advisory_unlock(hashtext($1))",[`workspace-apply:${bookId}`]);lock.release();}
    })();
    applying.set(bookId,action);void action.finally(()=>applying.delete(bookId)).catch(()=>undefined);return action;
  };
  app.post("/api/v1/books/:id/workspace/changes",async c=>{
    const bookId=idSchema.parse(c.req.param("id")),identity=await identityOf(c);await owner(bookId,identity.userId);
    const {deviceId,delta}=z.object({deviceId:z.string().uuid(),delta:WorkspaceDeltaSchema}).parse(await c.req.json());
    const transfer=await readBookExecutionTransfer(bookId),receiptHash=hashBytes(JSON.stringify(delta));
    const [state]=await queryStrict<{execution_transfer:BookExecutionTransfer & {requestId?:string;requestHash?:string};cloud_sync_pending:PendingCloud|null}>("SELECT execution_transfer,cloud_sync_pending FROM book WHERE slug=$1",[bookId]);
    if(transfer?.id===deviceId && state?.execution_transfer.requestId===delta.requestId) {
      if(state.execution_transfer.requestHash!==receiptHash)throw new ApiError(409,"WORKSPACE_REQUEST_CONFLICT","同步请求内容已变化。");
      return c.json({revision:state.execution_transfer.revision,executionBaseline:state.execution_transfer.executionBaseline});
    }
    if(state?.cloud_sync_pending) {
      if(state.cloud_sync_pending.deviceId!==deviceId || state.cloud_sync_pending.requestId!==delta.requestId || state.cloud_sync_pending.hash!==receiptHash)throw new ApiError(409,"WORKSPACE_SYNC_PENDING","上一批修改正在同步，请稍后重试。");
      return c.json({revision:await finishCloud(bookId,identity.userId!,state.cloud_sync_pending),executionBaseline:state.cloud_sync_pending.executionManifest});
    }
    if(transfer?.id!==deviceId || (transfer.expiresAt ?? 0)<=Date.now())throw new ApiError(409,"WORKSPACE_LEASE_EXPIRED","执行租约已结束，请重新同步；本地修改已保留。");
    const current=await snapshot(bookId,identity.userId!,deviceId);
    let merged:Continuation;
    try {merged=mergeWorkspaceDelta(workspaceDocument(current.bundle),delta);}
    catch(error) {throw new ApiError(409,"WORKSPACE_VERSION_CONFLICT",error instanceof Error?error.message:"云端内容已变化，本地修改已保留。");}
    if(merged.tables.agent_run.some(r=>["queued","running","cancelling"].includes(String(r.status))) || merged.tables.workflow_streams.some(r=>["running","queued"].includes(String(r.status))) || merged.tables.agent_subtasks.some(r=>["running","queued"].includes(String(r.status))))throw new ApiError(409,"WORKSPACE_RUNNING","任务执行中，只能在安全停止后同步执行状态。");
    for(const object of delta.objects)if(object.sha256 && !object.key.startsWith(bookPrefix(bookId)) && !object.key.startsWith("workflow-artifacts/")) {
      const existing=await readSourceObjectBytes(object.key);
      if(existing && hashBytes(existing)!==object.sha256)throw new ApiError(409,"WORKSPACE_OBJECT_CONFLICT","共享素材不能被同步覆盖，请使用新素材。");
    }
    const preflightKeys=workspaceKeys(current.bundle);
    await withBookTransferImport(bookId,()=>importContinuation(merged,bookId,identity.userId!,null,options.runtime,{merge:true,removed:workspaceRemovals(current.bundle,merged),existingKeys:preflightKeys,dryRun:true}));
    const pending:PendingCloud={requestId:delta.requestId,hash:receiptHash,deviceId,before:current.bundle,merged,removedObjects:delta.objects.filter(o=>o.sha256===null && (o.key.startsWith(bookPrefix(bookId)) || o.key.startsWith("workflow-artifacts/"))).map(o=>o.key)};
    if(delta.execution) {
      validateRuntimeFiles(delta.execution.runtime,identity.userId!,bookId);
      const before=await execution(bookId,identity.userId!);
      if(executionManifest(before).digest!==delta.execution.before)throw new ApiError(409,"WORKSPACE_VERSION_CONFLICT","云端仿真资料已变化，本地内容已保留。");
      const graphId=String(merged.backup.book.config.tianyanGraphId ?? "");
      if(delta.execution.graph) {
        validateWorkspaceGraph(delta.execution.graph);
        if(delta.execution.graph.graphId!==graphId || before.graph && before.graph.graphId!==graphId)throw new ApiError(403,"WORKSPACE_SCOPE_INVALID","图谱不属于这本作品。");
        const others=await queryStrict("SELECT id FROM book WHERE slug<>$1 AND config->>'tianyanGraphId'=$2 LIMIT 1",[bookId,graphId]);
        if(others.length)throw new ApiError(403,"WORKSPACE_SCOPE_INVALID","不能覆盖其他作品的图谱。");
        if(!before.graph) {
          const existing=await (await options.graph(identity.userId!)).executeRead("MATCH (n {graph_id:$graphId}) RETURN n LIMIT 1",{graphId});
          if(existing.length)throw new ApiError(409,"WORKSPACE_GRAPH_COLLISION","图谱标识已存在，本地内容已保留。");
        }
      }
      const runs=new Set(merged.tables.tianyan_run.map(r=>String(r.run_id)));
      if(merged.backup.book.config.tianyanSimDir)runs.add(basename(String(merged.backup.book.config.tianyanSimDir)));
      for(const file of delta.execution.runtime)if(file.group==="creation"?file.directory!==runtimeBookDirectory(identity.userId!,bookId):!runs.has(file.directory))throw new ApiError(403,"WORKSPACE_SCOPE_INVALID","仿真存档不属于这本作品。");
      const files=new Map(before.runtime.map(f=>[runtimeFileKey(f),f]));
      for(const file of delta.execution.runtime)files.set(runtimeFileKey(file),file);
      pending.executionBefore=before;
      pending.executionAfter={graph:delta.execution.graph===undefined?before.graph:delta.execution.graph,runtime:[...files.values()]};
      pending.executionManifest=executionManifest(pending.executionAfter);
    }
    const db=await requirePool().connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT workflow_id FROM workflow_streams WHERE book_id=$1 FOR UPDATE",[bookId]);
      const locked=(await db.query("SELECT execution_transfer,cloud_sync_pending FROM book WHERE slug=$1 FOR UPDATE",[bookId])).rows[0];
      if(locked.cloud_sync_pending || locked.execution_transfer?.id!==deviceId || locked.execution_transfer.revision!==delta.revision || Number(locked.execution_transfer.expiresAt)<=Date.now())throw new ApiError(409,"WORKSPACE_SYNC_PENDING","同步状态发生变化，请重试。");
      await db.query("UPDATE workflow_streams SET execution_fence='syncing' WHERE book_id=$1",[bookId]);
      await db.query("UPDATE book SET cloud_sync_pending=$2 WHERE slug=$1",[bookId,JSON.stringify(pending)]);
      await db.query("COMMIT");
    } catch(error) {await db.query("ROLLBACK");throw error;} finally {db.release();}
    return c.json({revision:await finishCloud(bookId,identity.userId!,pending),executionBaseline:pending.executionManifest});
  });

  app.get("/api/v1/books/:id/workspace/status",async c=>{
    const bookId=idSchema.parse(c.req.param("id")),identity=await identityOf(c);await owner(bookId,identity.userId);
    const [state]=await queryStrict<{direction:string;expires_at:string;error:string|null;pending:boolean}>("SELECT execution_transfer->>'direction' AS direction,execution_transfer->>'expiresAt' AS expires_at,execution_transfer->>'error' AS error,cloud_sync_pending IS NOT NULL AS pending FROM book WHERE slug=$1",[bookId]);
    return c.json({linked:state?.direction==="incoming",enabled:state?.direction==="incoming"?await isCloudSyncEnabled(identity.userId!):false,pending:state?.pending??false,error:state?.error??null});
  });
  const remember = async (bookId:string) => {
    const [row]=await queryStrict<{owner_user_id:string;execution_transfer:BookExecutionTransfer}>("SELECT owner_user_id,execution_transfer FROM book WHERE slug=$1",[bookId]);
    return row;
  };
  const open = async (bookId:string,userId:string,token:string,origin:string) => {
    const local=await reserveLocal(bookId,userId,origin);
    tokens.set(userId,token);
    const ready=local.transfer.status==="ready";
    if(ready && (local.transfer.expiresAt ?? 0)>Date.now() && await active(local.id))return {bookId:local.id,creationMode:(await readBook(local.id))?.creationMode ?? "guided"};
    const data=await (await request(origin,userId,token,bookId,`snapshot?device=${local.transfer.id}`)).json() as {bundle:unknown;revision:string};
    const bundle=ContinuationSchema.parse(data.bundle);
    if(bundle.ownerId!==userId || bundle.backup.book.id!==bookId)throw new ApiError(403,"WORKSPACE_SCOPE_INVALID","云端作品身份不一致。");
    if(ready && data.revision===local.transfer.revision)return {bookId:local.id,creationMode:(await readBook(local.id))?.creationMode ?? "guided"};
    const previous=ready ? await exportContinuation(local.id,userId,local.transfer.id,null,undefined,true) : null;
    if(previous && workspaceRevision(workspaceDocument(previous,bookId))!==workspaceRevision(workspaceDocument(local.transfer.baseline as Continuation))) {
      await queryStrict("UPDATE book SET execution_transfer=execution_transfer || jsonb_build_object('error',$2::text) WHERE slug=$1",[local.id,"云端有新的修改，本地修改也尚未同步，已保留两端内容。"]);
      return {bookId:local.id,creationMode:(await readBook(local.id))?.creationMode ?? "guided"};
    }
    // General files are required to resume tools immediately; book chapters keep
    // their existing on-demand cache. Fetch only missing session-owned objects.
    const generalRoots=generalDirectories(bundle.tables.agent_session);
    for(const object of bundle.objects)if(generalFileKey(object.key,generalRoots)) {
      const cached=await readSourceObjectBytes(object.key);
      const bytes=cached && hashBytes(cached)===object.sha256 ? cached : new Uint8Array(await (await request(origin,userId,token,bookId,`object?${new URLSearchParams({key:object.key,sha256:object.sha256})}`)).arrayBuffer());
      if(hashBytes(bytes)!==object.sha256)throw new Error("WORKSPACE_OBJECT_INVALID");
      object.base64=Buffer.from(bytes).toString("base64");
    }
    const next=workspaceDocument(bundle,local.id);
    for(const object of next.objects)if(generalFileKey(object.key,generalRoots))object.base64=bundle.objects.find(o=>o.key===object.key)?.base64;
    const existingKeys=previous?workspaceKeys(previous):undefined;
    if(previous)await withBookTransferImport(local.id,()=>importContinuation(next,local.id,userId,null,options.runtime,{merge:true,removed:workspaceRemovals(previous,next),existingKeys,dryRun:true}));
    if(previous) {
      const oldObjects=workspaceDocument(previous).objects;
      await deleteObjects(oldObjects.filter(o=>next.objects.find(n=>n.key===o.key)?.sha256!==o.sha256).map(o=>o.key));
    }
    await importContinuation(previous?next:bundle,local.id,userId,null,options.runtime,{merge:Boolean(previous || local.transfer.dataReady),removed:previous?workspaceRemovals(previous,next):{},existingKeys});
    const restored=await readBook(local.id);
    await ensureBookExpertTeamAsset({bookId:local.id,title:restored?.title ?? bookId,creatorUserId:userId});
    await setTransfer(local.id,{...local.transfer,status:"ready",dataReady:true,revision:data.revision,baseline:bundle,executionReady:false,executionBaseline:undefined,expiresAt:0,error:undefined,deletedObjects:[]},"cached");
    return {bookId:local.id,creationMode:restored?.creationMode ?? "guided"};
  };
  app.post("/api/v1/local-books/open",async c=>{
    const origin=options.cloudOrigin();if(!origin)throw new ApiError(409,"LOCAL_ONLY","请在客户端打开云端作品。");
    const identity=await identityOf(c);if(!identity.userId || !identity.accessToken)throw new ApiError(401,"LOGIN_REQUIRED","请先登录。");
    const {bookId:ref}=z.object({bookId:z.string()}).parse(await c.req.json());
    let bookId=idSchema.parse(ref.startsWith("cloud:")?cloudResourceId(ref):ref);
    if(!ref.startsWith("cloud:")) {
      const localBook=await owner(bookId,identity.userId),state=await readBookExecutionTransfer(bookId);
      if(state?.direction!=="incoming")return c.json({bookId,creationMode:localBook.creationMode});
      bookId=state.bookId;
    }
    const key=`${identity.userId}:${bookId}`;
    let pending=running.get(key);
    if(!pending) {pending=open(bookId,identity.userId,identity.accessToken,origin);running.set(key,pending);void pending.catch(()=>undefined);}
    try {
      const value=await Promise.race([pending,new Promise<null>(resolve=>setTimeout(()=>resolve(null),100))]);
      if(value===null)return c.json({status:"preparing"},202);
      running.delete(key);return c.json(value);
    } catch(error) {running.delete(key);throw error;}
  });
  const flushPending=async(bookId:string,ownerId:string,token:string)=>{
    const [row]=await queryStrict<{execution_transfer:BookExecutionTransfer;cloud_sync_pending:{delta?:unknown;after?:Continuation}|null}>("SELECT execution_transfer,cloud_sync_pending FROM book WHERE slug=$1",[bookId]);
    if(!row?.cloud_sync_pending?.delta)return false;
    const transfer=row.execution_transfer,delta=WorkspaceDeltaSchema.parse(row.cloud_sync_pending.delta);
    const send=()=>request(transfer.origin,ownerId,token,transfer.bookId,"changes",{deviceId:transfer.id,delta});
    let receipt:Response;
    try {receipt=await send();}
    catch(error) {
      if(!(error instanceof ApiError) || error.code!=="WORKSPACE_LEASE_EXPIRED")throw error;
      await request(transfer.origin,ownerId,token,transfer.bookId,"lease",{deviceId:transfer.id,revision:delta.revision});
      receipt=await send();
    }
    const response=await receipt.json() as {revision:string;executionBaseline?:ExecutionManifest};
    const db=await requirePool().connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT workflow_id FROM workflow_streams WHERE book_id=$1 FOR UPDATE",[bookId]);
      const cleared=await db.query("UPDATE book SET execution_transfer=execution_transfer || jsonb_build_object('baseline',$2::jsonb,'revision',$3::text,'error',null,'expiresAt',0,'executionBaseline',$5::jsonb),cloud_sync_pending=NULL WHERE slug=$1 AND cloud_sync_pending->>'requestId'=$4 RETURNING id",[bookId,JSON.stringify(row.cloud_sync_pending.after),response.revision,delta.requestId,JSON.stringify(response.executionBaseline ?? transfer.executionBaseline ?? null)]);
      if(cleared.rowCount)await db.query("UPDATE workflow_streams SET execution_fence='cached' WHERE book_id=$1",[bookId]);
      await db.query("COMMIT");
    } catch(error) {await db.query("ROLLBACK");throw error;} finally {db.release();}
    return true;
  };
  const prepareWrite=async(bookId:string,identity:{userId:string|null;accessToken?:string|null})=>{
    const row=await remember(bookId),transfer=row?.execution_transfer;
    if(transfer?.direction!=="incoming")return;
    if(!identity.userId || row.owner_user_id!==identity.userId)throw new ApiError(403,"NOT_OWNER","只能操作自己的作品。");
    const token=identity.accessToken ?? tokens.get(identity.userId) ?? (await readPreference<{uploadToken?:string}>(identity.userId,"client_sync"))?.uploadToken;
    if(!token)throw new ApiError(401,"LOGIN_REQUIRED","请重新登录后继续。");
    tokens.set(identity.userId,token);
    if(await flushPending(bookId,identity.userId,token))return prepareWrite(bookId,identity);
    if(transfer.executionReady && transfer.executionBaseline && (transfer.expiresAt ?? 0)>Date.now()+90_000)return;
    const result=await (await request(transfer.origin,identity.userId,token,transfer.bookId,"lease",{deviceId:transfer.id,revision:transfer.revision})).json() as {expiresAt:number};
    if(!transfer.executionReady || !transfer.executionBaseline) {
      const aux=await (await request(transfer.origin,identity.userId,token,transfer.bookId,"execution")).json() as ExecutionData;
      if(!transfer.executionReady) {
      const base=transfer.baseline as Continuation;
      if(aux.graph) {
        validateWorkspaceGraph(aux.graph);
        if((await queryStrict("SELECT id FROM book WHERE slug<>$1 AND config->>'tianyanGraphId'=$2 LIMIT 1",[bookId,aux.graph.graphId])).length)throw new ApiError(409,"WORKSPACE_GRAPH_COLLISION","本机另一本作品使用了相同的图谱标识，已保留两本作品的数据。");
      }
      if(aux.graph)await replaceGraph(await options.graph(identity.userId),{...aux.graph,nodes:aux.graph.nodes.map(n=>({...n,properties:{...remap(n.properties,transfer.bookId,bookId,"","") as Record<string,unknown>,...(n.labels.includes("Book")&&n.properties.id===transfer.bookId?{id:bookId}:{})}}))},aux.graph.graphId);
      if(aux.runtime.length && !options.runtime)throw new Error("WORKSPACE_RUNTIME_UNAVAILABLE");
      if(options.runtime)await importContinuationRuntime(aux.runtime,options.runtime,identity.userId,transfer.bookId,bookId,String(base.backup.book.config.tianyanGraphId ?? ""),String(base.backup.book.config.tianyanGraphId ?? ""));
      }
      transfer.executionBaseline=executionManifest(aux);
    }
    await setTransfer(bookId,{...transfer,expiresAt:result.expiresAt,executionReady:true},`local:${result.expiresAt}`);
  };
  let ticking=false;
  const sync=async(bookId:string)=>{
    const row=await remember(bookId),transfer=row?.execution_transfer;
    if(transfer?.direction!=="incoming" || transfer.status!=="ready")return;
    const ownerId=row.owner_user_id;
    if(!await isCloudSyncEnabled(ownerId))return;
    const token=tokens.get(ownerId) ?? (await readPreference<{uploadToken?:string}>(ownerId,"client_sync"))?.uploadToken;
    if(!token)return;
    tokens.set(ownerId,token);
    if(await flushPending(bookId,ownerId,token))return;
    if(await active(bookId))return;
    const local=await exportContinuation(bookId,ownerId,transfer.id,null,undefined,true);
    const before=workspaceDocument(transfer.baseline as Continuation),after=workspaceDocument(local,transfer.bookId);
    let aux:ExecutionData|undefined,manifest:ExecutionManifest|undefined;
    if(transfer.executionReady) {
      const localAux=await execution(bookId,ownerId);
      aux=remap(localAux,bookId,transfer.bookId,"","") as ExecutionData;
      if(aux.graph)aux.graph.nodes=aux.graph.nodes.map(n=>({...n,properties:{...n.properties,...(n.labels.includes("Book")&&n.properties.id===bookId?{id:transfer.bookId}:{})}}));
      aux.runtime=aux.runtime.map(f=>({...f,directory:f.group==="creation"?runtimeBookDirectory(ownerId,transfer.bookId):f.directory}));
      manifest=executionManifest(aux);
    }
    if(workspaceRevision(before)===workspaceRevision(after) && (!manifest || manifest.digest===(transfer.executionBaseline as ExecutionManifest|undefined)?.digest))return;
    await prepareWrite(bookId,{userId:ownerId,accessToken:token});
    const delta=workspaceDelta(before,after,randomUUID(),transfer.revision!);
    if(aux && manifest) {
      const baseline=(await readBookExecutionTransfer(bookId))!.executionBaseline as ExecutionManifest;
      if(manifest.digest!==baseline.digest)delta.execution={before:baseline.digest,...(manifest.graphHash!==baseline.graphHash?{graph:aux.graph}:{}),runtime:aux.runtime.filter(f=>baseline.runtimeHashes[runtimeFileKey(f)]!==f.sha256)};
    }
    for(const object of delta.objects)if(object.sha256) {
      const sourcePrefix=bookPrefix(transfer.bookId);
      const localKey=object.key.startsWith(sourcePrefix)?bookPrefix(bookId)+object.key.slice(sourcePrefix.length):object.key;
      const bytes=await readSourceObjectBytes(localKey);if(!bytes)throw new Error("WORKSPACE_OBJECT_MISSING");
      object.base64=Buffer.from(bytes).toString("base64");
    }
    const db=await requirePool().connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT workflow_id FROM workflow_streams WHERE book_id=$1 FOR UPDATE",[bookId]);
      const state=(await db.query("SELECT cloud_sync_pending,execution_transfer->>'revision' AS revision FROM book WHERE slug=$1 FOR UPDATE",[bookId])).rows[0];
      // A task may start while the snapshot or object bytes are being read.
      if(state.cloud_sync_pending || state.revision!==transfer.revision || await active(bookId,db)) {await db.query("ROLLBACK");return;}
      await db.query("UPDATE workflow_streams SET execution_fence='syncing' WHERE book_id=$1",[bookId]);
      await db.query("UPDATE book SET cloud_sync_pending=$2 WHERE slug=$1",[bookId,JSON.stringify({requestId:delta.requestId,delta,after})]);
      await db.query("COMMIT");
    } catch(error) {await db.query("ROLLBACK");throw error;} finally {db.release();}
    await flushPending(bookId,ownerId,token);

  };
  const tick=async()=>{
    if(ticking)return;ticking=true;
    try {
      const rows=await queryStrict<{slug:string;owner_user_id:string;execution_transfer:BookExecutionTransfer}>("SELECT slug,owner_user_id,execution_transfer FROM book WHERE execution_transfer->>'direction'='incoming' AND execution_transfer->>'status'='ready'",[]);
      for(const row of rows)try {
        if(row.execution_transfer.expiresAt && row.execution_transfer.expiresAt<Date.now()+120_000 && await active(row.slug))await prepareWrite(row.slug,{userId:row.owner_user_id});
        await sync(row.slug);
      } catch(error) {
        await queryStrict("UPDATE book SET execution_transfer=execution_transfer || jsonb_build_object('error',$2::text) WHERE slug=$1",[row.slug,error instanceof Error?error.message:String(error)]);
        if((row.execution_transfer.expiresAt ?? 0)<=Date.now()) {
          const book=await readBook(row.slug),loop=book?.config.creationLoop as {loopId?:string}|undefined;
          if(loop?.loopId)await options.pause(loop.loopId);
          await queryStrict("UPDATE workflow_streams SET execution_fence='cached' WHERE book_id=$1",[row.slug]);
        }
      }
    } finally {ticking=false;}
  };
  const recoverCloud=async()=>{
    const expired=await queryStrict<{slug:string}>("SELECT slug FROM book WHERE cloud_sync_pending IS NULL AND execution_transfer->>'direction'='outgoing' AND execution_transfer->>'status'='preparing' AND (execution_transfer->>'expiresAt')::bigint <= $1",[Date.now()]);
    for(const row of expired) {
      const db=await requirePool().connect();
      try {
        await db.query("BEGIN");
        await db.query("SELECT workflow_id FROM workflow_streams WHERE book_id=$1 FOR UPDATE",[row.slug]);
        const cleared=await db.query("UPDATE book SET execution_transfer=NULL WHERE slug=$1 AND cloud_sync_pending IS NULL AND execution_transfer->>'status'='preparing' AND (execution_transfer->>'expiresAt')::bigint <= $2 RETURNING id",[row.slug,Date.now()]);
        if(cleared.rowCount)await db.query("UPDATE workflow_streams SET execution_fence=NULL WHERE book_id=$1 AND execution_fence='preparing'",[row.slug]);
        await db.query("COMMIT");
      } catch(error) {await db.query("ROLLBACK");throw error;} finally {db.release();}
    }
    const rows=await queryStrict<{slug:string;owner_user_id:string;cloud_sync_pending:PendingCloud}>("SELECT slug,owner_user_id,cloud_sync_pending FROM book WHERE cloud_sync_pending IS NOT NULL AND execution_transfer->>'direction'='outgoing'",[]);
    for(const row of rows)if(row.cloud_sync_pending.merged)await finishCloud(row.slug,row.owner_user_id,row.cloud_sync_pending).catch(error=>console.warn("[workspace-sync] 等待重试：",error instanceof Error?error.message:String(error)));
  };
  const timer=!process.env.VITEST && runsBackgroundWork()?setInterval(()=>void (options.cloudOrigin()?tick():recoverCloud()).catch(()=>undefined),30_000):undefined;
  timer?.unref();
  const cache:SourceObjectCache={
    async list(prefix) {
      const rows=await queryStrict<{slug:string;execution_transfer:BookExecutionTransfer;objects:Continuation["objects"]|null}>("SELECT slug,execution_transfer - 'baseline' - 'executionBaseline' AS execution_transfer,execution_transfer->'baseline'->'objects' AS objects FROM book WHERE execution_transfer->>'direction'='incoming' AND execution_transfer->>'status'='ready'",[]);
      return rows.flatMap(({slug,execution_transfer:t,objects})=>objects?.map(o=>({key:o.key.startsWith(bookPrefix(t.bookId))?bookPrefix(slug)+o.key.slice(bookPrefix(t.bookId).length):o.key,sha256:o.sha256})).filter(o=>o.key.startsWith(prefix) && !t.deletedObjects?.includes(o.key)) ?? []);
    },
    async sha256(key) {const found=await cachedObject(key);return found?.object.sha256 ?? null;},
    async read(key) {
      const found=await cachedObject(key);if(!found)return null;
      const {owner:ownerId,transfer,object}=found;
      const token=tokens.get(ownerId) ?? (await readPreference<{uploadToken?:string}>(ownerId,"client_sync"))?.uploadToken;if(!token)throw new ApiError(401,"LOGIN_REQUIRED","请重新打开作品以获取云端文件。");
      const response=await request(transfer.origin,ownerId,token,transfer.bookId,`object?${new URLSearchParams({key:object.key,sha256:object.sha256})}`);
      const bytes=new Uint8Array(await response.arrayBuffer());
      if(hashBytes(bytes)!==object.sha256)throw new Error("WORKSPACE_OBJECT_INVALID");
      await putSourceObject(key,bytes,"application/octet-stream");return bytes;
    },
  };
  const cachedObject=async(key:string)=>{
    const userId=currentIdentity().userId;
    const rows=await queryStrict<{slug:string;owner_user_id:string;execution_transfer:BookExecutionTransfer;objects:Continuation["objects"]|null}>("SELECT slug,owner_user_id,execution_transfer - 'baseline' - 'executionBaseline' AS execution_transfer,execution_transfer->'baseline'->'objects' AS objects FROM book WHERE execution_transfer->>'direction'='incoming' AND execution_transfer->>'status'='ready' AND ($1::text IS NULL OR owner_user_id=$1)",[userId]);
    for(const row of rows) {
      const transfer=row.execution_transfer;
      if(transfer.deletedObjects?.includes(key))continue;
      const sourceKey=key.startsWith(bookPrefix(row.slug))?bookPrefix(transfer.bookId)+key.slice(bookPrefix(row.slug).length):key;
      const object=row.objects?.find(o=>o.key===sourceKey);
      if(object)return {owner:row.owner_user_id,transfer,object};
    }
    return null;
  };
  if(options.cloudOrigin()) {
    setSourceObjectCache(cache);
    setClientWorkspaceLinker(async(localBookId,cloudBookId,userId,token)=>{
      const existing=await readBookExecutionTransfer(localBookId);if(existing)return;
      const id=randomUUID(),origin=options.cloudOrigin()!;
      const data=await (await request(origin,userId,token,cloudBookId,`snapshot?device=${id}`)).json() as {bundle:unknown;revision:string};
      const base=ContinuationSchema.parse(data.bundle);
      tokens.set(userId,token);
      await setTransfer(localBookId,{id,direction:"incoming",status:"ready",origin,bookId:cloudBookId,revision:data.revision,baseline:base,dataReady:true,executionReady:true},null);
      await prepareWrite(localBookId,{userId,accessToken:token});
    });
  }
  return Object.assign(app,{prepareWrite,sync,stop:()=>{clearInterval(timer);if(options.cloudOrigin()){setSourceObjectCache(undefined);setClientWorkspaceLinker(undefined);}}});
}
