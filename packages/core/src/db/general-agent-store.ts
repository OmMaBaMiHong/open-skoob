import type { DeconstructionExecutionOrigin } from "../tianwang/masters.js";
import { createHash, randomUUID } from "node:crypto";
import { canonicalJson as canonical } from "../utils/canonical-json.js";
import { normalizeCreationStrategy } from "../creation-loop/creation-strategies.js";
import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import {
  ArtifactRefSchema, GeneralQuestionActionSchema, IdSchema, ModelRefSchema, ResourceRefSchema, TERMINAL_RUN_STATUSES, destinationFromTool, AgentInteractionBindingSchema,
  type AgentInteractionBinding,
  type AgentMessageInput, type ArtifactRef, type GeneralQuestionAction, type PublicEventData, type ResourceRef, type RunStatus, type ToolStatus,
} from "../agent/general/contracts.js";
import { normalizeGeneralInput } from "../agent/general/input.js";
import { generalToolOutcome, generalWaitingStatus } from "../agent/interaction/execution-outcome.js";
import { AUTOMATIC_RETRY_LIMIT, automaticRetryDelaySeconds } from "../workflow/retry-policy.js";
import { appendGeneralEvent, eventFromRow, GeneralAgentError } from "./general-agent-events.js";
export { GeneralAgentError } from "./general-agent-events.js";

/** Automatic retries for a transient failure (network/timeout/502-504/plain 429) at 10s, 20s, 40s; then the run fails. */
export const GENERAL_RUN_MAX_RETRIES = AUTOMATIC_RETRY_LIMIT;

export interface GeneralRun {
  id: string; ownerId: string; sessionId: string; inputId: string; status: RunStatus;
  revision: number; epoch: number; worker: string | null; cancelRequested: boolean;
  checkpoint: Record<string, unknown>; summary: string;
}
export interface GeneralRunLease extends GeneralRun { worker: string }
export interface StoredGeneralArtifact extends ArtifactRef {
  storageRef: Record<string, unknown>; sourceRefs: ResourceRef[]; metadata: Record<string, unknown>;
}
export interface GeneralToolCall {
  id: string; runId: string; stepKey: string; tool: string; status: ToolStatus;
  receipt: unknown; externalId: string | null; sideEffect: boolean;
}
export interface GeneralExternalTask {
  stepKey: string; callId: string; kind: string; externalId: string; resourceId: string;
  metadata: Record<string, unknown>; state: "pending" | "running" | "succeeded" | "failed" | "cancelled";
}
export interface GeneralExternalObservation {
  state: Exclude<GeneralExternalTask["state"], "pending">; summary: string;
  receipt?: { content: unknown[]; details: unknown };
  artifacts?: StoredGeneralArtifact[];
}

/*
 * 迁移 096 之后，库里的 id 是 bigint 代理主键，业务身份是 slug。
 * 但这一层（以及它上面的所有代码）说的 `row.id` 一直指业务 id。
 *
 * `SELECT *` 会把数字 id 带出来，于是 row.id 变成 7 这种数字。本文件里
 * `.id` 的消费点有 59 处，逐个改成 `.slug` 既啰嗦又容易改错（其中不少 `.id`
 * 根本不是数据库行）。所以补一列同名别名：重名列在 node-pg 里**后者覆盖前者**
 * （由 __tests__/general-agent-id-alias.test.ts 钉住这个行为），
 * row.id 于是仍是业务 id，上层一行都不用动。
 */
const ALL = "*, slug AS id";

function externalTasks(checkpoint: Record<string, unknown>): GeneralExternalTask[] {
  return Array.isArray(checkpoint.externalTasks) ? (checkpoint.externalTasks as GeneralExternalTask[]).map(task => ({ ...task })) : [];
}
function unfinishedExternal(checkpoint: Record<string, unknown>) {
  return externalTasks(checkpoint).some(task => task.state === "pending" || task.state === "running");
}

function runFromRow(row: Record<string, unknown>): GeneralRun {
  return { id: String(row.id), ownerId: String(row.owner_id), sessionId: String(row.session_id), inputId: String(row.input_id),
    status: row.status as RunStatus, revision: Number(row.revision), epoch: Number(row.lease_epoch),
    worker: row.lease_owner as string | null, cancelRequested: Boolean(row.cancel_requested),
    checkpoint: row.checkpoint as Record<string, unknown>, summary: String(row.summary) };
}
function toolFromRow(row: Record<string, unknown>): GeneralToolCall {
  return { id: String(row.id), runId: String(row.run_id), stepKey: String(row.logical_step_key), tool: String(row.tool),
    status: row.status as ToolStatus, receipt: row.receipt, externalId: row.external_id as string | null, sideEffect: Boolean(row.side_effect) };
}
function artifactFromRow(row: Record<string, unknown>): StoredGeneralArtifact {
  return { ...ArtifactRefSchema.parse({ id: row.id, revision: row.revision, kind: row.kind, title: row.title }),
    storageRef: row.storage_ref as Record<string, unknown>, sourceRefs: row.source_refs as ResourceRef[], metadata: row.metadata as Record<string, unknown> };
}
function hash(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }

export class GeneralAgentStore {
  constructor(readonly pool: Pool) {}

  /** Pi retains the provider's opaque call ID (including Gemini signatures) for
   * the next model turn. Business tools use a bounded, stable idempotency key. */
  static toolStepKey(callId: string): string {
    return callId.length > IdSchema.maxLength!
      ? `call-sha256:${createHash("sha256").update(callId).digest("hex")}`
      : callId;
  }

