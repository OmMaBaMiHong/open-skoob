import { randomUUID } from "node:crypto";
import { queryStrict, requirePool } from "./pool.js";
import type { CredentialReference } from "../llm/credential-port.js";
import type { ProductionMediaRef } from "../production/execution-contracts.js";
import type { ProductionExecutionCancelReceipt, ProductionExecutionKind, ProductionExecutionStatus, ProductionExecutionDependencyContext } from "../production/image-contracts.js";
import type { ProductionExecutionInput } from "../production/execution-contracts.js";

export interface ProductionExecutionConnection {
  readonly service: string; readonly model: string; readonly baseUrl: string; readonly endpoint?: string;
  readonly protocol: string; readonly credentialReference?: CredentialReference;
}
export interface ProductionExecutionContext {
  readonly location: "cloud" | "local"; readonly machineId?: string;
  readonly connection: ProductionExecutionConnection;
  readonly source?: unknown;
  readonly dependencyContext?: ProductionExecutionDependencyContext;
  /** Materialized run copy; the original request and upstream identities remain intact. */
  readonly resolvedRequest?: unknown;
  readonly resolvedInputs?: Readonly<Record<string, ProductionExecutionInput | readonly ProductionExecutionInput[]>>;
  /** The actual original selected at preparation, never a mutable thumbnail URL. */
  readonly references?: readonly { readonly ref: ProductionMediaRef; readonly objectKey?: string; readonly url?: string; readonly contentType: string }[];
}
export interface ProductionExecutionOutputManifest {
  readonly refs?: readonly ProductionMediaRef[]; readonly width?: number; readonly height?: number;
  readonly durationSeconds?: number;
}
export interface ProductionExecutionTaskRecord<Request = unknown> {
  readonly id: string; readonly ownerId: string; readonly projectId: string;
  readonly episodeId: string | null; readonly nodeId: string | null; readonly shotId: string | null;
  readonly dialogueId: string | null; readonly documentRevision: number | null;
  readonly kind: ProductionExecutionKind; readonly requestHash: string;
  readonly status: ProductionExecutionStatus; readonly request: Request;
  readonly executionContext: ProductionExecutionContext; readonly providerRequestId: string | null;
  readonly originalRecoveryId: string; readonly mediaId: number | null;
  readonly outputManifest: ProductionExecutionOutputManifest | null; readonly error: string | null;
  readonly dispatchRequestedAt: string | null; readonly cancelRequestedAt: string | null;
  readonly cancelReceipt: ProductionExecutionCancelReceipt | null;
  readonly createdAt: string; readonly updatedAt: string;
}
interface TaskRow {
  id: string; owner_user_id: string; project_id: string; episode_id: string | null; node_id: string | null;
  shot_id: string | null; dialogue_id: string | null; document_revision: number | null; kind: ProductionExecutionKind;
  request_hash: string; status: ProductionExecutionStatus; request_snapshot: unknown; execution_context: ProductionExecutionContext;
  provider_request_id: string | null; original_recovery_id: string; media_id: string | null;
  output_manifest: ProductionExecutionOutputManifest | null; error: string | null;
  dispatch_requested_at: Date | string | null; cancel_requested_at: Date | string | null;
  cancel_receipt: ProductionExecutionCancelReceipt | null; created_at: Date | string; updated_at: Date | string;
}
const COLUMNS = `id::text,owner_user_id,project_id::text,episode_id,node_id,shot_id,dialogue_id,document_revision,kind,
  request_hash,status,request_snapshot,execution_context,provider_request_id,original_recovery_id,media_id::text,
  output_manifest,error,dispatch_requested_at,cancel_requested_at,cancel_receipt,created_at,updated_at`;
