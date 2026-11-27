import { randomUUID } from "node:crypto";
import { queryStrict } from "./pool.js";
import { withProductionExecutionTaskLock, type ProductionExecutionTaskRecord, type ProductionExecutionContext } from "./production-execution-store.js";

/** The same task table, scoped to a numeric Agent instead of a production project. */
export type AgentMediaExecutionTaskRecord<Request = unknown> = Omit<ProductionExecutionTaskRecord<Request>, "projectId"> & {
  readonly projectId: null; readonly agentId: number;
};
interface Row {
  id: string; owner_user_id: string; agent_id: string; kind: "image";
  request_hash: string; status: AgentMediaExecutionTaskRecord["status"]; request_snapshot: unknown;
  execution_context: ProductionExecutionContext; original_recovery_id: string; media_id: string | null;
  provider_request_id: string | null; output_manifest: AgentMediaExecutionTaskRecord["outputManifest"];
  error: string | null; dispatch_requested_at: Date | string | null; cancel_requested_at: Date | string | null;
  cancel_receipt: AgentMediaExecutionTaskRecord["cancelReceipt"]; created_at: Date | string; updated_at: Date | string;
}
const columns = `id::text,owner_user_id,agent_id::text,kind,request_hash,status,request_snapshot,execution_context,
  original_recovery_id,media_id::text,provider_request_id,output_manifest,error,dispatch_requested_at,cancel_requested_at,cancel_receipt,created_at,updated_at`;