  private async transaction<T>(run: (db: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
      const result = await run(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { db.release(); }
  }

  private async session(db: PoolClient, ownerId: string, sessionId: string, lock = false) {
    IdSchema.parse(ownerId); IdSchema.parse(sessionId);
    const result = await db.query(
      `SELECT ${ALL} FROM agent_session WHERE slug=$1 AND owner_user_id=$2 AND general_contract_version=1${lock ? " FOR UPDATE" : ""}`,
      [sessionId, ownerId],
    );
    if (!result.rows[0]) throw new GeneralAgentError("NOT_FOUND", "会话不存在", 404);
    return result.rows[0] as Record<string, unknown>;
  }

  async createSession(ownerId: string, clientRequestId: string): Promise<{ sessionId: string }> {
    IdSchema.parse(ownerId); IdSchema.parse(clientRequestId);
    const result = await this.pool.query<{ id: string }>(
      `INSERT INTO agent_session(slug,owner_user_id,session_kind,client_request_id,general_contract_version)
       VALUES($1,$2,'general',$3,1)
       ON CONFLICT(owner_user_id,client_request_id) WHERE client_request_id IS NOT NULL
       DO UPDATE SET client_request_id=EXCLUDED.client_request_id RETURNING slug AS id`,
      [randomUUID(), ownerId, clientRequestId],
    );
    return { sessionId: result.rows[0]!.id };
  }

  /** Callers authorize the business resource first. This method only owns account-scoped conversation binding. */
  async openInteraction(ownerId: string, value: AgentInteractionBinding, preferredSessionId?: string): Promise<{ sessionId: string }> {
    IdSchema.parse(ownerId);
    const binding = AgentInteractionBindingSchema.parse(value);
    return this.transaction(async db => {
      // Serialize only first-open/bind, never model execution or workflow work.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([ownerId, binding.kind, binding.id])]);
      const found = await db.query<{ session_id: string }>(
        "SELECT session_id FROM agent_interaction_binding WHERE owner_id=$1 AND resource_kind=$2 AND resource_id=$3", [ownerId, binding.kind, binding.id]);
      if (found.rows[0]) return { sessionId: found.rows[0].session_id };
      if (preferredSessionId) await this.session(db, ownerId, preferredSessionId);
      let sessionId = preferredSessionId;
      if (!sessionId) {
        // Keep existing fallback sessions and all their history, including pre-binding projects.
        const key = `${binding.kind === "source" ? "deconstruction" : binding.kind}:${binding.id}`;
        const session = await db.query<{ id: string }>(`INSERT INTO agent_session(slug,owner_user_id,session_kind,client_request_id,general_contract_version)
          VALUES($1,$2,'general',$3,1) ON CONFLICT(owner_user_id,client_request_id) WHERE client_request_id IS NOT NULL
          DO UPDATE SET client_request_id=EXCLUDED.client_request_id RETURNING slug AS id`, [randomUUID(), ownerId, key]);
        sessionId = session.rows[0]!.id;
      }
      await db.query("INSERT INTO agent_interaction_binding(owner_id,resource_kind,resource_id,session_id) VALUES($1,$2,$3,$4)",
        [ownerId, binding.kind, binding.id, sessionId]);
      return { sessionId };
    });
  }

  async interactionSession(ownerId: string, value: AgentInteractionBinding): Promise<string | null> {
    const binding = AgentInteractionBindingSchema.parse(value);
    const result = await this.pool.query<{ session_id: string }>(
      "SELECT session_id FROM agent_interaction_binding WHERE owner_id=$1 AND resource_kind=$2 AND resource_id=$3", [ownerId, binding.kind, binding.id]);
    return result.rows[0]?.session_id ?? null;
  }

  /** Canonical business bindings, scoped by the authenticated account and durable session. */
  async interactionBindings(ownerId: string, sessionId: string): Promise<AgentInteractionBinding[]> {
    const result = await this.pool.query<{ resource_kind: string; resource_id: string }>(
      "SELECT resource_kind,resource_id FROM agent_interaction_binding WHERE owner_id=$1 AND session_id=$2 ORDER BY id", [ownerId, sessionId]);
    return result.rows.map(row => AgentInteractionBindingSchema.parse({ kind: row.resource_kind, id: row.resource_id }));
  }

  /** The original session queue must be idle before calling. Import history, never runnable work. */
  async promoteSession(ownerId: string, sessionId: string, history: { messages: unknown[]; events: PublicEventData[];
    tools?: Array<{ callId: string; name: string; status?: "succeeded" | "failed" | "cancelled" | "unknown"; receipt: unknown; summary?: string }>;
    source?: { key: string; after: number };
  }): Promise<boolean> {
    IdSchema.parse(ownerId); IdSchema.parse(sessionId);
    return this.transaction(async db => {
      const session=await db.query("SELECT general_contract_version FROM agent_session WHERE slug=$1 AND owner_user_id=$2 FOR UPDATE",[sessionId,ownerId]);
      if (!session.rows[0]) throw new GeneralAgentError("NOT_FOUND","会话不存在",404);
      if (session.rows[0].general_contract_version===1) return false;
      await db.query("UPDATE agent_session SET general_contract_version=1 WHERE slug=$1 AND owner_user_id=$2",[sessionId,ownerId]);
      if (history.messages.length || history.events.length || history.tools?.length) {
        const runId=randomUUID();
        // A completed history carrier has no agent_input: the worker cannot replay it or charge for it.
        await db.query(`INSERT INTO agent_run(slug,owner_id,session_id,input_id,status,checkpoint,summary)
          VALUES($1,$2,$3,$4,'succeeded',$5,'已接回原聊天记录')`,[runId,ownerId,sessionId,`history:${runId}`,{messages:history.messages,legacyImported:true,...(history.source ? { historySource: history.source } : {})}]);
        for (const tool of history.tools ?? []) {
          // Provider call IDs can repeat in another session. Archive under a fresh ledger identity.
          await db.query(`INSERT INTO agent_tool_call(slug,run_id,logical_step_key,tool,input_hash,input,side_effect,retry_safe,status,receipt)
            VALUES($1,$2,$3,$4,$5,'{}',true,false,$6,$7)`,
          [randomUUID(),runId,tool.callId,tool.name,hash({legacyImported:true,callId:tool.callId}),tool.status ?? "succeeded",JSON.stringify(tool.receipt)]);
        }
        for (const event of history.events) await appendGeneralEvent(db,ownerId,sessionId,runId,event);
      }
      return true;
    });
  }

  /** A domain transcript is evidence, never an inbox item or a runnable tool call. */
  async conversationHistoryCursor(ownerId: string, sessionId: string, sourceKey: string): Promise<number> {
    await this.sessionReadGuard(ownerId, sessionId);
    const result = await this.pool.query(`SELECT max((checkpoint->'historySource'->>'after')::bigint) AS after FROM agent_run
      WHERE owner_id=$1 AND session_id=$2 AND checkpoint->'historySource'->>'key'=$3`, [ownerId, sessionId, sourceKey]);
    return Number(result.rows[0]?.after ?? 0);
  }

  /** Append confirmed domain evidence atomically with public messages and full paid receipts.
   * The numeric run ID is an append cursor; ordinary model checkpoints never overwrite these entries.
   */
  async appendConversationHistory(ownerId: string, sessionId: string, input: { sourceKey: string; after: number;
    entries: Array<{ seq: number; messages: unknown[]; events: PublicEventData[];
      tools: Array<{ callId: string; name: string; status: "succeeded" | "failed" | "cancelled" | "unknown"; receipt: unknown }> }>;
  }): Promise<void> {
    await this.transaction(async db => {
      await this.session(db, ownerId, sessionId, true);
      const cursor = await db.query(`SELECT max((checkpoint->'historySource'->>'after')::bigint) AS after FROM agent_run
        WHERE owner_id=$1 AND session_id=$2 AND checkpoint->'historySource'->>'key'=$3`, [ownerId, sessionId, input.sourceKey]);
      const after = Number(cursor.rows[0]?.after ?? 0);
      if (input.after <= after) return;
      const entries = input.entries.filter(entry => entry.seq > after && entry.seq <= input.after);
      const runId = randomUUID();
      const checkpoint = { historySource: { key: input.sourceKey, after: input.after }, historyAppend: { messages: entries.flatMap(entry => entry.messages) } };
      await db.query(`INSERT INTO agent_run(slug,owner_id,session_id,input_id,status,checkpoint,summary)
        VALUES($1,$2,$3,$4,'succeeded',$5,'已保存原领域执行记录')`, [runId, ownerId, sessionId, `history-append:${runId}`, checkpoint]);
      for (const entry of entries) {
        for (const tool of entry.tools) await db.query(`INSERT INTO agent_tool_call(slug,run_id,logical_step_key,tool,input_hash,input,side_effect,retry_safe,status,receipt)
          VALUES($1,$2,$3,$4,$5,'{}',true,false,$6,$7)`,
          [randomUUID(),runId,tool.callId,tool.name,hash({historySource:input.sourceKey,callId:tool.callId}),tool.status,JSON.stringify(tool.receipt)]);
        for (const event of entry.events) await appendGeneralEvent(db,ownerId,sessionId,runId,event);
      }
    });
  }

  /** Merge only unseen domain appends into a model checkpoint, including recovered active runs.
   * Callers retain this cursor with the messages they actually consumed, so an in-flight model
   * cannot mark concurrently completed production as read or erase it with an older snapshot.
   */
  async mergeConversationHistory(ownerId: string, sessionId: string, checkpoint: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.sessionReadGuard(ownerId, sessionId);
    const after = /^\d+$/.test(String(checkpoint.historyAppendAfter ?? "")) ? String(checkpoint.historyAppendAfter) : "0";
    const rows = await this.pool.query(`SELECT id,checkpoint->'historyAppend'->'messages' AS messages FROM agent_run
      WHERE owner_id=$1 AND session_id=$2 AND id>$3::bigint AND checkpoint ? 'historyAppend' ORDER BY id`, [ownerId, sessionId, after]);
    if (!rows.rowCount) return checkpoint;
    return { ...checkpoint, messages: [...(Array.isArray(checkpoint.messages) ? checkpoint.messages : []),
      ...rows.rows.flatMap(row => Array.isArray(row.messages) ? row.messages : [])], historyAppendAfter: String(rows.rows.at(-1)!.id) };
  }

  async sessionProtocol(ownerId: string, sessionId: string): Promise<"legacy"|"general"> {
    const result=await this.pool.query("SELECT general_contract_version FROM agent_session WHERE slug=$1 AND owner_user_id=$2",[sessionId,ownerId]);
    if (!result.rows[0]) throw new GeneralAgentError("NOT_FOUND","会话不存在",404);
    return result.rows[0].general_contract_version===1 ? "general" : "legacy";
  }

  /** Full tool results are read only on demand, with the original run/session/account boundary. */
  async readToolReceipt(ownerId: string, sessionId: string, runId: string, callId: string) {
    const run=await this.pool.query("SELECT slug FROM agent_run WHERE slug=$1 AND session_id=$2 AND owner_id=$3",[runId,sessionId,ownerId]);
    if (!run.rows[0]) throw new GeneralAgentError("NOT_FOUND","工具记录不存在",404);
    const result=await this.pool.query(`SELECT slug,logical_step_key,tool,status,receipt,input FROM agent_tool_call
      WHERE run_id=$1 AND (slug=$2 OR logical_step_key=$3) ORDER BY (slug=$2) DESC LIMIT 1`,[runId,callId,GeneralAgentStore.toolStepKey(callId)]);
    const row=result.rows[0];
    if (!row) throw new GeneralAgentError("NOT_FOUND","工具记录不存在",404);
    return {callId,name:String(row.tool),status:row.status as ToolStatus,receipt:row.receipt as unknown,
      ...(row.input && typeof row.input==="object" && Object.keys(row.input).length ? {args:row.input as unknown} : {})};
  }

  async conversationImportCursor(ownerId:string,sessionId:string,sourceKey:string):Promise<number>{
    await this.sessionReadGuard(ownerId,sessionId);
    const result=await this.pool.query("SELECT checkpoint->'conversationImport'->>'after' AS after FROM agent_run WHERE owner_id=$1 AND session_id=$2 AND input_id=$3",[ownerId,sessionId,`conversation-import:${sourceKey}`]);
    return Number(result.rows[0]?.after ?? 0);
  }

  /** Project new messages from the existing domain store; this never creates model inputs or work. */
  async importConversationMessages(ownerId:string,sessionId:string,input:{sourceKey:string;after:number;events:Array<Extract<PublicEventData,{type:"message"}>>}):Promise<number>{
    return this.transaction(async db=>{
      await this.session(db,ownerId,sessionId,true);
      const importKey=`conversation-import:${input.sourceKey}`;
      const previous=await db.query("SELECT slug,checkpoint FROM agent_run WHERE owner_id=$1 AND session_id=$2 AND input_id=$3",[ownerId,sessionId,importKey]);
      const old=previous.rows[0],cursor=Math.max(Number(old?.checkpoint?.conversationImport?.after ?? 0),input.after);
      if(!old && !input.events.length && cursor===0) return 0;
      const runId=old?.slug ?? randomUUID();
      const checkpoint={conversationImport:{sourceKey:input.sourceKey,after:cursor}};
      if(!old) await db.query(`INSERT INTO agent_run(slug,owner_id,session_id,input_id,status,checkpoint,summary)
        VALUES($1,$2,$3,$4,'succeeded',$5,'已接回原聊天记录')`,[runId,ownerId,sessionId,importKey,checkpoint]);
      else await db.query("UPDATE agent_run SET checkpoint=$2,updated_at=now() WHERE slug=$1",[runId,checkpoint]);
      const ids=input.events.map(event=>event.payload.messageId);
      const known=await db.query("SELECT payload->>'messageId' AS message_id FROM agent_public_event WHERE owner_id=$1 AND session_id=$2 AND type='message' AND payload->>'messageId'=ANY($3::text[])",[ownerId,sessionId,ids]);
      const seen=new Set<string>(known.rows.map(row=>row.message_id));
      for(const event of input.events){
        if(seen.has(event.payload.messageId)) continue;
        await appendGeneralEvent(db,ownerId,sessionId,runId,event);seen.add(event.payload.messageId);
      }
      return cursor;
    });
  }

  async listSessions(ownerId: string, limit = 30, cursor?: string) {
    IdSchema.parse(ownerId);
    const size = Math.min(50, Math.max(1, limit));
    const after = cursor ? z.object({ at: z.string().min(1).max(80).refine(value => Number.isFinite(Date.parse(value))), id: IdSchema }).parse(JSON.parse(cursor)) : null;
    const result = await this.pool.query(`SELECT slug AS id,title,updated_at::text AS updated_at FROM agent_session
      WHERE owner_user_id=$1 AND general_contract_version=1 AND public_event_seq>0
      AND ($2::timestamptz IS NULL OR (updated_at,slug)<($2::timestamptz,$3))
      ORDER BY updated_at DESC,slug DESC LIMIT $4`, [ownerId, after?.at ?? null, after?.id ?? "", size + 1]);
    const rows = result.rows.slice(0, size), ids = rows.map(row => row.id);
    const [inputs, runs] = await Promise.all([
      this.pool.query("SELECT DISTINCT ON(session_id) session_id,payload FROM agent_input WHERE owner_id=$1 AND session_id=ANY($2::text[]) ORDER BY session_id,created_at,slug", [ownerId, ids]),
      this.pool.query("SELECT DISTINCT ON(session_id) session_id,status,checkpoint->'externalTasks' AS tasks FROM agent_run WHERE owner_id=$1 AND session_id=ANY($2::text[]) ORDER BY session_id,created_at DESC,slug DESC", [ownerId, ids]),
    ]);
    const sessions = rows.map(row => {
      const input = inputs.rows.find(item => item.session_id === row.id)?.payload as AgentMessageInput | undefined;
      const run = runs.rows.find(item => item.session_id === row.id);
      const text = input?.parts.flatMap(part => part.type === "text" ? [part.text] : []).join(" ").trim();
      const kind = run?.tasks?.some((task: GeneralExternalTask) => task.kind === "deconstruction") ? "deconstruction"
        : run?.tasks?.some((task: GeneralExternalTask) => task.kind === "novel_creation") ? "creation" : "general";
      return { id: row.id as string, title: (row.title || text || "附件会话").slice(0, 80) as string,
        updatedAt: new Date(row.updated_at).toISOString(), kind, status: run?.status ?? "queued" };
    });
    const last = rows.at(-1);
    return { sessions, nextCursor: result.rows.length > size && last ? JSON.stringify({ at: last.updated_at, id: last.id }) : null };
  }

  private async validateResources(db: PoolClient, ownerId: string, sessionId: string, refs: ResourceRef[]): Promise<boolean> {
    let waiting = false;
    for (const ref of refs) {
      ResourceRefSchema.parse(ref);
      const table = ref.kind === "attachment" ? "agent_attachment" : "agent_artifact";
      const result = await db.query(`SELECT ${ALL} FROM ${table} WHERE slug=$1 AND revision=$2 AND owner_id=$3 AND session_id=$4`,
        [ref.id, ref.revision, ownerId, sessionId]);
      if (!result.rows[0]) throw new GeneralAgentError("NOT_FOUND", "材料不存在或不可访问", 404);
      if (ref.kind === "attachment") {
        if (result.rows[0].status === "failed") throw new GeneralAgentError("ATTACHMENT_FAILED", "附件处理失败，请重试附件");
        waiting ||= result.rows[0].status !== "ready";
      }
    }
    return waiting;
  }

  async submitMessage(ownerId: string, value: unknown, initialCheckpoint?: Record<string, unknown>): Promise<{ messageId: string; runId: string; status: RunStatus }> {
    const input = normalizeGeneralInput(value);
    return this.transaction(async db => {
      await this.session(db, ownerId, input.sessionId, true);
      const requestHash = hash(input);
      const prior = await db.query("SELECT run_id,request_hash FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3",
        [ownerId, input.sessionId, input.messageId]);
      let reusedInputId: string | undefined;
      if (prior.rows[0]) {
        // 老板裁决 2026-10-15：消息哈希不做拒绝闸。运行中的任务靠状态锁原样返回；
        // 已结束的任务（哪怕重发同一句话）一律重新触发新 run——失败就返回给用户重试。
        const priorStatus = (await db.query("SELECT status FROM agent_run WHERE slug=$1", [prior.rows[0].run_id])).rows[0]?.status as string | undefined;
        if (priorStatus && !["failed", "interrupted", "cancelled", "succeeded"].includes(priorStatus)) {
          return { messageId: input.messageId, runId: prior.rows[0].run_id as string, status: priorStatus as RunStatus };
        }
        reusedInputId = (await db.query("SELECT slug FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3",
          [ownerId, input.sessionId, input.messageId])).rows[0]?.slug as string;
      }
      const resources = input.parts.flatMap(part => part.type === "resource" ? [part.ref] : []);
      const waiting = await this.validateResources(db, ownerId, input.sessionId, resources);
      const active = await db.query("SELECT slug AS id,status,input_id FROM agent_run WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND session_id=$1 AND owner_id=$2 AND status='running' AND NOT cancel_requested",
        [input.sessionId, ownerId]);
      const activeInput = active.rows[0] ? await db.query("SELECT payload FROM agent_input WHERE slug=$1", [active.rows[0].input_id]) : undefined;
      const activeSelection = activeInput?.rows[0] && normalizeGeneralInput(activeInput.rows[0].payload);
      const selectionChanged = activeSelection && (hash(activeSelection.model) !== hash(input.model)
        || activeSelection.soulBot?.subjectId !== input.soulBot?.subjectId);
      const id = reusedInputId ?? randomUUID();
      // A not-yet-ready attachment remains in its own waiting run; never steer an unreadable placeholder.
      const activeRun = waiting || selectionChanged ? undefined : active.rows[0];
      const runId = activeRun?.id as string | undefined ?? randomUUID();
      const status: RunStatus = activeRun ? "running" : waiting ? "waiting_resources" : "queued";
      if (reusedInputId) {
        await db.query(`UPDATE agent_input SET payload=$2, request_hash=$3, run_id=$4, state='pending' WHERE slug=$1`,
          [id, input, requestHash, runId]);
      } else {
        await db.query(`INSERT INTO agent_input(slug,owner_id,session_id,message_id,run_id,request_hash,payload,state)
          VALUES($1,$2,$3,$4,$5,$6,$7,'pending')`, [id, ownerId, input.sessionId, input.messageId, runId, requestHash, input]);
      }
      if (!activeRun) await db.query(`INSERT INTO agent_run(slug,owner_id,session_id,input_id,status,checkpoint) VALUES($1,$2,$3,$4,$5,$6)`,
        [runId, ownerId, input.sessionId, id, status, initialCheckpoint ?? {}]);
      await appendGeneralEvent(db, ownerId, input.sessionId, runId, { type: "message", payload: { messageId: input.messageId, role: "user", parts: input.parts } });
      await appendGeneralEvent(db, ownerId, input.sessionId, runId, { type: "status", payload: { status,
        summary: activeRun ? "已收到补充，等待应用" : waiting ? "等待附件处理" : "已排队" } });
      return { messageId: input.messageId, runId, status };
    });
  }

  /** Host-only follow-up to a known execution. Unlike ordinary submitMessage, this never creates
   * a replacement run or redirects an input to another active run in the same session. */
  async submitRunMessage(ownerId: string, runId: string, value: unknown): Promise<{ messageId: string; runId: string; status: RunStatus; accepted: boolean }> {
    const input = normalizeGeneralInput(value);
    return this.transaction(async db => {
      // Match claim/checkpoint/cancel/finish: lock the owned run before its session.
      const found = await db.query(`SELECT ${ALL} FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3 FOR UPDATE`,
        [runId, ownerId, input.sessionId]);
      const run = found.rows[0];
      if (!run) throw new GeneralAgentError("NOT_FOUND", "原任务不存在或不属于当前会话", 404);
      await this.session(db, ownerId, input.sessionId, true);
      const status = run.status as RunStatus;
      const prior = await db.query("SELECT run_id FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3",
        [ownerId, input.sessionId, input.messageId]);
      if (prior.rows[0]) {
        if (prior.rows[0].run_id !== runId) throw new GeneralAgentError("INPUT_RUN_CONFLICT", "补充消息已关联另一个原任务，未改变原消息归属");
        return { messageId: input.messageId, runId, status, accepted: true };
      }
      // A cancelled or ended execution is a persisted fact. The caller decides whether a new
      // business attempt is appropriate; it must not be hidden inside this input operation.
      if (run.cancel_requested || status === "cancelling" || (TERMINAL_RUN_STATUSES.has(status)
        && !(status === "interrupted" && unfinishedExternal(run.checkpoint)))) {
        return { messageId: input.messageId, runId, status, accepted: false };
      }
      const refs = input.parts.flatMap(part => part.type === "resource" ? [part.ref] : []);
      if (await this.validateResources(db, ownerId, input.sessionId, refs)) {
        throw new GeneralAgentError("RESOURCE_NOT_READY", "请等待补充消息中的附件处理完成");
      }
      await db.query(`INSERT INTO agent_input(slug,owner_id,session_id,message_id,run_id,request_hash,payload,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,'pending')`, [randomUUID(), ownerId, input.sessionId, input.messageId, runId, hash(input), input]);
      await appendGeneralEvent(db, ownerId, input.sessionId, runId, { type: "message", payload: { messageId: input.messageId, role: "user", parts: input.parts } });
      await appendGeneralEvent(db, ownerId, input.sessionId, runId, { type: "status", payload: { status, summary: "已收到补充，等待原任务应用" } });
      return { messageId: input.messageId, runId, status, accepted: true };
    });
  }

  async listRunnableRuns(limit = 20): Promise<string[]> {
    // Filter occupied sessions before paging. An unavailable first page must not
    // hide runnable work belonging to another session or account.
    const active = await this.pool.query<{ session_id: string; owner_id: string }>(
      "SELECT session_id,owner_id FROM agent_run WHERE status IN ('running','cancelling') AND lease_owner IS NOT NULL");
    const result = await this.pool.query<{ id: string }>(`SELECT slug AS id FROM agent_run
      WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND status='queued' AND NOT cancel_requested AND available_at<=now() AND NOT(session_id=ANY($2::text[]))
      ORDER BY CASE WHEN owner_id=ANY($3::text[]) THEN 1 ELSE 0 END,
        row_number() OVER (PARTITION BY owner_id ORDER BY created_at,id),created_at,id LIMIT $1`,
      [Math.max(1, limit), [...new Set(active.rows.map(row => row.session_id))], [...new Set(active.rows.map(row => row.owner_id))]]);
    return result.rows.map(row => row.id);
  }

  /** Persist the next attempt on the same run; no worker slot or timer is held.
   * Returns false once the attempts are used up, so the caller fails the run:
   * 2026-10-18 线上 6 个任务撞网关 429 重试了 1300+ 次，一直占着并发名额。 */
  async deferRun(lease: GeneralRunLease, summary: string): Promise<boolean> {
    return this.transaction(async db => {
      const run = await this.lockLease(db, lease);
      if (((run.checkpoint.retry as { attempt?: number } | undefined)?.attempt ?? 0) >= GENERAL_RUN_MAX_RETRIES) return false;
      await this.session(db, lease.ownerId, lease.sessionId, true);
      const invocation = run.checkpoint.directTool as { callId?: string } | undefined;
      if (invocation?.callId) {
        const calls = await db.query(`SELECT ${ALL} FROM agent_tool_call WHERE run_id=$1 AND logical_step_key=$2`, [lease.id, invocation.callId]);
        const call = calls.rows[0];
        // A recorded failure is retryable only when the tool declares replay
        // safety (or has no effect). Unknown external outcomes stay untouched.
        if (call && call.status !== 'prepared') {
          if (call.status !== 'failed' || (call.side_effect && !call.retry_safe)) return false;
          await db.query("UPDATE agent_tool_call SET status='prepared',updated_at=now() WHERE slug=$1", [call.id]);
        }
      }
      const previous = run.checkpoint.retry as { attempt?: number } | undefined;
      const attempt = (previous?.attempt ?? 0) + 1;
      const delayMs = automaticRetryDelaySeconds(attempt - 1) * 1000;
      const retry = { attempt, error: summary, delayMs };
      await db.query(`UPDATE agent_run SET status='queued',summary=$2,checkpoint=checkpoint || $3::jsonb,
        available_at=now()+($4 * interval '1 millisecond'),lease_owner=null,lease_until=null,
        revision=revision+1,updated_at=now() WHERE slug=$1`,
        [lease.id, `暂时无法完成，稍后自动继续：${summary}`, JSON.stringify({ retry }), delayMs]);
      await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "status", payload: {
        status: "queued", summary: `暂时无法完成，稍后自动继续：${summary}`,
      } });
      return true;
    });
  }

