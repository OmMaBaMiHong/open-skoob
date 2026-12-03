import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import {
  MemoryScopeSchema, MemoryProposalSchema, SourceWriteSchema, MemoryAcceptanceSchema,
  type MemoryScope, type SourceWrite, type MemorySource, type MemoryEvidence, type MemoryProposal,
  MemoryReadSnapshotSchema, SourceEvidenceSchema,
  type SourceEvidence, type MemoryReadEvidence, type MemoryReadSnapshot, type MemoryReadSearchResult, type MemoryReadDetail,
  type MemoryCandidate, type MemoryDecision, type AcceptedMemory, type MemorySnapshot, type MemoryJobLease, type MemoryAudit, type MemoryAcceptance,
  type MemoryIndexProjection, type MemoryIndexJobWork, type MemoryIndexJobReceipt, type MemoryReadProjections,
} from "../contracts.js";
import { compileMemoryProjection, MEMORY_PROJECTION_COMPILER_VERSION } from "../projection.js";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b]) => a.localeCompare(b))
    .map(([k,v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const textHash = (value: string) => createHash("sha256").update(value).digest("hex");
// These old automatically retained sources mixed participant-only theater messages with public dialogue.
// They have no shared read grant. Keep their immutable revisions, evidence, receipts and index lineage intact.
function readableSource(scope: MemoryScope, ref: string): boolean {
  return scope.domain !== "book" || scope.branchKey !== "theater"
    || !/^(?:avatar|agent)-task:[^:]+:theater%3A[^:]+:[^:]+:[0-9a-f]{64}$/u.test(ref);
}

function readableEvidence(scope: MemoryScope, evidence: MemoryEvidence[]): boolean {
  return evidence.every(item => item.type !== "source" || readableSource(scope, item.sourceRef));
}

const scopeKey = (scope: MemoryScope) => digest(MemoryScopeSchema.parse(scope));
const newCollectionKey = () => `skoob-memory-${randomUUID()}`;
const fail = (code: string): never => { throw new Error(code); };
function parseReadSnapshot(raw: MemoryReadSnapshot): MemoryReadSnapshot {
  const parsed = MemoryReadSnapshotSchema.safeParse(raw);
  if (!parsed.success) return fail("MEMORY_READ_SNAPSHOT_INVALID");
  const { digest: expected, ...body } = parsed.data;
  if (digest(body) !== expected) return fail("MEMORY_READ_SNAPSHOT_INVALID");
  return parsed.data;
}
function readPage(options: { offset?: number; limit?: number } | undefined, defaultLimit: number, maxLimit: number) {
  const offset = options?.offset ?? 0; const limit = options?.limit ?? defaultLimit;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
    return fail("MEMORY_READ_INVALID_OPTIONS");
  }
  return { offset, limit };
}
const sourceOrder = (a: SourceEvidence, b: SourceEvidence) => a.sourceRef < b.sourceRef ? -1 : a.sourceRef > b.sourceRef ? 1 : 0;
const entryOrder = (a: { logicalKey: string }, b: { logicalKey: string }) => a.logicalKey < b.logicalKey ? -1 : a.logicalKey > b.logicalKey ? 1 : 0;
type RevisionRow = { created_at?: Date | string; slug: string; logical_key: string; kind: MemoryProposal["kind"]; content: string; content_hash: string; expected_revision: string | null };
type ReadAcceptedRow = { logical_key: string; revision_id: string; content_hash: string };
type ReadSourceHead = { revisionId: string; contentHash: string | null };
type ReadMemoryHead = { revisionId: string | null; authorVisible: boolean };
type ReadEvidenceState = {
  byRevision: Map<string, MemoryEvidence[]>;
  sources: Map<string, ReadSourceHead>;
  memories: Map<string, ReadMemoryHead>;
};
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const uniqueStringIds = z.array(z.string().min(1)).refine(ids => new Set(ids).size === ids.length);
const MemoryIndexProjectionSchema = z.object({
  collectionKey:z.string().min(1), revisionId:z.string().uuid(), contentHash:sha256Schema,
  compilerVersion:z.string().min(1), digest:sha256Schema,
  chunks:z.array(z.object({id:z.string().min(1),title:z.string(),text:z.string().trim().min(1),chunkIndex:z.number().int().nonnegative()}).strict()),
}).strict().superRefine((projection,context) => {
  const ids = projection.chunks.map(chunk=>chunk.id);
  if (new Set(ids).size !== ids.length) context.addIssue({code:z.ZodIssueCode.custom,path:["chunks"],message:"Chunk IDs must be unique"});
  projection.chunks.forEach((chunk,index) => {
    if (chunk.chunkIndex !== index) context.addIssue({code:z.ZodIssueCode.custom,path:["chunks",index,"chunkIndex"],message:"Chunk order must be contiguous"});
  });
});
const MemoryIndexJobWorkSchema = z.object({
  collectionKey:z.string().min(1), current:z.boolean(), invalidateRevisionIds:uniqueStringIds,
  projection:MemoryIndexProjectionSchema.optional(),
}).strict();
const MemoryIndexJobReceiptSchema = z.object({
  projection:z.object({digest:sha256Schema,chunkIds:uniqueStringIds}).strict().optional(),
  invalidatedRevisionIds:uniqueStringIds,purged:z.boolean(),
}).strict();
const MemoryJobLeaseSchema = z.object({
  id:z.string().uuid(),scope:MemoryScopeSchema,worker:z.string().min(1),epoch:z.number().int().positive(),
  kind:z.enum(["source_changed","memory_accepted","scope_purged"]),targetKey:z.string().min(1),revisionId:z.string().min(1),
}).strict();

type IndexJobRow = {
  slug:string; owner_id:string; scope_key:string; scope:unknown; collection_key:string;
  kind:string; target_key:string; target_revision:string; lease_owner:string; lease_epoch:number|string;
  reserved_lease_epoch:number|null; reserved_work_digest:string|null; reserved_collection_key:string|null;
  reserved_current:boolean|null; reserved_revision:string|null; reserved_content_hash:string|null;
  reserved_compiler_version:string|null; reserved_projection_digest:string|null;
  reserved_chunk_ids:unknown; reserved_invalidated_revision_ids:unknown;
};
function leaseFromRow(row: IndexJobRow): MemoryJobLease {
  const scope = MemoryScopeSchema.safeParse(row.scope);
  if (!scope.success || scopeKey(scope.data) !== row.scope_key || scope.data.ownerId !== row.owner_id) return fail("MEMORY_JOB_SCOPE_INVALID");
  const parsed = MemoryJobLeaseSchema.safeParse({
    id:row.slug,scope:scope.data,worker:row.lease_owner,epoch:Number(row.lease_epoch),kind:row.kind,
    targetKey:row.target_key,revisionId:row.target_revision,
  });
  if (!parsed.success) return fail("MEMORY_JOB_INVALID");
  return parsed.data;
}
function assertLeaseMatches(lease: MemoryJobLease, row: IndexJobRow): void {
  const parsed = MemoryJobLeaseSchema.safeParse(lease);
  if (!parsed.success) return fail("MEMORY_JOB_INACTIVE");
  const persisted = leaseFromRow(row);
  if (parsed.data.id !== persisted.id || parsed.data.worker !== persisted.worker || parsed.data.epoch !== persisted.epoch
    || parsed.data.kind !== persisted.kind || parsed.data.targetKey !== persisted.targetKey
    || parsed.data.revisionId !== persisted.revisionId || scopeKey(parsed.data.scope) !== scopeKey(persisted.scope)) {
    fail("MEMORY_JOB_INACTIVE");
  }
}
function previewText(value: string, maxChars: number): { value: string; truncated: boolean } {
  let result = ""; let count = 0;
  for (const char of value) {
    if (count === maxChars) return {value:result,truncated:true};
    result += char; count++;
  }
  return {value,truncated:false};
}
function previewEvidence(item: MemoryEvidence): MemoryReadEvidence {
  if (item.type === "source") {
    const preview = previewText(item.sourceRef,256);
    return preview.truncated ? {...item,sourceRef:preview.value,referenceTruncated:true} : item;
  }
  const preview = previewText(item.logicalKey,256);
  return preview.truncated ? {...item,logicalKey:preview.value,referenceTruncated:true} : item;
}
function evidencePage(evidence: MemoryEvidence[], offset: number, limit: number) {
  const items = evidence.slice(offset,offset+limit).map(previewEvidence);
  const nextOffset = offset+items.length < evidence.length ? offset+items.length : null;
  return {items,count:evidence.length,nextOffset};
}
function evidencePageOffset(offset: number | undefined): number {
  const value = offset ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) return fail("MEMORY_READ_INVALID_OPTIONS");
  return value;
}

/** Trusted-host PG repository. Author scope only; role/time/branch inheritance is not enabled here. */
export class AgentMemoryStore {
  constructor(readonly pool: Pool) {}

  static async hasRevisionStorage(pool: Pool): Promise<boolean> {
    const { rows } = await pool.query<{ available: boolean }>(
      "SELECT to_regclass('agent_memory_revisions') IS NOT NULL AS available",
    );
    return rows[0]?.available === true;
  }

  private async transaction<T>(action: (db: PoolClient) => Promise<T>, readOnly = false,
    options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<T> {
    if (!options) {
      const db = await this.pool.connect();
      try {
        await db.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
        const result = await action(db); await db.query("COMMIT"); return result;
      } catch (error) { await db.query("ROLLBACK"); throw error; }
      finally { db.release(); }
    }
    const timeoutMs = options.timeoutMs ?? 1200;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    signal.throwIfAborted();
    let client: PoolClient | undefined;
    let released = false;
    const release = (destroy = false) => { if (client && !released) { released = true; client.release(destroy); } };
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      abort = () => { release(true); reject(signal.reason ?? new Error("MEMORY_OPERATION_TIMEOUT")); };
      signal.addEventListener("abort", abort, { once: true });
    });
    const work = (async () => {
      const acquired = await this.pool.connect();
      // A pool waiter cannot be cancelled by pg; return its eventual client immediately.
      if (signal.aborted) { acquired.release(); signal.throwIfAborted(); }
      client = acquired;
      try {
        await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
        await client.query("SELECT set_config('statement_timeout',$1,true),set_config('lock_timeout',$2,true)", [String(timeoutMs), String(Math.min(timeoutMs,500))]);
        signal.throwIfAborted();
        const result = await action(client);
        signal.throwIfAborted();
        await client.query("COMMIT");
        return result;
      } catch (error) { if (!released) await client.query("ROLLBACK"); throw error; }
      finally { release(); }
    })();
    try { return await Promise.race([work, stopped]); }
    finally { signal.removeEventListener("abort", abort); }
  }

  /** Replay only a matching durable command, before a caller checks a now-stale view. */
  async readCommandReceipt(scope: MemoryScope, operation: "propose" | "accept", raw: MemoryProposal | MemoryAcceptance,
    options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<MemoryCandidate | MemoryDecision | null> {
    const input = operation === "propose" ? MemoryProposalSchema.parse(raw) : MemoryAcceptanceSchema.parse(raw);
    return this.transaction(async db => {
      if (scope.domain === "book") {
        const live = await db.query("SELECT 1 FROM book WHERE slug=$1 AND owner_user_id=$2", [scope.domainId,scope.ownerId]);
        if (!live.rowCount) fail("MEMORY_SCOPE_NOT_FOUND");
      }
      const previous = await db.query("SELECT request_hash,receipt FROM agent_memory_events WHERE owner_id=$1 AND scope_key=$2 AND command_key=$3", [scope.ownerId,scopeKey(scope),input.commandKey]);
      if (!previous.rows[0]) return null;
      if (previous.rows[0].request_hash !== digest({operation,input})) fail("MEMORY_IDEMPOTENCY_CONFLICT");
      return previous.rows[0].receipt;
    }, true, options);
  }

  private async command<T>(db: PoolClient, scope: MemoryScope, key: string, operation: string, input: unknown,
    action: () => Promise<{ receipt: T; action: string; pre?: string | null; post?: string | null; audit?: MemoryAudit }>): Promise<T> {
    const sk = scopeKey(scope); const requestHash = digest({ operation, input });
    await this.lockBook(db,scope);
    // Only serialize the same command, never lock a whole book while a model is running.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [digest([sk,key])]);
    const previous = await db.query("SELECT request_hash,receipt FROM agent_memory_events WHERE owner_id=$1 AND scope_key=$2 AND command_key=$3", [scope.ownerId,sk,key]);
    if (previous.rows[0]) {
      if (previous.rows[0].request_hash !== requestHash) fail("MEMORY_IDEMPOTENCY_CONFLICT");
      return previous.rows[0].receipt as T;
    }
    const result = await action();
    await db.query(`INSERT INTO agent_memory_events(slug,owner_id,scope_key,command_key,request_hash,action,receipt,pre_revision,post_revision,audit)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[randomUUID(),scope.ownerId,sk,key,requestHash,result.action,JSON.stringify(result.receipt),result.pre??null,result.post??null,
      result.audit??{actorId:"memory-store",reason:operation,policyVersion:"memory-m1-v1"}]);
    return result.receipt;
  }

  private async lockBook(db: PoolClient, scope: MemoryScope): Promise<void> {
    if (scope.domain !== "book") return;
    // Shared by memory writes/jobs and the original book deletion transaction.
    const live = await db.query("SELECT 1 FROM book WHERE slug=$1 AND owner_user_id=$2 FOR SHARE",[scope.domainId,scope.ownerId]);
    if (!live.rowCount) fail("MEMORY_SCOPE_NOT_FOUND");
  }

  private async ensureIndexScope(db: PoolClient, rawScope: MemoryScope): Promise<string> {
    const scope = MemoryScopeSchema.parse(rawScope); const sk = scopeKey(scope);
    await db.query(`INSERT INTO agent_memory_index_scopes(owner_id,scope_key,scope,collection_key)
      VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,scope_key) DO NOTHING`,
    [scope.ownerId,sk,scope,newCollectionKey()]);
    const found = await db.query<{ scope: unknown; collection_key: string }>(`SELECT scope,collection_key
      FROM agent_memory_index_scopes WHERE owner_id=$1 AND scope_key=$2 FOR UPDATE`,[scope.ownerId,sk]);
    const row = found.rows[0];
    if (!row || digest(MemoryScopeSchema.parse(row.scope)) !== sk || !row.collection_key) fail("MEMORY_INDEX_SCOPE_INVALID");
    return row.collection_key;
  }

  private async job(db: PoolClient, scope: MemoryScope, kind: MemoryJobLease["kind"], key: string, revision: string) {
    const parsedScope = MemoryScopeSchema.parse(scope); const sk = scopeKey(parsedScope);
    const collection = await this.ensureIndexScope(db,parsedScope);
    await db.query(`INSERT INTO agent_memory_jobs(slug,owner_id,scope_key,scope,collection_key,kind,target_key,target_revision)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
    [randomUUID(),parsedScope.ownerId,sk,parsedScope,collection,kind,key,revision]);
  }

  async recordSource(scope: MemoryScope, input: SourceWrite): Promise<MemorySource> {
    return this.transaction(db => this.recordSourceInTransaction(db,scope,input));
  }

  /** Caller owns BEGIN/COMMIT; save its original business pointer on this same client. */
  async recordSourceInTransaction(db: PoolClient, scope: MemoryScope, raw: SourceWrite, options: { deferIndex?: boolean } = {}): Promise<MemorySource> {
    const input = SourceWriteSchema.parse(raw); const sk = scopeKey(scope);
    return this.command(db,scope,input.commandKey,"source",input,async () => {
      await db.query(`INSERT INTO agent_memory_sources(slug,owner_id,scope_key,source_ref,scope) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(owner_id,scope_key,source_ref) DO NOTHING`,[randomUUID(),scope.ownerId,sk,input.sourceRef,MemoryScopeSchema.parse(scope)]);
      await db.query("SELECT 1 FROM agent_memory_sources WHERE owner_id=$1 AND scope_key=$2 AND source_ref=$3 FOR UPDATE",[scope.ownerId,sk,input.sourceRef]);
      const current = await this.source(db,scope,input.sourceRef);
      if (current && current.contentHash === input.contentHash && current.contentRef === input.contentRef) return {receipt:current,action:"source_unchanged",pre:current.revisionId,post:current.revisionId,audit:input.audit};
      const revisionId = randomUUID();
      await db.query(`INSERT INTO agent_memory_source_revisions(slug,owner_id,scope_key,source_ref,content_hash,content_ref)
        VALUES($1,$2,$3,$4,$5,$6)`,[revisionId,scope.ownerId,sk,input.sourceRef,input.contentHash,input.contentRef]);
      await db.query("UPDATE agent_memory_sources SET head_revision=$4,updated_at=now() WHERE owner_id=$1 AND scope_key=$2 AND source_ref=$3",[scope.ownerId,sk,input.sourceRef,revisionId]);
      if (!options.deferIndex) await this.job(db,scope,"source_changed",input.sourceRef,revisionId);
      return { receipt:{sourceRef:input.sourceRef,revisionId,contentHash:input.contentHash,contentRef:input.contentRef,deleted:input.contentHash===null},action:"source_changed",pre:current?.revisionId??null,post:revisionId,audit:input.audit };
    });
  }

  /** Repair deferred or missed index notifications from durable authority heads, off the save path. */
  async reconcileSourceJobs(limit = 100): Promise<number> {
    const pending = await this.pool.query<{ scope: MemoryScope; source_ref: string; head_revision: string }>(`
      SELECT s.scope,s.source_ref,s.head_revision FROM agent_memory_sources s
      WHERE s.head_revision IS NOT NULL
        AND (s.scope->>'domain'<>'book' OR EXISTS (
          SELECT 1 FROM book b WHERE b.slug=s.scope->>'domainId' AND b.owner_user_id=s.owner_id))
        AND NOT EXISTS (SELECT 1 FROM agent_memory_jobs j WHERE j.owner_id=s.owner_id
          AND j.scope_key=s.scope_key AND j.kind='source_changed'
          AND j.target_key=s.source_ref AND j.target_revision=s.head_revision)
      ORDER BY s.updated_at LIMIT $1`, [limit]);
    for (const row of pending.rows) {
      await this.transaction(async db => {
        await this.lockBook(db, row.scope);
        await this.job(db, row.scope, "source_changed", row.source_ref, row.head_revision);
      });
    }
    return pending.rows.length;
  }

  private async source(db: Pool | PoolClient, scope: MemoryScope, ref: string): Promise<MemorySource | null> {
    const found = await db.query(`SELECT r.* FROM agent_memory_sources h JOIN agent_memory_source_revisions r ON r.slug=h.head_revision
      WHERE h.owner_id=$1 AND h.scope_key=$2 AND h.source_ref=$3
      AND ($4<>'book' OR EXISTS(SELECT 1 FROM book WHERE slug=$5 AND owner_user_id=$1))`,[scope.ownerId,scopeKey(scope),ref,scope.domain,scope.domainId]);
    const r = found.rows[0];
    return r ? {sourceRef:r.source_ref,revisionId:r.slug,contentHash:r.content_hash,contentRef:r.content_ref,deleted:r.content_hash===null} : null;
  }
  async readSource(scope: MemoryScope, ref: string, db: Pool | PoolClient = this.pool): Promise<MemorySource | null> { return readableSource(scope,ref) ? this.source(db,scope,ref) : null; }

  async listSources(scope: MemoryScope, db: Pool | PoolClient = this.pool, sourcePrefix?: string): Promise<MemorySource[]> {
    const found = await db.query(`SELECT r.* FROM agent_memory_sources h JOIN agent_memory_source_revisions r ON r.slug=h.head_revision
      WHERE h.owner_id=$1 AND h.scope_key=$2
      AND ($3<>'book' OR EXISTS(SELECT 1 FROM book WHERE slug=$4 AND owner_user_id=$1))
      AND ($5::text IS NULL OR starts_with(h.source_ref,$5)) ORDER BY h.source_ref`,
    [scope.ownerId,scopeKey(scope),scope.domain,scope.domainId,sourcePrefix??null]);
    return found.rows.filter(r => readableSource(scope, r.source_ref)).map(r=>({sourceRef:r.source_ref,revisionId:r.slug,contentHash:r.content_hash,contentRef:r.content_ref,deleted:r.content_hash===null}));
  }

  async listScopes(ownerId: string, filter: {domain?:MemoryScope["domain"];domainId?:string} = {}, db: Pool | PoolClient = this.pool): Promise<MemoryScope[]> {
    const found = await db.query(`SELECT DISTINCT scope FROM (
      SELECT scope FROM agent_memory_sources WHERE owner_id=$1 UNION SELECT scope FROM agent_memory_items WHERE owner_id=$1
    ) scopes WHERE ($2::text IS NULL OR scope->>'domain'=$2) AND ($3::text IS NULL OR scope->>'domainId'=$3) ORDER BY scope`,[ownerId,filter.domain??null,filter.domainId??null]);
    return found.rows.map(r=>MemoryScopeSchema.parse(r.scope));
  }

  /** 源表本体的 source_ref 清单（行在即路径在：无修订的墓碑占位行也算）。
   *  与 listSources 的区别：那是以 head_revision 为准，无修订行会掉出结果。 */
  async listSourceRefs(scope: MemoryScope, db: Pool | PoolClient = this.pool): Promise<string[]> {
    // 按 scope JSON 字段过滤而不是 scope_key 摘要：历史数据/外部写入行的 scope_key 可能
    // 不是本包口径的摘要（如墓碑占位行），行在即路径在的语义以 JSON 字段为准。
    const found = await db.query<{ source_ref: string }>(
      `SELECT source_ref FROM agent_memory_sources WHERE owner_id=$1
        AND scope->>'domain'=$2 AND scope->>'domainId'=$3 AND scope->>'branchKey'=$4 ORDER BY source_ref`,
      [scope.ownerId, scope.domain, scope.domainId, scope.branchKey],
    );
    return found.rows.map(r => r.source_ref);
  }

  /** 哪些 owner 在某 domain/domainId 下持有记忆（级联删除前枚举 scope 用，治理 P1-2 收口）。 */
  async listScopeOwners(domain: MemoryScope["domain"], domainId: string, db: Pool | PoolClient = this.pool): Promise<string[]> {
    const found = await db.query<{ owner_id: string }>(`SELECT DISTINCT owner_id FROM agent_memory_sources
      WHERE scope->>'domain'=$1 AND scope->>'domainId'=$2
      UNION SELECT DISTINCT owner_id FROM agent_memory_items WHERE scope->>'domain'=$1 AND scope->>'domainId'=$2`, [domain, domainId]);
    return found.rows.map(r => r.owner_id);
  }

  /** Only for the original authorized owner-data deletion, inside its transaction. */
  async purgeScopeInTransaction(db: PoolClient, scope: MemoryScope): Promise<void> {
    const parsedScope = MemoryScopeSchema.parse(scope);
    const sk = scopeKey(parsedScope);
    const args = [parsedScope.ownerId,sk];
    const generation = await db.query<{ collection_key: string }>(`DELETE FROM agent_memory_index_scopes
      WHERE owner_id=$1 AND scope_key=$2 RETURNING collection_key`,args);
    const purgedCollectionKey = generation.rows[0]?.collection_key ?? newCollectionKey();
    await db.query("UPDATE agent_memory_items SET accepted_revision=NULL WHERE owner_id=$1 AND scope_key=$2",args);
    // Fixed table names, in dependency order. This is not a model-callable purge tool.
    await db.query("DELETE FROM agent_memory_index_projections WHERE owner_id=$1 AND scope_key=$2",args);
    for (const table of ["agent_memory_access","agent_memory_evidence","agent_memory_revisions","agent_memory_items",
      "agent_memory_sources","agent_memory_source_revisions","agent_memory_jobs","agent_memory_events"]) {
      await db.query(`DELETE FROM ${table} WHERE owner_id=$1 AND scope_key=$2`,args);
    }
    // The durable tombstone intentionally contains scope metadata only. It must
    // survive deletion so a worker can fence the external collection afterward.
    await db.query(`INSERT INTO agent_memory_jobs(slug,owner_id,scope_key,scope,collection_key,kind,target_key,target_revision)
      VALUES($1,$2,$3,$4,$5,'scope_purged','__scope__',$6)
      ON CONFLICT(owner_id,scope_key,kind,target_key,target_revision) DO UPDATE SET
        execution_host=EXCLUDED.execution_host,scope=EXCLUDED.scope,collection_key=EXCLUDED.collection_key,status='queued',lease_owner=NULL,lease_expires_at=NULL,
        retry_at=clock_timestamp(),last_error=NULL,lease_epoch=agent_memory_jobs.lease_epoch+1,
        reserved_lease_epoch=NULL,reserved_work_digest=NULL,reserved_collection_key=NULL,
        reserved_current=NULL,reserved_revision=NULL,reserved_content_hash=NULL,
        reserved_compiler_version=NULL,reserved_projection_digest=NULL,reserved_chunk_ids=NULL,
        reserved_invalidated_revision_ids=NULL,applied_revision=NULL,projection_digest=NULL,
        projection_chunk_ids=NULL,applied_lease_epoch=NULL,applied_receipt=NULL,applied_at=NULL`,
    [randomUUID(),parsedScope.ownerId,sk,parsedScope,purgedCollectionKey,purgedCollectionKey]);
  }

  private async evidence(db: PoolClient, scope: MemoryScope, revisionId: string): Promise<MemoryEvidence[]> {
    const found = await db.query(`SELECT * FROM agent_memory_evidence WHERE owner_id=$1 AND scope_key=$2 AND revision_id=$3 ORDER BY kind,target_key`,[scope.ownerId,scopeKey(scope),revisionId]);
    return found.rows.map(r => r.kind === "source"
      ? {type:"source",sourceRef:r.target_key,revisionId:r.target_revision,contentHash:r.content_hash}
      : {type:"memory",logicalKey:r.target_key,revisionId:r.target_revision});
  }

  async propose(scope: MemoryScope, raw: MemoryProposal, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<MemoryCandidate> {
    const input = MemoryProposalSchema.parse(raw); const sk = scopeKey(scope);
    return this.transaction(db => this.command(db,scope,input.commandKey,"propose",input,async () => {
      const closure = new Map<string,MemoryEvidence>();
      const add = (e: MemoryEvidence) => {
        const key = e.type === "source" ? `source:${e.sourceRef}` : `memory:${e.logicalKey}`;
        if (e.type === "memory" && e.logicalKey === input.logicalKey) fail("MEMORY_DEPENDENCY_CYCLE");
        const previous = closure.get(key);
        if (previous && digest(previous) !== digest(e)) fail("MEMORY_EVIDENCE_CONFLICT");
        closure.set(key,e);
      };
      for (const e of input.evidence) {
        if (e.type === "source") {
          const found = await db.query(`SELECT 1 FROM agent_memory_source_revisions WHERE owner_id=$1 AND scope_key=$2
            AND source_ref=$3 AND slug=$4 AND content_hash=$5`,[scope.ownerId,sk,e.sourceRef,e.revisionId,e.contentHash]);
          if (!found.rowCount) fail("MEMORY_EVIDENCE_NOT_FOUND");
        } else {
          const found = await db.query(`SELECT 1 FROM agent_memory_items WHERE owner_id=$1 AND scope_key=$2
            AND logical_key=$3 AND accepted_revision=$4`,[scope.ownerId,sk,e.logicalKey,e.revisionId]);
          if (!found.rowCount) fail("MEMORY_EVIDENCE_NOT_FOUND");
          for (const dependency of await this.evidence(db,scope,e.revisionId)) add(dependency);
        }
        add(e);
      }
      await db.query(`INSERT INTO agent_memory_items(slug,owner_id,scope_key,logical_key,scope) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(owner_id,scope_key,logical_key) DO NOTHING`,[randomUUID(),scope.ownerId,sk,input.logicalKey,MemoryScopeSchema.parse(scope)]);
      const item = await db.query("SELECT slug FROM agent_memory_items WHERE owner_id=$1 AND scope_key=$2 AND logical_key=$3",[scope.ownerId,sk,input.logicalKey]);
      const revisionId = randomUUID();
      await db.query(`INSERT INTO agent_memory_revisions(slug,owner_id,scope_key,item_id,kind,content,content_hash,expected_revision)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[revisionId,scope.ownerId,sk,item.rows[0].slug,input.kind,input.content,textHash(input.content),input.expectedRevision]);
      for (const e of closure.values()) await db.query(`INSERT INTO agent_memory_evidence(owner_id,scope_key,revision_id,kind,target_key,target_revision,content_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,[scope.ownerId,sk,revisionId,e.type,e.type === "source" ? e.sourceRef : e.logicalKey,e.revisionId,e.type === "source" ? e.contentHash : null]);
      return {receipt:{revisionId,logicalKey:input.logicalKey,status:"proposed" as const},action:"proposed",pre:input.expectedRevision,post:revisionId,audit:input.audit};
    }), false, options);
  }

  private async fresh(db: PoolClient, scope: MemoryScope, evidence: MemoryEvidence[]): Promise<boolean> {
    for (const e of evidence) {
      if (e.type === "source") {
        const current = await this.source(db,scope,e.sourceRef);
        if (!current || current.deleted || current.revisionId !== e.revisionId || current.contentHash !== e.contentHash) return false;
      } else {
        const found = await db.query("SELECT 1 FROM agent_memory_items WHERE owner_id=$1 AND scope_key=$2 AND logical_key=$3 AND accepted_revision=$4",[scope.ownerId,scopeKey(scope),e.logicalKey,e.revisionId]);
        if (!found.rowCount) return false;
      }
    }
    return true;
  }

  /** Called after the original host's acceptance policy; never exposes a model-controlled bypass. */
  async accept(scope: MemoryScope, raw: MemoryAcceptance, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<MemoryDecision> {
    const input = MemoryAcceptanceSchema.parse(raw); const sk = scopeKey(scope);
    return this.transaction(db => this.command(db,scope,input.commandKey,"accept",input,async () => {
      const found = await db.query<RevisionRow>(`SELECT r.*,i.logical_key FROM agent_memory_revisions r
        JOIN agent_memory_items i ON i.slug=r.item_id WHERE r.owner_id=$1 AND r.scope_key=$2 AND r.slug=$3`,[scope.ownerId,sk,input.revisionId]);
      const r = found.rows[0]; if (!r) return fail("MEMORY_NOT_FOUND");
      const evidence = await this.evidence(db,scope,r.slug);
      const keys = [r.logical_key,...evidence.filter(e=>e.type === "memory").map(e=>e.logicalKey)];
      // All accepts lock items then sources in a deterministic order; source saves lock sources only.
      const heads = await db.query("SELECT logical_key,accepted_revision FROM agent_memory_items WHERE owner_id=$1 AND scope_key=$2 AND logical_key=ANY($3) ORDER BY logical_key FOR UPDATE",[scope.ownerId,sk,keys]);
      await db.query("SELECT 1 FROM agent_memory_sources WHERE owner_id=$1 AND scope_key=$2 AND source_ref=ANY($3) ORDER BY source_ref FOR UPDATE",[scope.ownerId,sk,evidence.filter(e=>e.type === "source").map(e=>e.sourceRef)]);
      const current = heads.rows.find(h=>h.logical_key === r.logical_key)?.accepted_revision;
      let status: MemoryDecision["status"];
      if (current !== r.expected_revision) status = "conflict";
      else if (!await this.fresh(db,scope,evidence)) status = "stale";
      else {
        status = "accepted";
        await db.query("UPDATE agent_memory_items SET accepted_revision=$4,lock_version=lock_version+1 WHERE owner_id=$1 AND scope_key=$2 AND logical_key=$3",[scope.ownerId,sk,r.logical_key,r.slug]);
        await db.query("INSERT INTO agent_memory_access(owner_id,scope_key,revision_id,audience) VALUES($1,$2,$3,'author')",[scope.ownerId,sk,r.slug]);
        // Skip vector embedding outbox for machine-only Soul configuration JSON blobs (never searched via semantic retrieval).
        const isConfigBlob = r.logical_key.startsWith("soul:") && r.logical_key.endsWith(":configuration");
        if (!isConfigBlob) await this.job(db,scope,"memory_accepted",r.logical_key,r.slug);
      }
      return {receipt:{revisionId:r.slug,logicalKey:r.logical_key,status},action:status,pre:current,post:status==='accepted'?r.slug:current,audit:input.audit};
    }), false, options);
  }

  async snapshot(scope: MemoryScope, logicalKeys: readonly string[]): Promise<MemorySnapshot> {
    const sk = scopeKey(scope); const keys = [...new Set(logicalKeys)].sort();
    return this.transaction(async db => {
      const found = await db.query<RevisionRow>(`SELECT r.*,i.logical_key FROM agent_memory_items i
        JOIN agent_memory_revisions r ON r.slug=i.accepted_revision
        JOIN agent_memory_access a ON a.owner_id=i.owner_id AND a.scope_key=i.scope_key AND a.revision_id=r.slug AND a.audience='author'
        WHERE i.owner_id=$1 AND i.scope_key=$2 AND i.logical_key=ANY($3)
        AND ($4<>'book' OR EXISTS(SELECT 1 FROM book WHERE slug=$5 AND owner_user_id=$1)) ORDER BY i.logical_key`,[scope.ownerId,sk,keys,scope.domain,scope.domainId]);
      const memories: AcceptedMemory[] = []; const staleKeys: string[] = [];
      for (const r of found.rows) {
        const evidence = await this.evidence(db,scope,r.slug);
        if (!readableEvidence(scope, evidence) || !await this.fresh(db,scope,evidence)) { staleKeys.push(r.logical_key); continue; }
        memories.push({revisionId:r.slug,logicalKey:r.logical_key,kind:r.kind,content:r.content,contentHash:r.content_hash,evidence});
      }
      const missingKeys = keys.filter(k=>!found.rows.some(r=>r.logical_key===k));
      const snapshot = {scope:MemoryScopeSchema.parse(scope),memories,staleKeys,missingKeys};
      return {...snapshot,digest:digest(snapshot)};
    },true);
  }

  /** The actual accepted head, even when its source is currently stale. This does not grant its content. */
  async headRevision(scope: MemoryScope, logicalKey: string): Promise<string | null> {
    return this.transaction(async db => {
      await this.assertReadScope(db, scope, false);
      const args = [scope.ownerId, scopeKey(scope)];
      const item = await db.query<{ accepted_revision: string | null }>(
        "SELECT accepted_revision FROM agent_memory_items WHERE owner_id=$1 AND scope_key=$2 AND logical_key=$3", [...args, logicalKey]);
      const revisionId = item.rows[0]?.accepted_revision;
      if (!revisionId) return null;
      const access = await db.query("SELECT 1 FROM agent_memory_access WHERE owner_id=$1 AND scope_key=$2 AND revision_id=$3 AND audience='author'",
        [...args, revisionId]);
      return access.rowCount ? revisionId : null;
    }, true);
  }

  /** Accepted revisions for one logical item, including prior heads; proposals are not growth history. */
  async history(scope: MemoryScope, logicalKey: string): Promise<Array<{ revisionId: string; content: string; createdAt: string }>> {
    return this.transaction(async db => {
      await this.assertReadScope(db, scope, false);
      const args = [scope.ownerId, scopeKey(scope)];
      const item = await db.query<{ slug: string }>("SELECT slug FROM agent_memory_items WHERE owner_id=$1 AND scope_key=$2 AND logical_key=$3", [...args, logicalKey]);
      if (!item.rows[0]) return [];
      const revisions = await db.query<{ revisionId: string; content: string; createdAt: string }>(
        `SELECT slug AS "revisionId",content,created_at::text AS "createdAt" FROM agent_memory_revisions
         WHERE owner_id=$1 AND scope_key=$2 AND item_id=$3 ORDER BY id DESC`, [...args, item.rows[0].slug]);
      const access = await db.query<{ revision_id: string }>(`SELECT revision_id FROM agent_memory_access
        WHERE owner_id=$1 AND scope_key=$2 AND audience='author' AND revision_id=ANY($3::text[])`,
      [...args, revisions.rows.map(row => row.revisionId)]);
      const accepted = new Set(access.rows.map(row => row.revision_id));
      if (scope.domain === "book" && scope.branchKey === "theater") {
        const evidence = await this.readEvidenceBatch(db, scope, [...accepted]);
        for (const [id, chain] of evidence) if (!readableEvidence(scope, chain)) accepted.delete(id);
      }
      return revisions.rows.filter(row => accepted.has(row.revisionId));
    }, true);
  }

  /** Accepted, source-backed history for exact keys and their colon-delimited children, in revision order. */
  async readRevisionSeries(scope: MemoryScope, keys: readonly string[]) {
    return this.transaction(async db => {
      await this.assertReadScope(db, scope, false);
      const args = [scope.ownerId, scopeKey(scope)];
      const items = await db.query<{slug: string; series: string}>(`SELECT i.slug, series
        FROM unnest($3::text[]) series JOIN agent_memory_items i
          ON (i.logical_key=series OR starts_with(i.logical_key,series || ':'))
        WHERE i.owner_id=$1 AND i.scope_key=$2`, [...args, [...new Set(keys)]]);
      const series = new Map(items.rows.map(item => [item.slug, item.series]));
      if (!series.size) return [];
      const revisions = await db.query<{slug: string; item_id: string; content: string}>(`SELECT slug,item_id,content
        FROM agent_memory_revisions WHERE owner_id=$1 AND scope_key=$2 AND item_id=ANY($3::text[]) ORDER BY id`,
        [...args, [...series.keys()]]);
      const ids = revisions.rows.map(row => row.slug);
      const access = await db.query<{revision_id: string}>(`SELECT revision_id FROM agent_memory_access
        WHERE owner_id=$1 AND scope_key=$2 AND audience='author' AND revision_id=ANY($3::text[])`, [...args, ids]);
      const accepted = new Set(access.rows.map(row => row.revision_id));
      const state = await this.readEvidenceState(db, scope, [...accepted], []);
      return revisions.rows.filter(row => accepted.has(row.slug) && this.readEvidenceCurrent(state.byRevision.get(row.slug) ?? [], state))
        .map(row => ({ key: series.get(row.item_id)!, content: row.content }));
    }, true);
  }

  /** Monotonic revision metadata for external query projections; memory SQL stays in its owning module. */
  async acceptedRevisionOrder(scope: MemoryScope, revisionId: string): Promise<string> {
    return this.transaction(async db => {
      await this.assertReadScope(db, scope, false);
      const args = [scope.ownerId, scopeKey(scope), revisionId];
      const access = await db.query("SELECT revision_id FROM agent_memory_access WHERE owner_id=$1 AND scope_key=$2 AND revision_id=$3 AND audience='author'", args);
      if (!access.rowCount) return fail("MEMORY_NOT_FOUND");
      const revision = await db.query<{ id: string }>("SELECT id::text FROM agent_memory_revisions WHERE owner_id=$1 AND scope_key=$2 AND slug=$3", args);
      return revision.rows[0]?.id ?? fail("MEMORY_NOT_FOUND");
    }, true);
  }

  private async assertReadScope(db: PoolClient, scope: MemoryScope, stale: boolean): Promise<void> {
    if (scope.domain !== "book") return;
    const live = await db.query("SELECT 1 FROM book WHERE slug=$1 AND owner_user_id=$2",[scope.domainId,scope.ownerId]);
    if (!live.rowCount) fail(stale ? "MEMORY_READ_SNAPSHOT_STALE" : "MEMORY_SCOPE_NOT_FOUND");
  }

  private async readAcceptedEntries(db: PoolClient, scope: MemoryScope, logicalKeys?: string[]): Promise<ReadAcceptedRow[]> {
    if (logicalKeys && !logicalKeys.length) return [];
    const found = logicalKeys
      ? await db.query<ReadAcceptedRow>(`SELECT i.logical_key,i.accepted_revision AS revision_id,r.content_hash FROM agent_memory_items i
          JOIN agent_memory_revisions r ON r.slug=i.accepted_revision
          JOIN agent_memory_access a ON a.owner_id=i.owner_id AND a.scope_key=i.scope_key AND a.revision_id=r.slug AND a.audience='author'
          WHERE i.owner_id=$1 AND i.scope_key=$2 AND i.logical_key=ANY($3) ORDER BY i.logical_key`,
        [scope.ownerId,scopeKey(scope),logicalKeys])
      : await db.query<ReadAcceptedRow>(`SELECT i.logical_key,i.accepted_revision AS revision_id,r.content_hash FROM agent_memory_items i
          JOIN agent_memory_revisions r ON r.slug=i.accepted_revision
          JOIN agent_memory_access a ON a.owner_id=i.owner_id AND a.scope_key=i.scope_key AND a.revision_id=r.slug AND a.audience='author'
          WHERE i.owner_id=$1 AND i.scope_key=$2 ORDER BY i.logical_key`,[scope.ownerId,scopeKey(scope)]);
    return found.rows;
  }

  private async readEvidenceBatch(db: PoolClient, scope: MemoryScope, revisionIds: string[]): Promise<Map<string,MemoryEvidence[]>> {
    const byRevision = new Map(revisionIds.map(revisionId=>[revisionId,[] as MemoryEvidence[]]));
    if (!revisionIds.length) return byRevision;
    const found = await db.query(`SELECT revision_id,kind,target_key,target_revision,content_hash FROM agent_memory_evidence
      WHERE owner_id=$1 AND scope_key=$2 AND revision_id=ANY($3) ORDER BY revision_id,kind,target_key`,
    [scope.ownerId,scopeKey(scope),revisionIds]);
    for (const row of found.rows) {
      const evidence = row.kind === "source"
        ? {type:"source" as const,sourceRef:row.target_key,revisionId:row.target_revision,contentHash:row.content_hash}
        : {type:"memory" as const,logicalKey:row.target_key,revisionId:row.target_revision};
      byRevision.get(row.revision_id)?.push(evidence);
    }
    return byRevision;
  }

  private async readSourceHeads(db: PoolClient, scope: MemoryScope, sourceRefs: string[]): Promise<Map<string,ReadSourceHead>> {
    if (!sourceRefs.length) return new Map();
    const found = await db.query(`SELECT h.source_ref,r.slug AS revision_id,r.content_hash FROM agent_memory_sources h
      JOIN agent_memory_source_revisions r ON r.slug=h.head_revision
      WHERE h.owner_id=$1 AND h.scope_key=$2 AND h.source_ref=ANY($3)`,[scope.ownerId,scopeKey(scope),sourceRefs]);
    return new Map(found.rows.filter(row => readableSource(scope, row.source_ref)).map(row=>[row.source_ref,{revisionId:row.revision_id,contentHash:row.content_hash}]));
  }

  private async readMemoryHeads(db: PoolClient, scope: MemoryScope, logicalKeys: string[]): Promise<Map<string,ReadMemoryHead>> {
    if (!logicalKeys.length) return new Map();
    const found = await db.query(`SELECT i.logical_key,i.accepted_revision AS revision_id,(a.revision_id IS NOT NULL) AS author_visible
      FROM agent_memory_items i LEFT JOIN agent_memory_access a
        ON a.owner_id=i.owner_id AND a.scope_key=i.scope_key AND a.revision_id=i.accepted_revision AND a.audience='author'
      WHERE i.owner_id=$1 AND i.scope_key=$2 AND i.logical_key=ANY($3)`,[scope.ownerId,scopeKey(scope),logicalKeys]);
    return new Map(found.rows.map(row=>[row.logical_key,{revisionId:row.revision_id,authorVisible:row.author_visible}]));
  }

  private async readEvidenceState(db: PoolClient, scope: MemoryScope, revisionIds: string[], grants: SourceEvidence[]): Promise<ReadEvidenceState> {
    const byRevision = await this.readEvidenceBatch(db,scope,revisionIds);
    const evidence = [...byRevision.values()].flat();
    const sourceRefs = [...new Set([...grants.map(item=>item.sourceRef),...evidence.filter(item=>item.type==="source").map(item=>item.sourceRef)])].sort();
    const memoryKeys = [...new Set(evidence.filter(item=>item.type==="memory").map(item=>item.logicalKey))].sort();
    const sources = await this.readSourceHeads(db,scope,sourceRefs);
    const memories = await this.readMemoryHeads(db,scope,memoryKeys);
    return {byRevision,sources,memories};
  }

  private readEvidenceCurrent(evidence: MemoryEvidence[], state: ReadEvidenceState): boolean {
    return evidence.every(item=> {
      if (item.type === "source") {
        const current = state.sources.get(item.sourceRef);
        return !!current && current.contentHash !== null && current.revisionId === item.revisionId && current.contentHash === item.contentHash;
      }
      const current = state.memories.get(item.logicalKey);
      return !!current && current.authorVisible && current.revisionId === item.revisionId;
    });
  }

  private assertReadSourcesCurrent(sources: SourceEvidence[], heads: Map<string,ReadSourceHead>, error: string): void {
    for (const grant of sources) {
      const current = heads.get(grant.sourceRef);
      if (!current || current.contentHash === null || current.revisionId !== grant.revisionId || current.contentHash !== grant.contentHash) fail(error);
    }
  }

  private evidenceWithinSources(evidence: MemoryEvidence[], sources: SourceEvidence[]): boolean {
    const grants = new Map(sources.map(source => [source.sourceRef, source]));
    return evidence.every(item => item.type !== "source" || (() => {
      const grant = grants.get(item.sourceRef);
      return !!grant && grant.revisionId === item.revisionId && grant.contentHash === item.contentHash;
    })());
  }

  private async validateReadSnapshotInTransaction(db: PoolClient, snapshot: MemoryReadSnapshot): Promise<ReadEvidenceState> {
    const { scope, sources, entries } = snapshot;
    await this.assertReadScope(db,scope,true);
    const accepted = await this.readAcceptedEntries(db,scope,entries.map(entry=>entry.logicalKey));
    if (accepted.length !== entries.length) fail("MEMORY_READ_SNAPSHOT_STALE");
    const currentByKey = new Map(accepted.map(row=>[row.logical_key,row]));
    if (entries.some(entry=> {
      const row = currentByKey.get(entry.logicalKey);
      return !row || row.revision_id !== entry.revisionId || row.content_hash !== entry.contentHash;
    })) fail("MEMORY_READ_SNAPSHOT_STALE");
    const state = await this.readEvidenceState(db,scope,entries.map(entry=>entry.revisionId),sources);
    this.assertReadSourcesCurrent(sources,state.sources,"MEMORY_READ_SNAPSHOT_STALE");
    for (const entry of entries) {
      const evidence = state.byRevision.get(entry.revisionId) ?? [];
      if (!this.evidenceWithinSources(evidence,sources) || !this.readEvidenceCurrent(evidence,state)) fail("MEMORY_READ_SNAPSHOT_STALE");
    }
    return state;
  }

  /** Freeze only accepted revision metadata within the exact source grants from the trusted host. */
  async freezeRead(rawScope: MemoryScope, rawSources: SourceEvidence[], logicalKeys?: readonly string[]): Promise<MemoryReadSnapshot> {
    let scope: MemoryScope; let sources: SourceEvidence[];
    try { scope = MemoryScopeSchema.parse(rawScope); }
    catch { return fail("MEMORY_SCOPE_INVALID"); }
    const parsedSources = z.array(SourceEvidenceSchema).safeParse(rawSources);
    if (!parsedSources.success) return fail("MEMORY_READ_SOURCE_INVALID");
    sources = [...parsedSources.data].sort(sourceOrder);
    if (sources.some((source, index) => index > 0 && sources[index - 1]!.sourceRef === source.sourceRef)) {
      return fail("MEMORY_READ_SOURCE_INVALID");
    }
    return this.transaction(async db => {
      await this.assertReadScope(db,scope,false);
      const entries: MemoryReadSnapshot["entries"] = [];
      if (!sources.length) {
        return {schemaVersion:1 as const,scope,sources,entries,digest:digest({schemaVersion:1 as const,scope,sources,entries})};
      }
      const accepted = await this.readAcceptedEntries(db,scope,logicalKeys ? [...new Set(logicalKeys)] : undefined);
      const state = await this.readEvidenceState(db,scope,accepted.map(row=>row.revision_id),sources);
      this.assertReadSourcesCurrent(sources,state.sources,"MEMORY_READ_SOURCE_STALE");
      for (const row of accepted) {
        const evidence = state.byRevision.get(row.revision_id) ?? [];
        if (!this.evidenceWithinSources(evidence,sources) || !this.readEvidenceCurrent(evidence,state)) continue;
        entries.push({logicalKey:row.logical_key,revisionId:row.revision_id,contentHash:row.content_hash});
      }
      entries.sort(entryOrder);
      const body = {schemaVersion:1 as const,scope,sources,entries};
      return {...body,digest:digest(body)};
    },true);
  }

  async assertReadSnapshot(rawSnapshot: MemoryReadSnapshot): Promise<void> {
    const snapshot = parseReadSnapshot(rawSnapshot);
    await this.transaction(async db => { await this.validateReadSnapshotInTransaction(db,snapshot); },true);
  }

  async listReadProjections(rawSnapshot: MemoryReadSnapshot): Promise<MemoryReadProjections> {
    const snapshot=parseReadSnapshot(rawSnapshot); const sk=scopeKey(snapshot.scope);
    return this.transaction(async db=>{
      await this.validateReadSnapshotInTransaction(db,snapshot);
      const generation=await db.query<{collection_key:string}>(`SELECT collection_key FROM agent_memory_index_scopes
        WHERE owner_id=$1 AND scope_key=$2`,[snapshot.scope.ownerId,sk]);
      const collection=generation.rows[0]?.collection_key ?? `skoob-memory-empty-${sk}`;
      if(!snapshot.entries.length) return {collectionKey:collection,projections:[]};
      const entriesByRevision=new Map(snapshot.entries.map(entry=>[entry.revisionId,entry]));
      const found=await db.query<{revision_id:string;content_hash:string;digest:string;chunk_ids:unknown}>(
        `SELECT p.revision_id,p.content_hash,p.digest,p.chunk_ids FROM agent_memory_index_projections p
         JOIN agent_memory_index_scopes s ON s.owner_id=p.owner_id AND s.scope_key=p.scope_key
           AND s.collection_key=p.collection_key
         WHERE p.owner_id=$1 AND p.scope_key=$2 AND p.collection_key=$3 AND p.status='indexed'
           AND p.compiler_version=$4 AND p.applied_lease_epoch=p.lease_epoch
           AND p.revision_id=ANY($5) ORDER BY p.revision_id`,
        [snapshot.scope.ownerId,sk,collection,MEMORY_PROJECTION_COMPILER_VERSION,snapshot.entries.map(entry=>entry.revisionId)]);
      const projections:MemoryReadProjections["projections"]=[];
      for(const row of found.rows){
        const entry=entriesByRevision.get(row.revision_id);
        if(!entry || entry.contentHash!==row.content_hash) continue;
        const ids=Array.isArray(row.chunk_ids)?row.chunk_ids:z.array(z.string()).safeParse(row.chunk_ids).data;
        if(!ids || ids.some(id=>typeof id!=="string") || new Set(ids).size!==ids.length) continue;
        projections.push({revisionId:row.revision_id,digest:row.digest,chunkIds:ids as string[]});
      }
      return {collectionKey:collection,projections};
    },true);
  }

  async requestReadReindex(rawSnapshot: MemoryReadSnapshot): Promise<void> {
    const snapshot=parseReadSnapshot(rawSnapshot); const sk=scopeKey(snapshot.scope);
    await this.transaction(async db=>{
      await this.validateReadSnapshotInTransaction(db,snapshot);
      const generation=await db.query<{collection_key:string}>(`SELECT collection_key FROM agent_memory_index_scopes
        WHERE owner_id=$1 AND scope_key=$2`,[snapshot.scope.ownerId,sk]);
      const collection=generation.rows[0]?.collection_key;
      if(!collection && snapshot.entries.length) return fail("MEMORY_INDEX_SCOPE_NOT_FOUND");
      if(!collection) return;
      for(const entry of snapshot.entries){
        await db.query(`UPDATE agent_memory_index_projections SET status='invalidated',updated_at=clock_timestamp()
          WHERE owner_id=$1 AND scope_key=$2 AND collection_key=$3 AND revision_id=$4`,
        [snapshot.scope.ownerId,sk,collection,entry.revisionId]);
        await db.query(`UPDATE agent_memory_jobs SET status='queued',retry_at=clock_timestamp(),last_error=NULL,
          applied_revision=NULL,projection_digest=NULL,projection_chunk_ids=NULL,applied_lease_epoch=NULL,
          applied_receipt=NULL,applied_at=NULL,reserved_lease_epoch=NULL,reserved_work_digest=NULL,
          reserved_collection_key=NULL,reserved_current=NULL,reserved_revision=NULL,reserved_content_hash=NULL,
          reserved_compiler_version=NULL,reserved_projection_digest=NULL,reserved_chunk_ids=NULL,
          reserved_invalidated_revision_ids=NULL
          WHERE owner_id=$1 AND scope_key=$2 AND collection_key=$3 AND kind='memory_accepted'
            AND target_key=$4 AND target_revision=$5 AND status IN ('applied','failed','superseded')`,
        [snapshot.scope.ownerId,sk,collection,entry.logicalKey,entry.revisionId]);
      }
    });
  }

  async rankedRead(rawSnapshot: MemoryReadSnapshot, rawRevisionIds: readonly string[], options?: {offset?:number;limit?:number}): Promise<MemoryReadSearchResult> {
    const snapshot=parseReadSnapshot(rawSnapshot);
    if(!Array.isArray(rawRevisionIds) || rawRevisionIds.length>100) return fail("MEMORY_READ_INVALID_OPTIONS");
    const parsedIds=z.array(z.string().uuid()).safeParse(rawRevisionIds);
    if(!parsedIds.success) return fail("MEMORY_READ_INVALID_OPTIONS");
    const ordered=[...new Set(parsedIds.data)];
    const entriesByRevision=new Map(snapshot.entries.map(entry=>[entry.revisionId,entry]));
    if(ordered.some(revisionId=>!entriesByRevision.has(revisionId))) return fail("MEMORY_READ_OUT_OF_SCOPE");
    const {offset,limit}=readPage(options,10,20);
    return this.transaction(async db=>{
      const state=await this.validateReadSnapshotInTransaction(db,snapshot);
      const pageIds=ordered.slice(offset,offset+limit);
      if(!pageIds.length) return {snapshotDigest:snapshot.digest,items:[],nextOffset:null};
      const found=await db.query<RevisionRow&{revision_id:string}>(`SELECT x.revision_id,r.slug,i.logical_key,r.kind,r.content,r.content_hash,r.expected_revision,r.created_at
        FROM unnest($3::text[]) WITH ORDINALITY AS x(revision_id,ord)
        JOIN agent_memory_items i ON i.owner_id=$1 AND i.scope_key=$2 AND i.accepted_revision=x.revision_id
        JOIN agent_memory_revisions r ON r.slug=x.revision_id AND r.item_id=i.slug
        ORDER BY x.ord`,[snapshot.scope.ownerId,scopeKey(snapshot.scope),pageIds]);
      if(found.rows.length!==pageIds.length) return fail("MEMORY_READ_SNAPSHOT_STALE");
      const items:MemoryReadSearchResult["items"]=[];
      for(const row of found.rows){
        const entry=entriesByRevision.get(row.slug);
        if(!entry || row.content_hash!==entry.contentHash) return fail("MEMORY_READ_SNAPSHOT_STALE");
        const keyPreview=previewText(row.logical_key,160);
        const evidence=evidencePage(state.byRevision.get(row.slug)??[],0,2);
        items.push({logicalKey:keyPreview.value,...(keyPreview.truncated?{logicalKeyTruncated:true as const}:{}),
          revisionId:row.slug,kind:row.kind,...(row.created_at ? {createdAt:new Date(row.created_at).toISOString()} : {}),brief:row.content.slice(0,160),contentHash:row.content_hash,
          evidence:evidence.items,evidenceCount:evidence.count,evidenceNextOffset:evidence.nextOffset});
      }
      const next=offset+items.length<ordered.length?offset+items.length:null;
      return {snapshotDigest:snapshot.digest,items,nextOffset:next};
    },true);
  }

  async searchRead(rawSnapshot: MemoryReadSnapshot, rawQuery: string, options?: { offset?: number; limit?: number }): Promise<MemoryReadSearchResult> {
    const snapshot = parseReadSnapshot(rawSnapshot);
    if (typeof rawQuery !== "string") return fail("MEMORY_READ_INVALID_QUERY");
    const query = rawQuery.trim();
    if (query.length > 200) return fail("MEMORY_READ_INVALID_QUERY");
    const { offset, limit } = readPage(options,10,20);
    return this.transaction(async db => {
      const state = await this.validateReadSnapshotInTransaction(db,snapshot);
      if (!snapshot.entries.length) return {snapshotDigest:snapshot.digest,items:[],nextOffset:null};
      const found = await db.query<RevisionRow>(`SELECT r.*,i.logical_key FROM agent_memory_items i
        JOIN agent_memory_revisions r ON r.slug=i.accepted_revision
        WHERE i.owner_id=$1 AND i.scope_key=$2 AND i.logical_key=ANY($3) AND r.slug=ANY($4)
        AND ($5='' OR strpos(r.content,$5)>0)
        ORDER BY CASE WHEN $5='' THEN r.created_at END DESC,i.logical_key ASC LIMIT $6 OFFSET $7`,
      [snapshot.scope.ownerId,scopeKey(snapshot.scope),snapshot.entries.map(entry=>entry.logicalKey),snapshot.entries.map(entry=>entry.revisionId),query,limit+1,offset]);
      const hasMore = found.rows.length > limit; const rows = found.rows.slice(0,limit);
      const items: MemoryReadSearchResult["items"] = [];
      for (const row of rows) {
        const matchAt = query ? row.content.indexOf(query) : 0;
        const start = query && matchAt > 48 ? matchAt - 48 : 0;
        const keyPreview = previewText(row.logical_key,160);
        const evidence = evidencePage(state.byRevision.get(row.slug) ?? [],0,2);
        items.push({logicalKey:keyPreview.value,...(keyPreview.truncated ? {logicalKeyTruncated:true as const} : {}),revisionId:row.slug,kind:row.kind,...(row.created_at ? {createdAt:new Date(row.created_at).toISOString()} : {}),
          brief:row.content.slice(start,start+160),contentHash:row.content_hash,evidence:evidence.items,
          evidenceCount:evidence.count,evidenceNextOffset:evidence.nextOffset});
      }
      return {snapshotDigest:snapshot.digest,items,nextOffset:hasMore ? offset+limit : null};
    },true);
  }

  async readDetail(rawSnapshot: MemoryReadSnapshot, revisionId: string, options?: { offset?: number; limit?: number; evidenceOffset?: number }, transactionOptions?: { signal?: AbortSignal; timeoutMs?: number }): Promise<MemoryReadDetail> {
    const snapshot = parseReadSnapshot(rawSnapshot);
    const { offset, limit } = readPage(options,12000,12000);
    const evidenceOffset = evidencePageOffset(options?.evidenceOffset);
    return this.transaction(async db => {
      const state = await this.validateReadSnapshotInTransaction(db,snapshot);
      const entry = snapshot.entries.find(candidate => candidate.revisionId === revisionId);
      if (!entry) return fail("MEMORY_READ_OUT_OF_SCOPE");
      const found = await db.query<RevisionRow>(`SELECT r.*,i.logical_key FROM agent_memory_items i
        JOIN agent_memory_revisions r ON r.slug=i.accepted_revision
        WHERE i.owner_id=$1 AND i.scope_key=$2 AND i.logical_key=$3 AND r.slug=$4 AND r.content_hash=$5`,
      [snapshot.scope.ownerId,scopeKey(snapshot.scope),entry.logicalKey,entry.revisionId,entry.contentHash]);
      const row = found.rows[0];
      if (!row) fail("MEMORY_READ_SNAPSHOT_STALE");
      const evidence = state.byRevision.get(row.slug) ?? [];
      const evidenceResult = evidencePage(evidence,evidenceOffset,5);
      const keyPreview = previewText(row.logical_key,160);
      const totalChars = row.content.length; const nextOffset = offset+limit < totalChars ? offset+limit : null;
      return {snapshotDigest:snapshot.digest,logicalKey:keyPreview.value,...(keyPreview.truncated ? {logicalKeyTruncated:true as const} : {}),
        revisionId:row.slug,kind:row.kind,contentHash:row.content_hash,evidence:evidenceResult.items,evidenceCount:evidenceResult.count,
        evidenceOffset,evidenceNextOffset:evidenceResult.nextOffset,content:row.content.slice(offset,offset+limit),offset,nextOffset,totalChars};
    },true,transactionOptions);
  }

  /** Batched variant of readDetail: validates the frozen snapshot once in a single transaction instead of N transactions. */
  async readDetails(rawSnapshot: MemoryReadSnapshot, revisionIds: readonly string[], options?: { limit?: number }, transactionOptions?: { signal?: AbortSignal; timeoutMs?: number }): Promise<MemoryReadDetail[]> {
    const snapshot = parseReadSnapshot(rawSnapshot);
    const unique = [...new Set(revisionIds)].filter(Boolean);
    if (!unique.length) return [];
    const limit = Math.min(Math.max(options?.limit ?? 12000, 1), 12000);
    return this.transaction(async db => {
      const state = await this.validateReadSnapshotInTransaction(db, snapshot);
      const entries = unique.map(id => snapshot.entries.find(candidate => candidate.revisionId === id)).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
      if (!entries.length) return [];
      const found = await db.query<RevisionRow>(`SELECT r.*,i.logical_key FROM agent_memory_items i
        JOIN agent_memory_revisions r ON r.slug=i.accepted_revision
        WHERE i.owner_id=$1 AND i.scope_key=$2 AND i.logical_key=ANY($3) AND r.slug=ANY($4)`,
      [snapshot.scope.ownerId, scopeKey(snapshot.scope), entries.map(entry => entry.logicalKey), entries.map(entry => entry.revisionId)]);
      const byRevision = new Map(found.rows.map(row => [row.slug, row]));
      const results: MemoryReadDetail[] = [];
      for (const entry of entries) {
        const row = byRevision.get(entry.revisionId);
        if (!row || row.content_hash !== entry.contentHash) continue;
        const evidence = state.byRevision.get(row.slug) ?? [];
        const evidenceResult = evidencePage(evidence, 0, 5);
        const keyPreview = previewText(row.logical_key, 160);
        const totalChars = row.content.length;
        results.push({
          snapshotDigest: snapshot.digest,
          logicalKey: keyPreview.value,
          ...(keyPreview.truncated ? { logicalKeyTruncated: true as const } : {}),
          revisionId: row.slug,
          kind: row.kind,
          contentHash: row.content_hash,
          evidence: evidenceResult.items,
          evidenceCount: evidenceResult.count,
          evidenceOffset: 0,
          evidenceNextOffset: evidenceResult.nextOffset,
          content: row.content.slice(0, limit),
          offset: 0,
          nextOffset: limit < totalChars ? limit : null,
          totalChars,
        });
      }
      return results;
    }, true, transactionOptions);
  }

  async claimJob(scope: MemoryScope, worker: string): Promise<MemoryJobLease | null> {
    z.string().min(1).parse(worker);
    const found = await this.pool.query(`UPDATE agent_memory_jobs j SET status='leased',lease_owner=$3,lease_epoch=j.lease_epoch+1,
      lease_expires_at=clock_timestamp()+interval '60 seconds' WHERE id=(SELECT id FROM agent_memory_jobs
      WHERE owner_id=$1 AND scope_key=$2 AND kind IN ('source_changed','memory_accepted')
        AND ((status='queued' AND retry_at<=clock_timestamp()) OR (status='leased' AND lease_expires_at<clock_timestamp()))
      ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING j.*`,[scope.ownerId,scopeKey(scope),worker]);
    const r = found.rows[0];
    return r ? leaseFromRow(r as IndexJobRow) : null;
  }

  private async activeIndexJob(db: PoolClient, lease: MemoryJobLease): Promise<IndexJobRow> {
    const found = await db.query<IndexJobRow>(`SELECT * FROM agent_memory_jobs WHERE slug=$1 AND owner_id=$2 AND scope_key=$3
      AND status='leased' AND lease_owner=$4 AND lease_epoch=$5 AND lease_expires_at>clock_timestamp() FOR UPDATE`,
    [lease.id,lease.scope.ownerId,scopeKey(lease.scope),lease.worker,lease.epoch]);
    const row = found.rows[0]; if (!row) return fail("MEMORY_JOB_INACTIVE");
    assertLeaseMatches(lease,row);
    return row;
  }

  async claimNextIndexJob(worker: string): Promise<MemoryJobLease | null> {
    z.string().min(1).parse(worker);
    const found = await this.pool.query<IndexJobRow>(`WITH next AS (
      SELECT slug FROM agent_memory_jobs WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND scope IS NOT NULL AND collection_key IS NOT NULL
        AND ((status='queued' AND retry_at<=clock_timestamp()) OR (status='leased' AND lease_expires_at<clock_timestamp()))
      ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE agent_memory_jobs j SET status='leased',lease_owner=$1,lease_epoch=j.lease_epoch+1,
      lease_expires_at=clock_timestamp()+interval '60 seconds',reserved_lease_epoch=NULL,
      reserved_work_digest=NULL,reserved_collection_key=NULL,reserved_current=NULL,reserved_revision=NULL,
      reserved_content_hash=NULL,reserved_compiler_version=NULL,reserved_projection_digest=NULL,
      reserved_chunk_ids=NULL,reserved_invalidated_revision_ids=NULL
      FROM next WHERE j.slug=next.slug RETURNING j.*`,[worker]);
    const row = found.rows[0]; return row ? leaseFromRow(row) : null;
  }

  async renewIndexJob(lease: MemoryJobLease): Promise<MemoryJobLease> {
    const parsed = MemoryJobLeaseSchema.safeParse(lease);
    if (!parsed.success) return fail("MEMORY_JOB_INACTIVE");
    return this.transaction(async db => {
      if (parsed.data.kind !== "scope_purged") await this.lockBook(db,parsed.data.scope);
      const row = await this.activeIndexJob(db,parsed.data);
      const renewed = await db.query<IndexJobRow>(`UPDATE agent_memory_jobs SET lease_expires_at=clock_timestamp()+interval '60 seconds'
        WHERE slug=$1 AND status='leased' AND lease_owner=$2 AND lease_epoch=$3 AND lease_expires_at>clock_timestamp()
        RETURNING *`,[row.slug,parsed.data.worker,parsed.data.epoch]);
      if (!renewed.rows[0]) return fail("MEMORY_JOB_INACTIVE");
      return leaseFromRow(renewed.rows[0]);
    });
  }

  private async invalidatedRevisionIds(db: PoolClient, scope: MemoryScope, collection: string): Promise<string[]> {
    const found = await db.query<{ revision_id:string }>(`SELECT p.revision_id
      FROM agent_memory_index_projections p
      WHERE p.owner_id=$1 AND p.scope_key=$2 AND p.collection_key=$3 AND p.status IN ('reserved','indexed')
        AND NOT EXISTS (
          SELECT 1 FROM agent_memory_items i
          JOIN agent_memory_revisions r ON r.slug=i.accepted_revision
          JOIN agent_memory_access a ON a.owner_id=i.owner_id AND a.scope_key=i.scope_key
            AND a.revision_id=i.accepted_revision AND a.audience='author'
          WHERE i.owner_id=p.owner_id AND i.scope_key=p.scope_key AND i.accepted_revision=p.revision_id
            AND r.content_hash=p.content_hash
            AND NOT EXISTS (
              SELECT 1 FROM agent_memory_evidence e
              WHERE e.owner_id=p.owner_id AND e.scope_key=p.scope_key AND e.revision_id=p.revision_id AND e.kind='source'
                AND NOT EXISTS (
                  SELECT 1 FROM agent_memory_sources h JOIN agent_memory_source_revisions sr ON sr.slug=h.head_revision
                  WHERE h.owner_id=e.owner_id AND h.scope_key=e.scope_key AND h.source_ref=e.target_key
                    AND h.head_revision=e.target_revision AND sr.content_hash=e.content_hash AND sr.content_hash IS NOT NULL
                )
            )
            AND NOT EXISTS (
              SELECT 1 FROM agent_memory_evidence e
              WHERE e.owner_id=p.owner_id AND e.scope_key=p.scope_key AND e.revision_id=p.revision_id AND e.kind='memory'
                AND NOT EXISTS (
                  SELECT 1 FROM agent_memory_items target JOIN agent_memory_access target_access
                    ON target_access.owner_id=target.owner_id AND target_access.scope_key=target.scope_key
                      AND target_access.revision_id=target.accepted_revision AND target_access.audience='author'
                  WHERE target.owner_id=e.owner_id AND target.scope_key=e.scope_key
                    AND target.logical_key=e.target_key AND target.accepted_revision=e.target_revision
                )
            )
        )
      ORDER BY p.revision_id`,[scope.ownerId,scopeKey(scope),collection]);
    return found.rows.map(row=>row.revision_id);
  }

  private async compileAcceptedJobProjection(db: PoolClient, lease: MemoryJobLease, collection: string): Promise<{
    current:boolean; projection?:MemoryIndexProjection;
  }> {
    const found = await db.query<{ logical_key:string; revision_id:string; content:string; content_hash:string; accepted_revision:string|null }>(
      `SELECT i.logical_key,i.accepted_revision,r.slug AS revision_id,r.content,r.content_hash
       FROM agent_memory_items i JOIN agent_memory_revisions r ON r.slug=$4 AND r.item_id=i.slug
       WHERE i.owner_id=$1 AND i.scope_key=$2 AND i.logical_key=$3`,
      [lease.scope.ownerId,scopeKey(lease.scope),lease.targetKey,lease.revisionId]);
    const row=found.rows[0]; if(!row) return {current:false};
    const evidence=await this.evidence(db,lease.scope,row.revision_id);
    const keys=[lease.targetKey,...evidence.filter(e=>e.type==="memory").map(e=>e.logicalKey)].sort();
    await db.query(`SELECT logical_key FROM agent_memory_items WHERE owner_id=$1 AND scope_key=$2 AND logical_key=ANY($3)
      ORDER BY logical_key FOR UPDATE`,[lease.scope.ownerId,scopeKey(lease.scope),keys]);
    const refs=evidence.filter((item):item is Extract<MemoryEvidence,{type:"source"}>=>item.type==="source").map(item=>item.sourceRef).sort();
    await db.query(`SELECT source_ref FROM agent_memory_sources WHERE owner_id=$1 AND scope_key=$2 AND source_ref=ANY($3)
      ORDER BY source_ref FOR UPDATE`,[lease.scope.ownerId,scopeKey(lease.scope),refs]);
    const evidenceRevisions=[lease.revisionId,...evidence.filter((item): item is Extract<MemoryEvidence,{type:"memory"}> => item.type==="memory").map(item=>item.revisionId)].sort();
    await db.query(`SELECT revision_id FROM agent_memory_access WHERE owner_id=$1 AND scope_key=$2
      AND revision_id=ANY($3) AND audience='author' ORDER BY revision_id FOR SHARE`,
    [lease.scope.ownerId,scopeKey(lease.scope),evidenceRevisions]);
    const targetAccessible=await db.query(`SELECT 1 FROM agent_memory_access WHERE owner_id=$1 AND scope_key=$2
      AND revision_id=$3 AND audience='author'`,[lease.scope.ownerId,scopeKey(lease.scope),lease.revisionId]);
    const currentHead=await db.query<{accepted_revision:string|null}>(`SELECT accepted_revision FROM agent_memory_items
      WHERE owner_id=$1 AND scope_key=$2 AND logical_key=$3`,[lease.scope.ownerId,scopeKey(lease.scope),lease.targetKey]);
    const evidenceState=await this.readEvidenceState(db,lease.scope,[lease.revisionId],[]);
    const current=currentHead.rows[0]?.accepted_revision===lease.revisionId && targetAccessible.rowCount===1
      && this.readEvidenceCurrent(evidence,evidenceState);
    if(!current) return {current:false};
    if(textHash(row.content)!==row.content_hash) return fail("MEMORY_REVISION_HASH_MISMATCH");
    return {current:true,projection:compileMemoryProjection({collectionKey:collection,revisionId:row.revision_id,
      logicalKey:row.logical_key,content:row.content,contentHash:row.content_hash})};
  }

  async prepareIndexJob(lease: MemoryJobLease): Promise<MemoryIndexJobWork> {
    const parsed=MemoryJobLeaseSchema.safeParse(lease);
    if(!parsed.success) return fail("MEMORY_JOB_INACTIVE");
    return this.transaction(async db=>{
      if(parsed.data.kind!=="scope_purged") await this.lockBook(db,parsed.data.scope);
      const row=await this.activeIndexJob(db,parsed.data);
      const collection=row.collection_key;
      let current=false;
      let projection:MemoryIndexProjection|undefined;
      let invalidations:string[]=[];
      if(parsed.data.kind==="scope_purged") {
        current=true;
      } else {
        const generation=await db.query<{collection_key:string}>(`SELECT collection_key FROM agent_memory_index_scopes
          WHERE owner_id=$1 AND scope_key=$2`,[parsed.data.scope.ownerId,scopeKey(parsed.data.scope)]);
        const sameGeneration=generation.rows[0]?.collection_key===collection;
        if(sameGeneration) {
          invalidations=await this.invalidatedRevisionIds(db,parsed.data.scope,collection);
          if(parsed.data.kind==="source_changed") {
            const source=await db.query<{head_revision:string|null}>(`SELECT head_revision FROM agent_memory_sources
              WHERE owner_id=$1 AND scope_key=$2 AND source_ref=$3 FOR UPDATE`,
            [parsed.data.scope.ownerId,scopeKey(parsed.data.scope),parsed.data.targetKey]);
            current=source.rows[0]?.head_revision===parsed.data.revisionId;
          } else {
            const evaluated=await this.compileAcceptedJobProjection(db,parsed.data,collection);
            current=evaluated.current; projection=evaluated.projection;
          }
        }
      }
      const rawWork={collectionKey:collection,current,invalidateRevisionIds:invalidations,...(projection?{projection}:{})};
      const parsedWork=MemoryIndexJobWorkSchema.safeParse(rawWork);
      if(!parsedWork.success) return fail("MEMORY_INDEX_WORK_INVALID");
      if(projection) {
        await db.query(`INSERT INTO agent_memory_index_projections(owner_id,scope_key,collection_key,revision_id,
          content_hash,compiler_version,digest,chunk_ids,status,lease_epoch,applied_lease_epoch,applied_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'reserved',$9,NULL,NULL)
          ON CONFLICT(owner_id,scope_key,collection_key,revision_id,compiler_version) DO UPDATE SET
            content_hash=EXCLUDED.content_hash,digest=EXCLUDED.digest,chunk_ids=EXCLUDED.chunk_ids,
            status='reserved',lease_epoch=EXCLUDED.lease_epoch,applied_lease_epoch=NULL,applied_at=NULL,updated_at=clock_timestamp()`,
        [parsed.data.scope.ownerId,scopeKey(parsed.data.scope),collection,projection.revisionId,projection.contentHash,
          projection.compilerVersion,projection.digest,JSON.stringify(projection.chunks.map(chunk=>chunk.id)),parsed.data.epoch]);
      }
      const update=await db.query(`UPDATE agent_memory_jobs SET reserved_lease_epoch=$2,reserved_work_digest=$3,
        reserved_collection_key=$4,reserved_current=$5,reserved_revision=$6,reserved_content_hash=$7,
        reserved_compiler_version=$8,reserved_projection_digest=$9,reserved_chunk_ids=$10::jsonb,
        reserved_invalidated_revision_ids=$11::jsonb
        WHERE slug=$1 AND status='leased' AND lease_owner=$12 AND lease_epoch=$2 AND lease_expires_at>clock_timestamp()`,
      [parsed.data.id,parsed.data.epoch,digest(parsedWork.data),collection,current,projection?.revisionId??parsed.data.revisionId,
        projection?.contentHash??null,projection?.compilerVersion??null,projection?.digest??null,
        JSON.stringify(projection?.chunks.map(chunk=>chunk.id)??[]),JSON.stringify(invalidations),parsed.data.worker]);
      if(!update.rowCount) return fail("MEMORY_JOB_INACTIVE");
      return parsedWork.data;
    });
  }

  async finishIndexJob(lease: MemoryJobLease, rawWork: MemoryIndexJobWork, rawReceipt: MemoryIndexJobReceipt): Promise<"applied"|"superseded"> {
    const parsedLease=MemoryJobLeaseSchema.safeParse(lease);
    const work=MemoryIndexJobWorkSchema.safeParse(rawWork);
    const receipt=MemoryIndexJobReceiptSchema.safeParse(rawReceipt);
    if(!parsedLease.success) return fail("MEMORY_JOB_INACTIVE");
    if(!work.success) return fail("MEMORY_INDEX_WORK_INVALID");
    if(!receipt.success) return fail("MEMORY_INDEX_RECEIPT_INVALID");
    const isPurge=parsedLease.data.kind==="scope_purged";
    if(digest(receipt.data.invalidatedRevisionIds)!==digest(work.data.invalidateRevisionIds)
      || receipt.data.purged!==isPurge
      || (isPurge && (work.data.projection || work.data.invalidateRevisionIds.length || !work.data.current))
      || (work.data.projection ? (!receipt.data.projection
          || receipt.data.projection.digest!==work.data.projection.digest
          || digest(receipt.data.projection.chunkIds)!==digest(work.data.projection.chunks.map(chunk=>chunk.id)))
        : receipt.data.projection!==undefined)) return fail("MEMORY_INDEX_RECEIPT_MISMATCH");
    return this.transaction(async db=>{
      if(!isPurge) await this.lockBook(db,parsedLease.data.scope);
      const row=await this.activeIndexJob(db,parsedLease.data);
      const reservedIds=Array.isArray(row.reserved_chunk_ids)?row.reserved_chunk_ids:[];
      const invalidationIds=Array.isArray(row.reserved_invalidated_revision_ids)?row.reserved_invalidated_revision_ids:[];
      if(row.reserved_lease_epoch!==parsedLease.data.epoch || row.reserved_work_digest!==digest(work.data)
        || row.reserved_collection_key!==work.data.collectionKey || row.reserved_current!==work.data.current
        || row.reserved_revision!==(work.data.projection?.revisionId??parsedLease.data.revisionId)
        || row.reserved_content_hash!==(work.data.projection?.contentHash??null)
        || row.reserved_compiler_version!==(work.data.projection?.compilerVersion??null)
        || row.reserved_projection_digest!==(work.data.projection?.digest??null)
        || digest(reservedIds)!==digest(work.data.projection?.chunks.map(chunk=>chunk.id)??[])
        || digest(invalidationIds)!==digest(work.data.invalidateRevisionIds)
        || work.data.collectionKey!==row.collection_key) return fail("MEMORY_INDEX_WORK_MISMATCH");
      if(work.data.projection) {
        const reservation=await db.query(`SELECT 1 FROM agent_memory_index_projections WHERE owner_id=$1 AND scope_key=$2
          AND collection_key=$3 AND revision_id=$4 AND compiler_version=$5 AND status='reserved'
          AND digest=$6 AND lease_epoch=$7 AND chunk_ids=$8::jsonb`,
        [parsedLease.data.scope.ownerId,scopeKey(parsedLease.data.scope),work.data.collectionKey,work.data.projection.revisionId,
          work.data.projection.compilerVersion,work.data.projection.digest,parsedLease.data.epoch,JSON.stringify(reservedIds)]);
        if(!reservation.rowCount) return fail("MEMORY_INDEX_WORK_MISMATCH");
      }
      let currentNow=false;
      if(isPurge) currentNow=true;
      else {
        const generation=await db.query<{collection_key:string}>(`SELECT collection_key FROM agent_memory_index_scopes
          WHERE owner_id=$1 AND scope_key=$2`,[parsedLease.data.scope.ownerId,scopeKey(parsedLease.data.scope)]);
        if(generation.rows[0]?.collection_key===row.collection_key) {
          if(parsedLease.data.kind==="source_changed") {
            const source=await db.query<{head_revision:string|null}>(`SELECT head_revision FROM agent_memory_sources
              WHERE owner_id=$1 AND scope_key=$2 AND source_ref=$3 FOR UPDATE`,
            [parsedLease.data.scope.ownerId,scopeKey(parsedLease.data.scope),parsedLease.data.targetKey]);
            currentNow=source.rows[0]?.head_revision===parsedLease.data.revisionId;
          } else {
            const evaluated=await this.compileAcceptedJobProjection(db,parsedLease.data,row.collection_key);
            currentNow=evaluated.current && evaluated.projection?.digest===work.data.projection?.digest;
          }
        }
      }
      if(work.data.invalidateRevisionIds.length) await db.query(`UPDATE agent_memory_index_projections SET status='invalidated',
        updated_at=clock_timestamp() WHERE owner_id=$1 AND scope_key=$2 AND collection_key=$3 AND revision_id=ANY($4)`,
      [parsedLease.data.scope.ownerId,scopeKey(parsedLease.data.scope),row.collection_key,work.data.invalidateRevisionIds]);
      const applied=currentNow && work.data.current;
      if(work.data.projection && applied) {
        const indexed=await db.query(`UPDATE agent_memory_index_projections SET status='indexed',lease_epoch=$6,
          applied_lease_epoch=$6,applied_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE owner_id=$1 AND scope_key=$2 AND collection_key=$3 AND revision_id=$4 AND compiler_version=$5
            AND status='reserved' AND digest=$7`,
        [parsedLease.data.scope.ownerId,scopeKey(parsedLease.data.scope),row.collection_key,work.data.projection.revisionId,
          work.data.projection.compilerVersion,parsedLease.data.epoch,work.data.projection.digest]);
        if(!indexed.rowCount) return fail("MEMORY_INDEX_WORK_MISMATCH");
      }
      const status=isPurge || applied?"applied":"superseded";
      const completed=await db.query(`UPDATE agent_memory_jobs SET status=$6,lease_owner=NULL,lease_expires_at=NULL,
        last_error=NULL,applied_revision=$7,projection_digest=$8,projection_chunk_ids=$9::jsonb,
        applied_lease_epoch=$5,applied_receipt=$10::jsonb,applied_at=clock_timestamp(),
        reserved_lease_epoch=NULL,reserved_work_digest=NULL,reserved_collection_key=NULL,reserved_current=NULL,
        reserved_revision=NULL,reserved_content_hash=NULL,reserved_compiler_version=NULL,reserved_projection_digest=NULL,
        reserved_chunk_ids=NULL,reserved_invalidated_revision_ids=NULL
        WHERE slug=$1 AND owner_id=$2 AND scope_key=$3 AND status='leased' AND lease_owner=$4
          AND lease_epoch=$5 AND lease_expires_at>clock_timestamp()`,
      [parsedLease.data.id,parsedLease.data.scope.ownerId,scopeKey(parsedLease.data.scope),parsedLease.data.worker,
        parsedLease.data.epoch,status,applied?(work.data.projection?.revisionId??parsedLease.data.revisionId):null,
        receipt.data.projection?.digest??null,JSON.stringify(receipt.data.projection?.chunkIds??[]),JSON.stringify(receipt.data)]);
      if(!completed.rowCount) return fail("MEMORY_JOB_INACTIVE");
      return status;
    });
  }

  async finishJob(lease: MemoryJobLease): Promise<"applied" | "superseded"> {
    return this.transaction(async db => {
      const sk = scopeKey(lease.scope);
      await this.lockBook(db,lease.scope);
      const found = await db.query(`SELECT * FROM agent_memory_jobs WHERE slug=$1 AND owner_id=$2 AND scope_key=$3
        AND status='leased' AND lease_owner=$4 AND lease_epoch=$5 AND lease_expires_at>clock_timestamp() FOR UPDATE`,[lease.id,lease.scope.ownerId,sk,lease.worker,lease.epoch]);
      const r = found.rows[0]; if (!r) return fail("MEMORY_JOB_INACTIVE");
      // Trust the persisted target, not fields echoed by a worker.
      let current: boolean;
      if (r.kind === "source_changed") {
        const head = await db.query("SELECT head_revision FROM agent_memory_sources WHERE owner_id=$1 AND scope_key=$2 AND source_ref=$3 FOR UPDATE",[lease.scope.ownerId,sk,r.target_key]);
        current = head.rows[0]?.head_revision === r.target_revision;
      } else {
        const evidence = await this.evidence(db,lease.scope,r.target_revision);
        const keys = [r.target_key,...evidence.filter(e=>e.type==='memory').map(e=>e.logicalKey)];
        const heads = await db.query("SELECT logical_key,accepted_revision FROM agent_memory_items WHERE owner_id=$1 AND scope_key=$2 AND logical_key=ANY($3) ORDER BY logical_key FOR UPDATE",[lease.scope.ownerId,sk,keys]);
        await db.query("SELECT 1 FROM agent_memory_sources WHERE owner_id=$1 AND scope_key=$2 AND source_ref=ANY($3) ORDER BY source_ref FOR UPDATE",[lease.scope.ownerId,sk,evidence.filter(e=>e.type==='source').map(e=>e.sourceRef)]);
        current = heads.rows.find(h=>h.logical_key===r.target_key)?.accepted_revision === r.target_revision && await this.fresh(db,lease.scope,evidence);
      }
      const status = current ? "applied" : "superseded";
      const updated = await db.query(`UPDATE agent_memory_jobs SET status=$2,lease_owner=NULL,lease_expires_at=NULL
        WHERE slug=$1 AND lease_expires_at>clock_timestamp()`,[lease.id,status]);
      if (!updated.rowCount) fail("MEMORY_JOB_INACTIVE");
      return status;
    });
  }

  async failJob(lease: MemoryJobLease, error: string, retryAt: Date | null): Promise<void> {
    const updated = await this.pool.query(`UPDATE agent_memory_jobs SET status=$6,last_error=$7,retry_at=COALESCE($8,retry_at),
      lease_owner=NULL,lease_expires_at=NULL WHERE slug=$1 AND owner_id=$2 AND scope_key=$3
      AND status='leased' AND lease_owner=$4 AND lease_epoch=$5 AND lease_expires_at>clock_timestamp()`,
    [lease.id,lease.scope.ownerId,scopeKey(lease.scope),lease.worker,lease.epoch,retryAt?'queued':'failed',error,retryAt]);
    if (!updated.rowCount) fail("MEMORY_JOB_INACTIVE");
  }
}