const date = (value: Date | string | null) => value instanceof Date ? value.toISOString() : value;
function record<Request>(row: Row): AgentMediaExecutionTaskRecord<Request> {
  return { id: row.id, ownerId: row.owner_user_id, projectId: null, agentId: Number(row.agent_id),
    episodeId: null, nodeId: null, shotId: null, dialogueId: null, documentRevision: null,
    kind: row.kind, requestHash: row.request_hash, status: row.status, request: row.request_snapshot as Request,
    executionContext: row.execution_context, originalRecoveryId: row.original_recovery_id,
    mediaId: row.media_id === null ? null : Number(row.media_id), providerRequestId: row.provider_request_id,
    outputManifest: row.output_manifest, error: row.error, dispatchRequestedAt: date(row.dispatch_requested_at),
    cancelRequestedAt: date(row.cancel_requested_at), cancelReceipt: row.cancel_receipt,
    createdAt: date(row.created_at)!, updatedAt: date(row.updated_at)! };
}
export async function createAgentMediaExecutionTask<Request>(input: {
  ownerId: string; agentId: number; clientRequestId: string; request: Request; requestHash: string; executionContext: ProductionExecutionContext;
}): Promise<{ task: AgentMediaExecutionTaskRecord<Request>; created: boolean }> {
  const rows = await queryStrict<Row>(`INSERT INTO production_execution_task
    (owner_user_id,agent_id,client_request_id,kind,request_hash,status,request_snapshot,execution_context,original_recovery_id)
    VALUES($1,$2,$3,'image',$4,'queued',$5::jsonb,$6::jsonb,$7)
    ON CONFLICT(owner_user_id,agent_id,client_request_id) WHERE agent_id IS NOT NULL DO NOTHING RETURNING ${columns}`,
    [input.ownerId,input.agentId,input.clientRequestId,input.requestHash,JSON.stringify(input.request),JSON.stringify(input.executionContext),randomUUID()]);
  if (rows[0]) return { task: record<Request>(rows[0]), created: true };
  const task = await readAgentMediaExecutionTaskByRequest<Request>(input.ownerId,input.agentId,input.clientRequestId);
  if (!task) throw new Error("AGENT_MEDIA_TASK_NOT_FOUND");
  return { task, created: false };
}
export async function readAgentMediaExecutionTask<Request = unknown>(ownerId: string,agentId: number,id: string): Promise<AgentMediaExecutionTaskRecord<Request> | null> {
  const rows = await queryStrict<Row>(`SELECT ${columns} FROM production_execution_task WHERE owner_user_id=$1 AND agent_id=$2 AND id=$3`,[ownerId,agentId,id]);
  return rows[0] ? record<Request>(rows[0]) : null;
}
export async function readAgentMediaExecutionTaskByRequest<Request = unknown>(ownerId: string,agentId: number,clientRequestId: string): Promise<AgentMediaExecutionTaskRecord<Request> | null> {
  const rows = await queryStrict<Row>(`SELECT ${columns} FROM production_execution_task WHERE owner_user_id=$1 AND agent_id=$2 AND client_request_id=$3`,[ownerId,agentId,clientRequestId]);
  return rows[0] ? record<Request>(rows[0]) : null;
}
export async function listAgentMediaExecutionTasks<Request = unknown>(ownerId: string,agentId: number,options: { before?: string; limit?: number } = {}): Promise<readonly AgentMediaExecutionTaskRecord<Request>[]> {
  return (await queryStrict<Row>(`SELECT ${columns} FROM production_execution_task WHERE owner_user_id=$1 AND agent_id=$2
    AND ($3::bigint IS NULL OR id<$3) ORDER BY id DESC LIMIT $4`,[ownerId,agentId,options.before??null,options.limit??50])).map(record<Request>);
}
export async function writeAgentMediaExecutionTask<Request = unknown>(ownerId: string,agentId: number,id: string,patch: {
  status?: AgentMediaExecutionTaskRecord["status"]; mediaId?: number; outputManifest?: NonNullable<AgentMediaExecutionTaskRecord["outputManifest"]>;
  error?: string | null; executionContext?: ProductionExecutionContext; dispatchRequestedAt?: string; cancelRequestedAt?: string;
  cancelReceipt?: NonNullable<AgentMediaExecutionTaskRecord["cancelReceipt"]>;
}): Promise<AgentMediaExecutionTaskRecord<Request>> {
  const rows = await queryStrict<Row>(`UPDATE production_execution_task SET status=COALESCE($4,status),media_id=COALESCE($5,media_id),
    output_manifest=COALESCE($6::jsonb,output_manifest),error=CASE WHEN $7 THEN $8 ELSE error END,
    execution_context=COALESCE($9::jsonb,execution_context),dispatch_requested_at=COALESCE(dispatch_requested_at,$10::timestamptz),
    cancel_requested_at=COALESCE(cancel_requested_at,$11::timestamptz),cancel_receipt=COALESCE($12::jsonb,cancel_receipt),updated_at=now()
    WHERE owner_user_id=$1 AND agent_id=$2 AND id=$3 RETURNING ${columns}`,
    [ownerId,agentId,id,patch.status??null,patch.mediaId??null,patch.outputManifest?JSON.stringify(patch.outputManifest):null,
      "error" in patch,patch.error??null,patch.executionContext?JSON.stringify(patch.executionContext):null,
      patch.dispatchRequestedAt??null,patch.cancelRequestedAt??null,patch.cancelReceipt?JSON.stringify(patch.cancelReceipt):null]);
  if (!rows[0]) throw new Error("AGENT_MEDIA_TASK_NOT_FOUND");
  return record<Request>(rows[0]);
}
export async function beginAgentMediaSubmission<Request = unknown>(ownerId: string,agentId: number,id: string): Promise<AgentMediaExecutionTaskRecord<Request> | null> {
  const rows = await queryStrict<Row>(`UPDATE production_execution_task SET status='submitting',error=NULL,updated_at=now()
    WHERE owner_user_id=$1 AND agent_id=$2 AND id=$3 AND status='queued' AND dispatch_requested_at IS NOT NULL AND cancel_requested_at IS NULL RETURNING ${columns}`,[ownerId,agentId,id]);
  return rows[0] ? record<Request>(rows[0]) : readAgentMediaExecutionTask<Request>(ownerId,agentId,id);
}
export function withAgentMediaExecutionTaskLock<T>(ownerId: string,agentId: number,id: string,work: () => Promise<T>): Promise<T | null> {
  return withProductionExecutionTaskLock(ownerId,`agent:${agentId}`,id,work);
}
export async function listRecoverableAgentMediaExecutions(afterId = "0",limit = 50): Promise<readonly AgentMediaExecutionTaskRecord[]> {
  return (await queryStrict<Row>(`SELECT ${columns} FROM production_execution_task WHERE agent_id IS NOT NULL
    AND status IN ('queued','submitting','pending','uncertain','recoverable') AND (status<>'queued' OR dispatch_requested_at IS NOT NULL)
    AND id>$1 ORDER BY id LIMIT $2`,[afterId,limit])).map(record);
}