  async refreshWaitingResources(): Promise<number> {
    const candidates = await this.pool.query("SELECT slug AS id FROM agent_run WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND status='waiting_resources' ORDER BY created_at LIMIT 100");
    let changed = 0;
    for (const candidate of candidates.rows) {
      changed += await this.transaction(async db => {
        const result = await db.query(`SELECT ${ALL} FROM agent_run WHERE slug=$1 AND status='waiting_resources' FOR UPDATE SKIP LOCKED`, [candidate.id]);
        const row = result.rows[0];
        if (!row) return 0;
        await this.session(db, row.owner_id, row.session_id, true);
        const inputs = await db.query("SELECT payload FROM agent_input WHERE run_id=$1 AND state='pending'", [row.id]);
        const refs = inputs.rows.flatMap(item => normalizeGeneralInput(item.payload).parts.flatMap(part => part.type === "resource" ? [part.ref] : []));
        try {
          if (await this.validateResources(db, row.owner_id, row.session_id, refs)) return 0;
        } catch (error) {
          if (!(error instanceof GeneralAgentError)) throw error;
          // Keep retryable parsing failures attached to the waiting input. A successful
          // retry makes this exact message runnable without asking the user to resend it.
          if (error.code === "ATTACHMENT_FAILED") {
            // 失败必须透出（2026-10-27 拆书卡死事故）：把失败原因写进任务摘要并
            // 追加事件，前端等附件的转圈换成可重试的失败态。按摘要内容去重，
            // 轮询不刷屏；重试后再次失败若原因变化会重新播报。
            const attachmentIds = [...new Set(refs.filter(ref => ref.kind === "attachment").map(ref => ref.id))];
            const failed = attachmentIds.length
              ? await db.query(`SELECT slug AS id, filename, COALESCE(metadata->'error'->>'message','原因未知') AS message
                  FROM agent_attachment WHERE slug = ANY($1::text[]) AND status='failed'`, [attachmentIds])
              : { rows: [] as { id: string; filename: string; message: string }[] };
            if (failed.rows.length) {
              const summary = `附件解析失败：${failed.rows.map(item => `《${item.filename}》${item.message}`).join("；")}`;
              if (row.summary !== summary) {
                await db.query(`UPDATE agent_run SET summary=$2,revision=revision+1,updated_at=now() WHERE slug=$1 AND status='waiting_resources'`, [row.id, summary]);
                await appendGeneralEvent(db, row.owner_id, row.session_id, row.id, { type: "status", payload: { status: "waiting_resources", summary } });
              }
            }
            return 0;
          }
          throw error;
        }
        await db.query("UPDATE agent_run SET status='queued',revision=revision+1,updated_at=now() WHERE slug=$1", [row.id]);
        await appendGeneralEvent(db, row.owner_id, row.session_id, row.id, { type: "status", payload: { status: "queued", summary: "附件已就绪，已排队" } });
        return 1;
      });
    }
    return changed;
  }