const date = (value: Date | string | null) => value instanceof Date ? value.toISOString() : value;
const record = <Request>(row: TaskRow): ProductionExecutionTaskRecord<Request> => ({
  id:row.id,ownerId:row.owner_user_id,projectId:row.project_id,episodeId:row.episode_id,nodeId:row.node_id,
  shotId:row.shot_id,dialogueId:row.dialogue_id,documentRevision:row.document_revision,kind:row.kind,
  requestHash:row.request_hash,status:row.status,request:row.request_snapshot as Request,executionContext:row.execution_context,
  providerRequestId:row.provider_request_id,originalRecoveryId:row.original_recovery_id,
  mediaId:row.media_id === null ? null : Number(row.media_id),outputManifest:row.output_manifest,error:row.error,
  dispatchRequestedAt:date(row.dispatch_requested_at),cancelRequestedAt:date(row.cancel_requested_at),cancelReceipt:row.cancel_receipt,
  createdAt:date(row.created_at)!,updatedAt:date(row.updated_at)!,
});

export async function createProductionExecutionTask<Request>(input: {
  ownerId:string;projectId:string;clientRequestId:string;kind:ProductionExecutionKind;request:Request;requestHash:string;
  executionContext:ProductionExecutionContext;episodeId?:string;nodeId?:string;shotId?:string;dialogueId?:string;documentRevision?:number;
}): Promise<{task:ProductionExecutionTaskRecord<Request>;created:boolean}> {
  const rows = await queryStrict<TaskRow>(`INSERT INTO production_execution_task
    (owner_user_id,project_id,client_request_id,kind,request_hash,status,request_snapshot,execution_context,original_recovery_id,episode_id,node_id,shot_id,dialogue_id,document_revision)
    VALUES($1,$2,$3,$4,$5,'queued',$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12,$13)
    ON CONFLICT(owner_user_id,project_id,client_request_id) DO NOTHING RETURNING ${COLUMNS}`,
  [input.ownerId,input.projectId,input.clientRequestId,input.kind,input.requestHash,JSON.stringify(input.request),JSON.stringify(input.executionContext),randomUUID(),
    input.episodeId??null,input.nodeId??null,input.shotId??null,input.dialogueId??null,input.documentRevision??null]);
  if(rows[0])return {task:record<Request>(rows[0]),created:true};
  const task=await readProductionExecutionTaskByRequest<Request>(input.ownerId,input.projectId,input.clientRequestId);
  if(!task)throw new Error("PRODUCTION_EXECUTION_TASK_NOT_FOUND");
  return {task,created:false};
}
export async function readProductionExecutionTask<Request=unknown>(ownerId:string,projectId:string,id:string):Promise<ProductionExecutionTaskRecord<Request>|null>{
  const rows=await queryStrict<TaskRow>(`SELECT ${COLUMNS} FROM production_execution_task WHERE owner_user_id=$1 AND project_id=$2 AND id=$3`,[ownerId,projectId,id]);
  return rows[0]?record<Request>(rows[0]):null;
}
export async function readProductionExecutionTaskByRequest<Request=unknown>(ownerId:string,projectId:string,clientRequestId:string):Promise<ProductionExecutionTaskRecord<Request>|null>{
  const rows=await queryStrict<TaskRow>(`SELECT ${COLUMNS} FROM production_execution_task WHERE owner_user_id=$1 AND project_id=$2 AND client_request_id=$3`,[ownerId,projectId,clientRequestId]);
  return rows[0]?record<Request>(rows[0]):null;
}
export async function listProductionExecutionTasks<Request=unknown>(ownerId:string,projectId:string,options:{kind?:ProductionExecutionKind;before?:string;limit?:number;nodeId?:string}={}):Promise<readonly ProductionExecutionTaskRecord<Request>[]>{
  return (await queryStrict<TaskRow>(`SELECT ${COLUMNS} FROM production_execution_task
    WHERE owner_user_id=$1 AND project_id=$2 AND ($3::text IS NULL OR kind=$3) AND ($4::bigint IS NULL OR id<$4) AND ($5::text IS NULL OR node_id=$5)
    ORDER BY production_execution_task.id DESC LIMIT $6`,[ownerId,projectId,options.kind??null,options.before??null,options.nodeId??null,options.limit??50])).map(record<Request>);
}
export async function writeProductionExecutionTask<Request=unknown>(ownerId:string,projectId:string,id:string,patch:{
  status?:ProductionExecutionStatus;providerRequestId?:string;mediaId?:number;outputManifest?:ProductionExecutionOutputManifest;
  error?:string|null;executionContext?:ProductionExecutionContext;dispatchRequestedAt?:string;cancelRequestedAt?:string;cancelReceipt?:ProductionExecutionCancelReceipt;
}):Promise<ProductionExecutionTaskRecord<Request>>{
  const rows=await queryStrict<TaskRow>(`UPDATE production_execution_task SET status=COALESCE($4,status),
    provider_request_id=COALESCE($5,provider_request_id),media_id=COALESCE($6,media_id),output_manifest=COALESCE($7::jsonb,output_manifest),
    error=CASE WHEN $8 THEN $9 ELSE error END,execution_context=COALESCE($10::jsonb,execution_context),
    dispatch_requested_at=COALESCE(dispatch_requested_at,$11::timestamptz),cancel_requested_at=COALESCE(cancel_requested_at,$12::timestamptz),
    cancel_receipt=COALESCE($13::jsonb,cancel_receipt),updated_at=now()
    WHERE owner_user_id=$1 AND project_id=$2 AND id=$3 RETURNING ${COLUMNS}`,
  [ownerId,projectId,id,patch.status??null,patch.providerRequestId??null,patch.mediaId??null,patch.outputManifest?JSON.stringify(patch.outputManifest):null,
    "error" in patch,patch.error??null,patch.executionContext?JSON.stringify(patch.executionContext):null,patch.dispatchRequestedAt??null,
    patch.cancelRequestedAt??null,patch.cancelReceipt?JSON.stringify(patch.cancelReceipt):null]);
  if(!rows[0])throw new Error("PRODUCTION_EXECUTION_TASK_NOT_FOUND");return record<Request>(rows[0]);
}
/** A stop requested during input materialization wins before the provider POST. */
export async function beginProductionExecutionSubmission<Request=unknown>(ownerId:string,projectId:string,id:string):Promise<ProductionExecutionTaskRecord<Request>|null>{
  const rows=await queryStrict<TaskRow>(`UPDATE production_execution_task SET status='submitting',error=NULL,updated_at=now()
    WHERE owner_user_id=$1 AND project_id=$2 AND id=$3 AND status='queued' AND dispatch_requested_at IS NOT NULL AND cancel_requested_at IS NULL RETURNING ${COLUMNS}`,[ownerId,projectId,id]);
  return rows[0]?record<Request>(rows[0]):readProductionExecutionTask<Request>(ownerId,projectId,id);
}
/** Session loss releases the lock; no fixed timeout turns an active task into failure. */
export async function withProductionExecutionTaskLock<T>(ownerId:string,projectId:string,id:string,work:()=>Promise<T>):Promise<T|null>{
  const client=await requirePool().connect();let locked=false;const scope=`${ownerId}:${projectId}:${id}`;
  try{const rows=await client.query<{locked:boolean}>("SELECT pg_try_advisory_lock(hashtext($1),hashtext($2)) AS locked",["production-execution",scope]);locked=rows.rows[0]?.locked===true;return locked?await work():null;}
  finally{let destroy=false;try{if(locked)await client.query("SELECT pg_advisory_unlock(hashtext($1),hashtext($2))",["production-execution",scope]);}catch(error){destroy=true;throw error;}finally{client.release(destroy);}}
}
/** Recovery reads original facts only, never creates replacement jobs. */
export async function listRecoverableProductionExecutionTasks(afterId="0",limit=50):Promise<readonly ProductionExecutionTaskRecord[]>{
  return (await queryStrict<TaskRow>(`SELECT ${COLUMNS} FROM production_execution_task
    WHERE project_id IS NOT NULL AND status IN ('queued','submitting','pending','uncertain','recoverable') AND (status<>'queued' OR dispatch_requested_at IS NOT NULL) AND id>$1 ORDER BY production_execution_task.id LIMIT $2`,[afterId,limit])).map(record);
}