  async claimRun(runId: string, worker: string, leaseMs: number): Promise<GeneralRunLease | null> {
    IdSchema.parse(worker);
    if (!Number.isFinite(leaseMs) || leaseMs < 1000 || leaseMs > 300_000) throw new GeneralAgentError("INVALID_LEASE", "无效租约时长", 400);
    return this.transaction(async db => {
      const result = await db.query(`SELECT ${ALL} FROM agent_run WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND slug=$1 AND status='queued' AND NOT cancel_requested AND available_at<=now() FOR UPDATE SKIP LOCKED`, [runId]);
      const row = result.rows[0];
      if (!row) return null;
      await this.session(db, row.owner_id, row.session_id, true);
      const active = await db.query("SELECT slug AS id FROM agent_run WHERE session_id=$1 AND status IN ('running','cancelling') AND lease_owner IS NOT NULL", [row.session_id]);
      if (active.rowCount) return null;
      const updated = await db.query(`UPDATE agent_run SET status='running', lease_owner=$2,lease_epoch=lease_epoch+1,
        lease_until=now()+($3 * interval '1 millisecond'),revision=revision+1,updated_at=now() WHERE slug=$1 RETURNING ${ALL}`, [runId, worker, leaseMs]);
      await appendGeneralEvent(db, row.owner_id, row.session_id, runId, { type: "status", payload: { status: "running", summary: "正在处理" } });
      return runFromRow(updated.rows[0]) as GeneralRunLease;
    });
  }

  private async lockLease(db: PoolClient, lease: GeneralRunLease, allowCancelled = false): Promise<GeneralRun> {
    const result = await db.query(`SELECT ${ALL},lease_until>now() AS valid FROM agent_run
      WHERE slug=$1 AND owner_id=$2 AND session_id=$3 FOR UPDATE`, [lease.id, lease.ownerId, lease.sessionId]);
    const row = result.rows[0];
    if (!row || row.lease_owner !== lease.worker || Number(row.lease_epoch) !== lease.epoch || !row.valid || !["running", "cancelling"].includes(row.status)) {
      throw new GeneralAgentError("LEASE_LOST", "任务执行权已变更");
    }
    if (row.cancel_requested && !allowCancelled) throw new GeneralAgentError("RUN_CANCELLED", "任务已请求停止");
    return runFromRow(row);
  }

  async renewLease(lease: GeneralRunLease, leaseMs = 60_000): Promise<boolean> {
    if (!Number.isFinite(leaseMs) || leaseMs < 1000 || leaseMs > 300_000) throw new GeneralAgentError("INVALID_LEASE", "无效租约时长", 400);
    const result = await this.pool.query(`UPDATE agent_run SET lease_until=now()+($5 * interval '1 millisecond')
      WHERE slug=$1 AND owner_id=$2 AND lease_owner=$3 AND lease_epoch=$4 AND lease_until>now()
      AND status IN ('running','cancelling') AND NOT cancel_requested`, [lease.id, lease.ownerId, lease.worker, lease.epoch, leaseMs]);
    return Boolean(result.rowCount);
  }

  async consumeInputs(lease: GeneralRunLease): Promise<AgentMessageInput[]> {
    return this.transaction(async db => {
      await this.lockLease(db, lease);
      const result = await db.query("SELECT slug AS id,payload FROM agent_input WHERE run_id=$1 AND owner_id=$2 AND state='pending' ORDER BY created_at,slug FOR UPDATE",
        [lease.id, lease.ownerId]);
      const messages = result.rows.map(row => normalizeGeneralInput(row.payload));
      for (const row of result.rows) {
        await db.query("UPDATE agent_input SET state='applied',applied_at=now() WHERE slug=$1", [row.id]);
        const message = normalizeGeneralInput(row.payload);
        await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "input_applied", payload: { messageId: message.messageId, appliedTo: "current_turn" } });
      }
      return messages;
    });
  }

  async readRunInputs(lease: GeneralRunLease): Promise<{ input: AgentMessageInput; state: string }[]> {
    return this.transaction(async db => {
      await this.lockLease(db, lease);
      const result = await db.query("SELECT payload,state FROM agent_input WHERE run_id=$1 AND owner_id=$2 ORDER BY created_at,slug", [lease.id, lease.ownerId]);
      return result.rows.map(row => ({ input: normalizeGeneralInput(row.payload), state: row.state as string }));
    });
  }

  async saveRunCheckpoint(lease: GeneralRunLease, checkpoint: Record<string, unknown>, appliedMessageIds: string[] = [], events: PublicEventData[] = []): Promise<void> {
    await this.transaction(async db => {
      await this.lockLease(db, lease);
      await this.session(db, lease.ownerId, lease.sessionId, true);
      if (Object.keys(checkpoint).length > 0) {
        await db.query("UPDATE agent_run SET checkpoint=checkpoint || $2::jsonb,revision=revision+1,updated_at=now() WHERE slug=$1", [lease.id, JSON.stringify(checkpoint)]);
      } else {
        await db.query("UPDATE agent_run SET revision=revision+1,updated_at=now() WHERE slug=$1", [lease.id]);
      }
      for (const messageId of new Set(appliedMessageIds)) {
        const updated = await db.query("UPDATE agent_input SET state='applied',applied_at=now() WHERE run_id=$1 AND message_id=$2 AND state='pending' RETURNING slug AS id", [lease.id, messageId]);
        if (updated.rowCount) await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id,
          { type: "input_applied", payload: { messageId, appliedTo: "current_turn" } });
      }
      for (const event of events) await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, event);
    });
  }

  async readRun(lease: GeneralRunLease): Promise<GeneralRun> {
    return this.transaction(db => this.lockLease(db, lease));
  }

  async previousCheckpoint(ownerId: string, sessionId: string, excludeRunId: string, soulSubjectId?: string): Promise<Record<string, unknown>> {
    await this.sessionReadGuard(ownerId, sessionId);
    const result = await this.pool.query(`SELECT checkpoint FROM agent_run WHERE owner_id=$1 AND session_id=$2 AND slug<>$3
      AND checkpoint ? 'messages' AND (checkpoint->'soulBot'->>'subjectId') IS NOT DISTINCT FROM $4::text
      ORDER BY updated_at DESC LIMIT 1`, [ownerId, sessionId, excludeRunId, soulSubjectId ?? null]);
    return result.rows[0]?.checkpoint ?? {};
  }

  private async sessionReadGuard(ownerId: string, sessionId: string) {
    return this.transaction(db => this.session(db, ownerId, sessionId), true);
  }

  async recordQuestion(lease: GeneralRunLease, input: { callId: string; question: string; options?: string[]; action?: GeneralQuestionAction; verificationDigest?: string }): Promise<{ questionId: string; revision: number }> {
    if (input.action) GeneralQuestionActionSchema.parse(input.action);
    return this.transaction(async db => {
      const run = await this.lockLease(db, lease);
      const existing = run.checkpoint.question as { questionId: string; callId: string; revision: number; state: string } | undefined;
      if (existing?.callId === input.callId) return { questionId: existing.questionId, revision: existing.revision };
      if (existing?.state === "pending") throw new GeneralAgentError("QUESTION_PENDING", "已有问题等待回答");
      const questionId = randomUUID();
      const revision = (existing?.revision ?? 0) + 1;
      const question = { ...input, questionId, revision, state: "pending" };
      await db.query("UPDATE agent_run SET checkpoint=checkpoint || $2::jsonb,revision=revision+1,updated_at=now() WHERE slug=$1", [lease.id, JSON.stringify({ question })]);
      await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "question", payload: { questionId, question: input.question, options: input.options ?? [], revision,
        ...(input.action ? { action: input.action } : {}) } });
      return { questionId, revision };
    });
  }

  async answerQuestion(ownerId: string, runId: string, questionId: string, revision: number, value: unknown, selectedOption?: number) {
    const input = normalizeGeneralInput(value);
    return this.transaction(async db => {
      const result = await db.query(`SELECT ${ALL} FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3 FOR UPDATE`, [runId, ownerId, input.sessionId]);
      const row = result.rows[0];
      if (!row) throw new GeneralAgentError("NOT_FOUND", "任务不存在", 404);
      await this.session(db, ownerId, input.sessionId, true);
      const question = row.checkpoint.question;
      if (!question || question.questionId !== questionId || question.revision !== revision) throw new GeneralAgentError("QUESTION_CHANGED", "问题已变更，请刷新后回答");
      if (selectedOption !== undefined && (!Number.isInteger(selectedOption) || selectedOption < 0 || selectedOption >= (question.options?.length ?? 0))) throw new GeneralAgentError("INVALID_OPTION", "回答选项无效", 400);
      let action = question.action ? GeneralQuestionActionSchema.parse(question.action) : undefined;
      if (action && selectedOption === 0) {
        // The user confirms this card with their current controls. Keep creative
        // content and source selections, and apply the selected execution options.
        const intent = action.kind === "novel_creation"
          ? { ...action.intent, model: input.model, strategy: normalizeCreationStrategy(input.creationStrategy),
              creationMode: input.creationMode === "conversation" || input.creationMode === "guided"
                ? input.creationMode : action.intent.creationMode ?? "guided" }
          : { ...action.intent, model: input.model };
        if (hash(intent) !== hash(action.intent)) action = GeneralQuestionActionSchema.parse({ ...action, intent, digest: hash(intent) });
      }
      const prior = await db.query("SELECT request_hash FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3", [ownerId, input.sessionId, input.messageId]);
      if (prior.rows[0]) {
        // 同内容重发幂等返回；不同内容（老板裁决：失败后用户发"继续"必须能继续）：
        // 问题已被消费 → 维持原授权保护（QUESTION_CLOSED 兜底）；仍在等待中 → 允许用户改主意。
        if (prior.rows[0].request_hash === hash(input)) return { runId, status: row.status as RunStatus };
        if (question.answerMessageId === input.messageId && question.state !== "pending") return { runId, status: row.status as RunStatus };
      }
      if (question.state !== "pending" || !["waiting_user", "running"].includes(row.status) || row.cancel_requested) throw new GeneralAgentError("QUESTION_CLOSED", "该问题已回答或任务已停止");
      const refs = input.parts.flatMap(part => part.type === "resource" ? [part.ref] : []);
      if (await this.validateResources(db, ownerId, input.sessionId, refs)) throw new GeneralAgentError("RESOURCE_NOT_READY", "请等待回答中的附件处理完成");
      await db.query(`INSERT INTO agent_input(slug,owner_id,session_id,message_id,run_id,request_hash,payload,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,'pending')`, [randomUUID(), ownerId, input.sessionId, input.messageId, runId, hash(input), input]);
      const status: RunStatus = row.status === "waiting_user" ? "queued" : "running";
      await db.query("UPDATE agent_run SET status=$2,execution_host=CASE WHEN status='waiting_user' THEN coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') ELSE execution_host END,checkpoint=checkpoint || $3::jsonb,revision=revision+1,updated_at=now() WHERE slug=$1", [runId, status,
        JSON.stringify({ question: { ...question, ...(action ? { action } : {}), state: "answered", answerMessageId: input.messageId, selectedOption },
          ...(action && selectedOption === 0 ? { approvedActions: { ...row.checkpoint.approvedActions,
            [action.proposalId]: { action, questionId, questionRevision: revision, answerMessageId: input.messageId } } } : {}),
        })]);
      await appendGeneralEvent(db, ownerId, input.sessionId, runId, { type: "message", payload: { messageId: input.messageId, role: "user", parts: input.parts } });
      await appendGeneralEvent(db, ownerId, input.sessionId, runId, { type: "question", payload: {
        questionId, revision, question: question.question, options: question.options ?? [], state: "answered",
        ...(action ? { action } : {}),
      } });
      await appendGeneralEvent(db, ownerId, input.sessionId, runId, { type: "status", payload: { status, summary: "已收到回答，继续处理" } });
      return { runId, status };
    });
  }

  async readApprovedAction(lease: GeneralRunLease, proposalId: string): Promise<GeneralQuestionAction> {
    const run = await this.readRun(lease);
    const approved = (run.checkpoint.approvedActions as Record<string, { action: GeneralQuestionAction }> | undefined)?.[proposalId];
    if (approved) return GeneralQuestionActionSchema.parse(approved.action);
    // 指针失配自愈：模型重提意图卡后仍引用旧 proposalId、或跨轮次引用时，
    // checkpoint 里那笔**已确认**的意图就是用户真实点击的那一笔——唯一则直接采用，
    // 不把确定性失败喂回模型无限重试。多笔并列时把可选 ID 报给模型，一步纠正。
    const all = Object.entries((run.checkpoint.approvedActions as Record<string, { action: GeneralQuestionAction }> | undefined) ?? {});
    if (all.length === 1) return GeneralQuestionActionSchema.parse(all[0]![1].action);
    if (all.length > 1) {
      throw new GeneralAgentError("ACTION_NOT_CONFIRMED",
        `确认记录与引用的 proposalId 不一致；本轮已确认的意图卡：${all.map(([id]) => id).join("、")}。请引用其中之一，或让用户重新确认。`);
    }
    throw new GeneralAgentError("ACTION_NOT_CONFIRMED", "请先在意图卡上确认这次创作");
  }

  async pauseRun(lease: GeneralRunLease, status: "waiting_user" | "waiting_external", summary: string): Promise<RunStatus> {
    return this.transaction(async db => {
      await this.lockLease(db, lease);
      await this.session(db, lease.ownerId, lease.sessionId, true);
      const pending = await db.query("SELECT slug AS id FROM agent_input WHERE run_id=$1 AND state='pending' LIMIT 1", [lease.id]);
      const next: RunStatus = status === "waiting_user" && pending.rowCount ? "queued" : status;
      await db.query("UPDATE agent_run SET status=$2,summary=$3,lease_owner=null,lease_until=null,revision=revision+1,updated_at=now() WHERE slug=$1", [lease.id, next, summary]);
      await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "status", payload: { status: next, summary } });
      return next;
    });
  }

  async requestCancel(ownerId: string, runId: string): Promise<RunStatus> {
    return this.transaction(async db => {
      const result = await db.query(`SELECT ${ALL} FROM agent_run WHERE slug=$1 AND owner_id=$2 FOR UPDATE`, [runId, ownerId]);
      const row = result.rows[0];
      if (!row) throw new GeneralAgentError("NOT_FOUND", "任务不存在", 404);
      await this.session(db, ownerId, row.session_id, true);
      if ((TERMINAL_RUN_STATUSES.has(row.status) && !(row.status === "interrupted" && unfinishedExternal(row.checkpoint))) || row.status === "cancelling") return row.status as RunStatus;
      const status: RunStatus = row.status === "running" || unfinishedExternal(row.checkpoint) ? "cancelling" : "cancelled";
      await db.query("UPDATE agent_run SET cancel_requested=true,status=$2,revision=revision+1,updated_at=now() WHERE slug=$1", [runId, status]);
      if (status === "cancelled") await db.query("UPDATE agent_input SET state='cancelled' WHERE run_id=$1 AND state='pending'", [runId]);
      await appendGeneralEvent(db, ownerId, row.session_id, runId, { type: "status", payload: { status, summary: status === "cancelling" ? "正在停止" : "已停止" } });
      return status;
    });
  }

  async appendEvent(ownerId: string, sessionId: string, runId: string, event: PublicEventData) {
    return this.transaction(async db => {
      await this.session(db, ownerId, sessionId);
      const found = await db.query("SELECT slug AS id FROM agent_run WHERE slug=$1 AND session_id=$2 AND owner_id=$3", [runId, sessionId, ownerId]);
      if (!found.rowCount) throw new GeneralAgentError("NOT_FOUND", "任务不存在", 404);
      return appendGeneralEvent(db, ownerId, sessionId, runId, event);
    });
  }

  async appendRunEvent(lease: GeneralRunLease, event: PublicEventData) {
    return this.transaction(async db => {
      await this.lockLease(db, lease);
      return appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, event);
    });
  }

  async finishRun(lease: GeneralRunLease, outcome: {
    status: "succeeded" | "failed" | "cancelled"; summary: string; artifacts?: StoredGeneralArtifact[];
  }): Promise<void> {
    await this.transaction(async db => {
      const run = await this.lockLease(db, lease, outcome.status === "cancelled");
      // Serialize finalization with submission, so a late input is either consumed
      // by this run or queued in a new one, never stranded in a completed run.
      await this.session(db, lease.ownerId, lease.sessionId, true);
      if (unfinishedExternal(run.checkpoint)) {
        if (outcome.status !== "cancelled") throw new GeneralAgentError("EXTERNAL_PENDING", "外部任务尚未完成");
        await db.query("UPDATE agent_run SET status='cancelling',cancel_requested=true,lease_owner=null,lease_until=null,revision=revision+1,updated_at=now() WHERE slug=$1", [lease.id]);
        await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "status", payload: { status: "cancelling", summary: "正在停止外部任务" } });
        return;
      }
      if (outcome.status === "succeeded") {
        if ((run.checkpoint.question as { state?: string } | undefined)?.state === "pending") {
          throw new GeneralAgentError("QUESTION_PENDING", "还有问题等待回答");
        }
        const pending = await db.query("SELECT slug AS id FROM agent_input WHERE run_id=$1 AND state='pending' LIMIT 1", [lease.id]);
        if (pending.rowCount) throw new GeneralAgentError("INPUT_PENDING", "还有输入尚未应用");
        const unfinished = await db.query("SELECT slug AS id FROM agent_tool_call WHERE run_id=$1 AND status IN ('prepared','executing','unknown') LIMIT 1", [lease.id]);
        if (unfinished.rowCount) throw new GeneralAgentError("TOOL_PENDING", "还有工具结果尚未确认");
      }
      if (outcome.status !== "succeeded" && outcome.artifacts?.length) throw new GeneralAgentError("INVALID_OUTCOME", "未成功的任务不能提交完成产物", 400);
      for (const artifact of outcome.artifacts ?? []) {
        const ref = ArtifactRefSchema.parse({ id: artifact.id, revision: artifact.revision, title: artifact.title, kind: artifact.kind });
        if (await this.validateResources(db, lease.ownerId, lease.sessionId, artifact.sourceRefs)) {
          throw new GeneralAgentError("RESOURCE_NOT_READY", "产物引用的材料尚未处理完成");
        }
        if (Object.keys(artifact.storageRef).length === 0) throw new GeneralAgentError("INVALID_ARTIFACT", "产物内容引用不能为空", 400);
        await db.query(`INSERT INTO agent_artifact(slug,revision,owner_id,session_id,run_id,kind,title,storage_ref,source_refs,metadata)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [ref.id, ref.revision, lease.ownerId, lease.sessionId, lease.id,
          ref.kind, ref.title, artifact.storageRef, JSON.stringify(artifact.sourceRefs), artifact.metadata]);
        await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "artifact", payload: { artifact: ref } });
      }
      await db.query(`UPDATE agent_run SET status=$2,summary=$3,revision=revision+1,lease_owner=null,lease_until=null,recovery_count=0,updated_at=now() WHERE slug=$1`,
        [lease.id, outcome.status, outcome.summary]);
      if (outcome.status === "cancelled") {
        await db.query("UPDATE agent_input SET state='cancelled' WHERE run_id=$1 AND state='pending'", [lease.id]);
        const stopped = await db.query(`UPDATE agent_tool_call SET status=CASE WHEN status='executing' AND side_effect THEN 'unknown' ELSE 'cancelled' END,updated_at=now()
          WHERE run_id=$1 AND status IN ('prepared','executing') RETURNING slug AS id,tool,status`, [lease.id]);
        for (const tool of stopped.rows) await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "tool", payload: {
          callId: tool.id, name: tool.tool, label: tool.tool, status: tool.status,
        } });
      }
      await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "status", payload: { status: outcome.status, summary: outcome.summary } });
    });
  }

  async prepareTool(lease: GeneralRunLease, input: { stepKey: string; tool: string; input: unknown; sideEffect: boolean; replaySafe?: boolean }): Promise<GeneralToolCall> {
    return this.transaction(async db => {
      await this.lockLease(db, lease);
      const stepKey = GeneralAgentStore.toolStepKey(input.stepKey);
      const inputHash = hash({ tool: input.tool, input: input.input, sideEffect: input.sideEffect, ...(input.replaySafe ? { replaySafe: true } : {}) });
      const old = await db.query(`SELECT ${ALL} FROM agent_tool_call WHERE run_id=$1 AND logical_step_key=$2`, [lease.id, stepKey]);
      if (old.rows[0]) {
        // A newly replay-safe implementation still honors receipts written with the legacy hash.
        if (old.rows[0].input_hash !== inputHash && !(input.replaySafe && old.rows[0].input_hash === hash({ tool: input.tool, input: input.input, sideEffect: input.sideEffect })))
          throw new GeneralAgentError("IDEMPOTENCY_CONFLICT", "同一步骤的工具参数已变化");
        return toolFromRow(old.rows[0]);
      }
      const result = await db.query(`INSERT INTO agent_tool_call(slug,run_id,logical_step_key,tool,input_hash,input,side_effect,retry_safe,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'prepared') RETURNING ${ALL}`,
        [randomUUID(), lease.id, IdSchema.parse(stepKey), IdSchema.parse(input.tool), inputHash, JSON.stringify(input.input), input.sideEffect, input.replaySafe === true]);
      return toolFromRow(result.rows[0]);
    });
  }

  async startTool(lease: GeneralRunLease, callId: string, externalId?: string, display?: { label: string; summary?: string }): Promise<void> {
    await this.transaction(async db => {
      await this.lockLease(db, lease);
      const result = await db.query(`UPDATE agent_tool_call SET status='executing',external_id=$3,updated_at=now()
        WHERE slug=$1 AND run_id=$2 AND status='prepared' RETURNING tool`, [callId, lease.id, externalId ?? null]);
      if (!result.rowCount) throw new GeneralAgentError("TOOL_ALREADY_STARTED", "工具已经执行或状态已变化");
      await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "tool", payload: {
        callId, name: result.rows[0].tool, label: display?.label ?? result.rows[0].tool, status: "executing",
        ...(display?.summary ? { summary: display.summary } : {}),
      } });
    });
  }

  async finishTool(lease: GeneralRunLease, callId: string, outcome: { status: "succeeded" | "failed" | "cancelled" | "unknown"; receipt: unknown; artifacts?: StoredGeneralArtifact[]; display?: { label: string; summary?: string } }): Promise<void> {
    await this.transaction(async db => {
      const run = await this.lockLease(db, lease, outcome.status === "cancelled");
      const result = await db.query(`UPDATE agent_tool_call SET status=$3,receipt=$4,updated_at=now()
        WHERE slug=$1 AND run_id=$2 AND status='executing' RETURNING tool`, [callId, lease.id, outcome.status, JSON.stringify(outcome.receipt)]);
      if (!result.rowCount) throw new GeneralAgentError("TOOL_STATE_CONFLICT", "工具结果已经记录或状态已变化");
      if (outcome.status === "succeeded") {
        // Successful durable work ends a crash streak; later recovery belongs
        // to the next unit of work, not the previous interruption count.
        await db.query("UPDATE agent_run SET recovery_count=0 WHERE slug=$1", [lease.id]);
      }
      if (outcome.status !== "succeeded" && outcome.artifacts?.length) throw new GeneralAgentError("INVALID_OUTCOME", "失败工具不能提交完成产物");
      if (outcome.status === "failed") {
        const tasks = externalTasks(run.checkpoint).map(task => task.callId === callId ? { ...task, state: "failed" as const } : task);
        await db.query("UPDATE agent_run SET checkpoint=checkpoint || $2::jsonb,revision=revision+1,updated_at=now() WHERE slug=$1", [lease.id, JSON.stringify({ externalTasks: tasks })]);
      }
      const details = (outcome.receipt as { details?: { message?: unknown } } | null)?.details;
      const summary = typeof details?.message === "string" ? details.message : undefined;
      for (const artifact of outcome.artifacts ?? []) {
        const ref = ArtifactRefSchema.parse({ id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title });
        if (await this.validateResources(db, lease.ownerId, lease.sessionId, artifact.sourceRefs)) throw new GeneralAgentError("RESOURCE_NOT_READY", "产物引用的材料尚未就绪");
        if (!Object.keys(artifact.storageRef).length) throw new GeneralAgentError("INVALID_ARTIFACT", "产物缺少实际内容引用");
        await db.query(`INSERT INTO agent_artifact(slug,revision,owner_id,session_id,run_id,kind,title,storage_ref,source_refs,metadata)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [ref.id, ref.revision, lease.ownerId, lease.sessionId, lease.id,
          ref.kind, ref.title, artifact.storageRef, JSON.stringify(artifact.sourceRefs), artifact.metadata]);
        await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "artifact", payload: { artifact: ref } });
      }
      await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "tool", payload: {
        callId, name: result.rows[0].tool, label: outcome.display?.label ?? result.rows[0].tool, status: outcome.status,
        ...((outcome.display?.summary ?? summary) ? { summary: outcome.display?.summary ?? summary } : {}),
        ...(outcome.status === "succeeded" ? { destination: destinationFromTool(result.rows[0].tool, outcome.receipt) } : {}),
      } });
      if (outcome.status === "unknown") {
        const message = outcome.display?.summary ?? summary ?? "工具结果待核实，已停止自动重试";
        await db.query("UPDATE agent_run SET status='interrupted',summary=$2,lease_owner=null,lease_until=null,revision=revision+1,updated_at=now() WHERE slug=$1", [lease.id, message]);
        await appendGeneralEvent(db, lease.ownerId, lease.sessionId, lease.id, { type: "status", payload: { status: "interrupted", summary: message } });
      }
    });
  }

  async recoverExpiredRuns(): Promise<number> {
    return this.transaction(async db => {
      // Reconcile an expired foreign lease only when it blocks this host's
      // queued session. Keep its execution host and existing receipt semantics.
      const expired = await db.query(`SELECT ${ALL} FROM agent_run WHERE (execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared')
        OR EXISTS (SELECT 1 FROM agent_run pending WHERE pending.session_id=agent_run.session_id
          AND pending.status='queued' AND NOT pending.cancel_requested
          AND pending.execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared')))
        AND status IN ('running','cancelling') AND lease_until<=now() ORDER BY created_at FOR UPDATE SKIP LOCKED`);
      for (const row of expired.rows) {
        const executing = await db.query("SELECT retry_safe FROM agent_tool_call WHERE run_id=$1 AND status='executing' AND side_effect", [row.id]);
        const uncertain = executing.rows.some(call => !call.retry_safe);
        const replayable = executing.rows.some(call => call.retry_safe);
        // Replay an idempotent dispatch whose receipt was lost before waiting on its external result.
        const status: RunStatus = row.cancel_requested ? unfinishedExternal(row.checkpoint) ? "cancelling" : "cancelled"
          : uncertain ? "interrupted"
          : replayable ? "queued" : unfinishedExternal(row.checkpoint) ? "waiting_external" : "queued";
        const summary = status === "interrupted"
          ? "执行中断，外部结果待核实，已暂停自动重试以避免重复执行"
          : status === "cancelled" ? "已停止" : status === "cancelling" ? "正在核实外部任务已停止"
          : status === "waiting_external" ? "正在核实外部任务进度" : "已恢复排队";
        const calls = await db.query(`UPDATE agent_tool_call SET status=CASE WHEN side_effect AND NOT retry_safe OR $2 THEN 'unknown' ELSE 'prepared' END,updated_at=now()
          WHERE run_id=$1 AND status='executing' RETURNING slug AS id,tool,status`, [row.id, status === "interrupted"]);
        for (const call of calls.rows) await appendGeneralEvent(db, row.owner_id, row.session_id, row.id, { type: "tool", payload: {
          callId: call.id, name: call.tool, label: call.tool, status: call.status,
          summary: call.status === "unknown" ? "执行中断，结果待核实，未自动重复执行" : "执行中断，正在恢复排队",
        } });
        // Recovery count is diagnostic; losing a worker is not a user decision to stop.
        await db.query(`UPDATE agent_run SET status=$2,summary=$3,lease_owner=null,lease_until=null,lease_epoch=lease_epoch+1,
          recovery_count=recovery_count+1,
          revision=revision+1,updated_at=now() WHERE slug=$1`, [row.id, status, summary]);
        if (status === "cancelled") await db.query("UPDATE agent_input SET state='cancelled' WHERE run_id=$1 AND state='pending'", [row.id]);
        await appendGeneralEvent(db, row.owner_id, row.session_id, row.id, { type: "status", payload: { status, summary } });
      }
      return expired.rowCount ?? 0;
    });
  }

  /** Must be called after startTool and before the external side effect. */
  async recordExternalTask(lease: GeneralRunLease, task: Omit<GeneralExternalTask, "callId" | "state">): Promise<void> {
    await this.transaction(async db => {
      const run = await this.lockLease(db, lease);
      for (const value of [task.stepKey, task.kind, task.externalId, task.resourceId]) IdSchema.parse(value);
      const tasks = externalTasks(run.checkpoint);
      const old = tasks.find(item => item.stepKey === task.stepKey);
      if (old) {
        if (hash({ ...old, callId: null, state: null }) !== hash({ ...task, callId: null, state: null })) throw new GeneralAgentError("IDEMPOTENCY_CONFLICT", "同一步骤的外部任务身份已变化");
        return;
      }
      const call = await db.query("SELECT slug AS id FROM agent_tool_call WHERE run_id=$1 AND logical_step_key=$2 AND status='executing' AND side_effect", [lease.id, task.stepKey]);
      if (!call.rows[0]) throw new GeneralAgentError("TOOL_STATE_CONFLICT", "外部任务缺少执行账本");
      await db.query("UPDATE agent_tool_call SET external_id=$2,updated_at=now() WHERE slug=$1", [call.rows[0].id, task.externalId]);
      tasks.push({ ...task, callId: call.rows[0].id, state: "pending" });
      await db.query("UPDATE agent_run SET checkpoint=checkpoint || $2::jsonb,revision=revision+1,updated_at=now() WHERE slug=$1", [lease.id, JSON.stringify({ externalTasks: tasks })]);
    });
  }

  /** Bind the actual ledger execution while this dispatch still owns its existing tool lease. */
  async bindExternalTaskExecution(lease: GeneralRunLease, stepKey: string, executionId: string): Promise<DeconstructionExecutionOrigin> {
    return this.transaction(async db => {
      const run = await this.lockLease(db, lease);
      const tasks = externalTasks(run.checkpoint);
      const task = tasks.find(item => item.stepKey === stepKey);
      if (!task) throw new GeneralAgentError("NOT_FOUND", "外部任务不存在", 404);
      task.metadata = { ...task.metadata, executionId };
      await db.query("UPDATE agent_run SET checkpoint=checkpoint || $2::jsonb,revision=revision+1,updated_at=now() WHERE slug=$1",
        [lease.id, JSON.stringify({ externalTasks: tasks })]);
      return { sessionId: lease.sessionId, runId: lease.id, callId: task.callId };
    });
  }

  async listExternalRuns(limit = 50): Promise<GeneralRun[]> {
    const result = await this.pool.query(`SELECT ${ALL} FROM agent_run WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND status IN ('waiting_external','interrupted','cancelling')
      AND lease_owner IS NULL AND checkpoint ? 'externalTasks' ORDER BY updated_at LIMIT $1`, [Math.min(Math.max(limit, 1), 100)]);
    return result.rows.map(runFromRow);
  }

  async readExternalExecutionTask(ownerId: string, kind: string, resourceId: string): Promise<GeneralExternalTask> {
    return (await this.readExternalConversation(ownerId, kind, resourceId)).task;
  }

  /** Resolve delegated task links only from this owner's requested General session. */
  async readSessionExternalTasks(ownerId: string, sessionId: string, externalId: string): Promise<{ run: GeneralRun; task: GeneralExternalTask; input: AgentMessageInput }[]> {
    IdSchema.parse(ownerId); IdSchema.parse(sessionId); IdSchema.parse(externalId);
    const result = await this.pool.query(`SELECT r.*,r.slug AS id,i.payload AS original_input FROM agent_run r
      JOIN agent_input i ON i.slug=r.input_id WHERE r.owner_id=$1 AND r.session_id=$2
      AND r.checkpoint->'externalTasks' @> $3::jsonb ORDER BY r.created_at,r.slug`,
    [ownerId, sessionId, JSON.stringify([{ kind: "agent_subtask", externalId }])]);
    return result.rows.flatMap(row => externalTasks(row.checkpoint as Record<string, unknown>)
      .filter(task => task.kind === "agent_subtask" && task.externalId === externalId)
      .map(task => ({ run: runFromRow(row), task, input: normalizeGeneralInput(row.original_input) })));
  }

  /** Compare actual submitted General user messages in the session's durable public-event order. */
  async isLaterUserMessage(ownerId: string, sessionId: string, sourceMessageId: string, messageId: string): Promise<boolean> {
    IdSchema.parse(ownerId); IdSchema.parse(sessionId); IdSchema.parse(sourceMessageId); IdSchema.parse(messageId);
    if (sourceMessageId === messageId) return false;
    const result = await this.pool.query(`SELECT current_event.seq > source_event.seq AS later
      FROM agent_input source_input
      JOIN agent_input current_input ON current_input.owner_id=source_input.owner_id AND current_input.session_id=source_input.session_id
      JOIN agent_public_event source_event ON source_event.owner_id=source_input.owner_id AND source_event.session_id=source_input.session_id
        AND source_event.type='message' AND source_event.payload->>'role'='user' AND source_event.payload->>'messageId'=source_input.message_id
      JOIN agent_public_event current_event ON current_event.owner_id=current_input.owner_id AND current_event.session_id=current_input.session_id
        AND current_event.type='message' AND current_event.payload->>'role'='user' AND current_event.payload->>'messageId'=current_input.message_id
      WHERE source_input.owner_id=$1 AND source_input.session_id=$2 AND source_input.message_id=$3
        AND current_input.owner_id=$1 AND current_input.session_id=$2 AND current_input.message_id=$4
        AND source_input.state<>'cancelled' AND current_input.state<>'cancelled'
      LIMIT 1`, [ownerId, sessionId, sourceMessageId, messageId]);
    return result.rows[0]?.later === true;
  }

  async readExternalConversation(ownerId: string, kind: string, resourceId: string): Promise<{ sessionId: string; task: GeneralExternalTask }> {
    // The initial dispatch owns the external job's model choice. A later conversation
    // that merely reuses its report must not replace that choice on server restart.
    const result = await this.pool.query(`SELECT session_id,checkpoint FROM agent_run WHERE owner_id=$1
      AND checkpoint->'externalTasks' @> $2::jsonb ORDER BY created_at,slug LIMIT 1`, [ownerId, JSON.stringify([{ kind, resourceId }])]);
    const task = externalTasks(result.rows[0]?.checkpoint ?? {}).find(item => item.kind === kind && item.resourceId === resourceId);
    if (!task) throw new GeneralAgentError("EXECUTION_CONTEXT_MISSING", "专业任务缺少原始执行上下文，不能切换默认模型");
    return { sessionId: result.rows[0].session_id, task };
  }

  async readExternalExecutionModel(ownerId: string, kind: string, resourceId: string) {
    // A deliberate resume carries the model chosen for that execution. Keep
    // readExternalConversation bound to the first dispatch for source context.
    const resumed = await this.pool.query(`SELECT checkpoint FROM agent_run WHERE owner_id=$1
      AND checkpoint->'externalTasks' @> $2::jsonb ORDER BY created_at DESC,slug DESC LIMIT 1`,
    [ownerId, JSON.stringify([{ kind, resourceId, metadata: { operation: "resume" } }])]);
    const task = externalTasks(resumed.rows[0]?.checkpoint ?? {}).filter(item => item.kind === kind
      && item.resourceId === resourceId && item.metadata.operation === "resume").at(-1);
    if (task) return ModelRefSchema.parse(task.metadata.model);
    return ModelRefSchema.parse((await this.readExternalExecutionTask(ownerId, kind, resourceId)).metadata.model);
  }

  /** Check inside the external initializer's process lock and before each mutation.
   * Cancellation remains a short DB operation; reconciliation waits for the lock. */
  async assertExternalDispatchActive(ownerId: string, runId: string, externalId: string): Promise<void> {
    const result = await this.pool.query(`SELECT ${ALL} FROM agent_run WHERE slug=$1 AND owner_id=$2`, [runId, ownerId]);
    const row = result.rows[0];
    if (!row || !externalTasks(row.checkpoint).some(task => task.externalId === externalId)) throw new GeneralAgentError("NOT_FOUND", "外部任务不存在", 404);
    if (row.cancel_requested || row.status === "cancelled" || row.status === "cancelling") throw new GeneralAgentError("RUN_CANCELLED", "任务已停止，不能继续启动创作");
    if (!["running", "waiting_external", "interrupted"].includes(row.status)) throw new GeneralAgentError("RUN_STATE_CONFLICT", "当前任务状态不允许启动创作");
  }

  /** Staging may save partial output while cancellation is being confirmed. Publication is revision-fenced below. */
  async assertExternalArtifactActive(run: Pick<GeneralRun, "id" | "ownerId" | "sessionId">, stepKey: string): Promise<void> {
    const found = await this.pool.query(`SELECT ${ALL} FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3`, [run.id, run.ownerId, run.sessionId]);
    const row = found.rows[0];
    if (!row || row.lease_owner || !["waiting_external", "interrupted", "cancelling"].includes(row.status)
      || !externalTasks(row.checkpoint).some(task => task.stepKey === stepKey && ["pending", "running"].includes(task.state))) {
      throw new GeneralAgentError("EXTERNAL_CONTEXT_INACTIVE", "外部任务已结束或执行上下文不可访问");
    }
  }

  /** Host-only reconciliation: the provider is queried outside this transaction, then revision-fenced. */
  async reconcileExternalTask(ownerId: string, runId: string, revision: number, stepKey: string, observation: GeneralExternalObservation): Promise<boolean> {
    return this.transaction(async db => {
      const found = await db.query(`SELECT ${ALL} FROM agent_run WHERE slug=$1 AND owner_id=$2 FOR UPDATE`, [runId, ownerId]);
      const row = found.rows[0];
      if (!row) throw new GeneralAgentError("NOT_FOUND", "任务不存在", 404);
      if (Number(row.revision) !== revision || row.lease_owner || !["waiting_external", "interrupted", "cancelling"].includes(row.status)) return false;
      const tasks = externalTasks(row.checkpoint);
      const task = tasks.find(item => item.stepKey === stepKey);
      if (!task || !["pending", "running"].includes(task.state)) return false;
      const terminal = observation.state !== "running";
      if (terminal && !observation.receipt) throw new GeneralAgentError("RECEIPT_REQUIRED", "外部任务终态缺少真实回执");
      if (!terminal && observation.artifacts?.length) throw new GeneralAgentError("INVALID_OUTCOME", "外部任务尚未停止，不能提交输出文件");
      await this.session(db, ownerId, row.session_id, true);
      task.state = observation.state;
      const checkpoint: Record<string, unknown> = { ...row.checkpoint, externalTasks: tasks };
      if (terminal) {
        for (const artifact of observation.artifacts ?? []) {
          const ref = ArtifactRefSchema.parse({ id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title });
          if (await this.validateResources(db, ownerId, row.session_id, artifact.sourceRefs)) throw new GeneralAgentError("RESOURCE_NOT_READY", "产物引用的材料尚未就绪");
          if (!Object.keys(artifact.storageRef).length) throw new GeneralAgentError("INVALID_ARTIFACT", "产物缺少实际内容引用");
          await db.query(`INSERT INTO agent_artifact(slug,revision,owner_id,session_id,run_id,kind,title,storage_ref,source_refs,metadata)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [ref.id, ref.revision, ownerId, row.session_id, runId,
            ref.kind, ref.title, artifact.storageRef, JSON.stringify(artifact.sourceRefs), artifact.metadata]);
          await appendGeneralEvent(db, ownerId, row.session_id, runId, { type: "artifact", payload: { artifact: ref } });
        }
        // Keep the original assistant call / tool result pair. No fabricated user turn.
        const receipt = observation.receipt!;
        const reconciledReceipt = {
          ...receipt,
          details: receipt.details && typeof receipt.details === "object" && !Array.isArray(receipt.details)
            ? { ...(receipt.details as Record<string, unknown>), externalReconciled: true }
            : receipt.details,
        };
        if (Array.isArray(checkpoint.messages)) checkpoint.messages = checkpoint.messages.map((message: Record<string, unknown>) =>
          message.role === "toolResult" && typeof message.toolCallId === "string" && GeneralAgentStore.toolStepKey(message.toolCallId) === stepKey
            ? { ...message, ...reconciledReceipt, isError: observation.state !== "succeeded" } : message);
        // 'succeeded' means the query obtained a definite receipt, even when the job failed.
        await db.query("UPDATE agent_tool_call SET status='succeeded',receipt=$3,updated_at=now() WHERE slug=$1 AND run_id=$2", [task.callId, runId, JSON.stringify(reconciledReceipt)]);
        await appendGeneralEvent(db, ownerId, row.session_id, runId, { type: "tool", payload: {
          callId: task.callId, name: task.kind, label: task.kind === "agent_subtask" ? "资料核对" : task.kind,
          status: observation.state === "cancelled" ? "cancelled" : observation.state === "failed" ? "failed" : "succeeded",
          ...(observation.summary ? { summary: observation.summary } : {}),
        } });
      }
      const unfinished = unfinishedExternal(checkpoint);
      const waitingForUser = generalToolOutcome(observation.receipt ?? {}) === "waiting_user"
        || generalWaitingStatus(Array.isArray(checkpoint.messages) ? checkpoint.messages as Parameters<typeof generalWaitingStatus>[0] : []) === "waiting_user";
      const pending = !row.cancel_requested && !unfinished && waitingForUser
        ? await db.query("SELECT slug AS id FROM agent_input WHERE run_id=$1 AND state='pending' LIMIT 1", [runId]) : null;
      const next: RunStatus = row.cancel_requested ? unfinished ? "cancelling" : "cancelled" : unfinished ? "waiting_external"
        : waitingForUser && !pending?.rowCount ? "waiting_user" : "queued";
      const summary = row.cancel_requested ? unfinished ? "正在停止外部任务" : "已停止" : observation.summary;
      // Avoid appending an identical progress event on every polling tick.
      if (row.status === next && row.summary === summary && canonical(row.checkpoint) === canonical(checkpoint)) return true;
      await db.query("UPDATE agent_run SET status=$2,summary=$3,checkpoint=$4,revision=revision+1,updated_at=now() WHERE slug=$1", [runId, next, summary, JSON.stringify(checkpoint)]);
      if (next === "cancelled") await db.query("UPDATE agent_input SET state='cancelled' WHERE run_id=$1 AND state='pending'", [runId]);
      await appendGeneralEvent(db, ownerId, row.session_id, runId, { type: "status", payload: { status: next, summary } });
      return true;
    });
  }

  async readEvents(ownerId: string, sessionId: string, after = 0, limit = 500) {
    return this.transaction(async db => {
      await this.session(db, ownerId, sessionId);
      const result = await db.query("SELECT * FROM agent_public_event WHERE owner_id=$1 AND session_id=$2 AND seq>$3 ORDER BY seq LIMIT $4",
        [ownerId, sessionId, after, Math.min(Math.max(limit, 1), 1000)]);
      return result.rows.map(eventFromRow);
    }, true);
  }

  async readSnapshot(ownerId: string, sessionId: string, publicView=false, beforeRun?: number) {
    return this.transaction(async db => {
      const session = await this.session(db, ownerId, sessionId);
      const runFields=publicView ? "slug AS id,owner_id,session_id,input_id,status,revision,lease_epoch,lease_owner,cancel_requested,summary,'{}'::jsonb AS checkpoint" : ALL;
      const artifactFields=publicView ? "slug AS id,revision,kind,title,'{}'::jsonb AS storage_ref,'[]'::jsonb AS source_refs,'{}'::jsonb AS metadata" : ALL;
      const page = await db.query(`SELECT ${runFields},id AS history_id FROM agent_run WHERE owner_id=$1 AND session_id=$2
        ${publicView ? "AND ($3::bigint IS NULL OR id<$3) ORDER BY history_id DESC LIMIT 21" : "ORDER BY created_at,slug"}`,
        publicView ? [ownerId, sessionId, beforeRun ?? null] : [ownerId, sessionId]);
      const hasOlder = publicView && page.rows.length > 20;
      const recent = publicView ? page.rows.slice(0,20) : page.rows;
      const active = publicView && beforeRun === undefined ? await db.query(`SELECT ${runFields},id AS history_id FROM agent_run
        WHERE owner_id=$1 AND session_id=$2 AND status NOT IN ('succeeded','failed','cancelled','interrupted')`, [ownerId, sessionId]) : { rows: [] };
      const runs = [...new Map([...recent,...active.rows].map(row => [row.id,row])).values()].sort((a,b) => Number(a.history_id)-Number(b.history_id));
      const ids = runs.map(row => row.id);
      const scope = publicView ? " AND run_id=ANY($3::text[])" : "";
      const args = publicView ? [ownerId, sessionId, ids] : [ownerId, sessionId];
      const inputs = await db.query(`SELECT payload,state FROM agent_input WHERE owner_id=$1 AND session_id=$2${scope} ORDER BY created_at,slug`, args);
      const artifacts = await db.query(`SELECT ${artifactFields} FROM agent_artifact WHERE owner_id=$1 AND session_id=$2${scope} ORDER BY created_at,slug`, args);
      // Keep first + latest revisions of each visible item: first fixes timeline
      // order; latest supplies cumulative text/status. Navigation receipts must
      // survive later external-task updates that omit the confirmed destination.
      // The cursor is the same
      // repeatable-read session watermark, not the last item in this page.
      const events = await db.query(publicView ? `SELECT * FROM (
        SELECT *,row_number() OVER item_asc AS first_item,row_number() OVER item_desc AS last_item
        FROM agent_public_event WHERE owner_id=$1 AND session_id=$2${scope}
        WINDOW item_asc AS (PARTITION BY run_id,type,COALESCE(payload->>'messageId',payload->>'callId',payload->>'questionId',payload#>>'{artifact,id}','') ORDER BY seq),
          item_desc AS (PARTITION BY run_id,type,COALESCE(payload->>'messageId',payload->>'callId',payload->>'questionId',payload#>>'{artifact,id}','') ORDER BY seq DESC)
        ) items WHERE first_item=1 OR last_item=1 OR (type='tool' AND payload ? 'destination') ORDER BY seq`
        : "SELECT * FROM agent_public_event WHERE owner_id=$1 AND session_id=$2 ORDER BY seq", args);
      const bindings = await db.query<{ resource_kind: string; resource_id: string }>(
        "SELECT resource_kind,resource_id FROM agent_interaction_binding WHERE owner_id=$1 AND session_id=$2 ORDER BY id", [ownerId, sessionId]);
      return { sessionId, sessionKind: "general" as const, bindings: bindings.rows.map(row => AgentInteractionBindingSchema.parse({ kind: row.resource_kind, id: row.resource_id })), cursor: Number(session.public_event_seq),
        ...(publicView ? { projected: true, historyCursor: hasOlder ? Number(recent.at(-1)!.history_id) : null } : {}),
        messages: inputs.rows.map(row => ({ ...normalizeGeneralInput(row.payload), state: row.state as string })),
        runs: runs.map(runFromRow), artifacts: artifacts.rows.map(artifactFromRow), events: events.rows.map(eventFromRow) };
    }, true);
  }

  async readArtifact(ownerId: string, id: string, revision: number, sessionId?: string): Promise<StoredGeneralArtifact> {
    return this.transaction(async db => {
      const result = await db.query(`SELECT ${ALL} FROM agent_artifact WHERE slug=$1 AND revision=$2 AND owner_id=$3 AND ($4::text IS NULL OR session_id=$4)`, [id, revision, ownerId, sessionId ?? null]);
      const row = result.rows[0];
      if (!row) throw new GeneralAgentError("NOT_FOUND", "产物不存在", 404);
      await this.session(db, ownerId, row.session_id);
      return artifactFromRow(row);
    }, true);
  }
}
