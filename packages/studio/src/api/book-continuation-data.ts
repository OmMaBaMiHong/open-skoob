import { GENERAL_TRANSFER_TABLES, GENERAL_TRANSFER_KEYS, exportGeneralContinuation, validateGeneralContinuation, exportGeneralFiles, generalFileKey, generalDirectories, rebaseGeneralFiles, importGeneralFile } from "./general-agent/continuation.js";
import { join, basename } from "node:path";
import { RuntimeFilesSchema, exportContinuationRuntime, importContinuationRuntime, type ContinuationRuntime } from "./book-continuation-runtime.js";
import { createHash } from "node:crypto";
import { MEMORY_TRANSFER_TABLES, MEMORY_TRANSFER_ROW_KEYS, exportBookMemoryTransfer, importBookMemoryTransfer,
  memoryTransferObjects, assertMemoryTransferObjects, prepareMemoryTransferImport, type MemoryTransferTable } from "@skoob/memory";
import { z } from "zod";
import { projectWorkflow, syncWorkflowProjectionFromEvents, type PersistedWorkflowEvent } from "@skoob/core";
import {
  bookPrefix, listObjectKeys, readSourceObjectBytes, putSourceObject,
  queryStrict, requirePool, saveBook, readBook, agentUid, withBookTransferImport, listCachedSourceObjects,
} from "@skoob/core/db";
import { BookBackupSchema, exportBookBackup, replaceGraph, type BackupGraph } from "./book-cloud-backup.js";
import { readBookSourceTemplates, resolveBookTemplateIds } from "./book-source-template.js";

const Row = z.record(z.string(), z.unknown());
// Only these book-scoped tables can cross the boundary. Credentials, billing and account preferences never travel.
export const TABLES = ["book_chapter", "workflow_streams", "workflow_events", "workflow_artifact", "agent_session", "agent_session_event", "studio_task_snapshots",
  "tianyan_run", "chat_session", "chat_message", "chat_participant", "chat_read_state", "agent", "agent_book",
  ...GENERAL_TRANSFER_TABLES, ...MEMORY_TRANSFER_TABLES,
  "agent_root_budgets", "agent_budget_reservations", "agent_subtasks", "agent_subtask_events", "agent_memory_session_logicals", "agent_memory_session_bindings", "agent_memory_session_checkpoints"] as const;
export type Table = typeof TABLES[number];
type DomainTable = Exclude<Table, MemoryTransferTable>;
const WORKFLOW_TRANSFER_COLUMNS: Partial<Record<DomainTable, string>> = {
  workflow_streams: "id, workflow_id, version, owner_user_id, status, book_id, execution_fence, execution_host, next_run_at",
  workflow_events: "id, event_id, workflow_id, sequence, type, occurred_at, data_json, causation_id, correlation_id",
};
export const ROW_KEYS: Record<Table, readonly string[]> = {
  book_chapter:["book_id","number"], workflow_streams:["workflow_id"], workflow_events:["event_id"], workflow_artifact:["workflow_id","step_id","artifact_id"],
  ...GENERAL_TRANSFER_KEYS,
  agent_session:["slug"], agent_session_event:["session_id","seq"], studio_task_snapshots:["user_id","session_id"], tianyan_run:["run_id"],
  chat_session:["book_id","uid"], chat_message:["session_id","seq"], chat_participant:["session_id","agent_ref"], chat_read_state:["session_id","user_id"],
  agent:["uid"], agent_book:["agent_id","book_id"], ...MEMORY_TRANSFER_ROW_KEYS,
  agent_root_budgets:["slug"], agent_budget_reservations:["token"],
  agent_subtasks:["slug"], agent_subtask_events:["task_id","attempt","sequence"], agent_memory_session_logicals:["owner_id","logical_session_id"],
  agent_memory_session_bindings:["id"], agent_memory_session_checkpoints:["reference"],
};

const TablesSchema = z.object(Object.fromEntries(TABLES.map(t => [t, (GENERAL_TRANSFER_TABLES as readonly string[]).includes(t) ? z.array(Row).default([]) : z.array(Row)])) as { [K in Table]: z.ZodArray<typeof Row> }).strict();
const ObjectSchema = z.object({ key: z.string(), base64: z.string().optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/u) });
export const ContinuationSchema = z.object({
  schemaVersion: z.literal(1), generalStateVersion: z.literal(1).optional(), transferId: z.string().uuid(), ownerId: z.string(),
  backup: BookBackupSchema, coverKey: z.string().nullable(), memorySourceVersion: z.number().int().min(0).max(1),
  tables: TablesSchema, objects: z.array(ObjectSchema),
  templateIds: z.array(z.string()), runtime: RuntimeFilesSchema,
}).strict();
export type Continuation = z.infer<typeof ContinuationSchema>;
export const hashBytes = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const canonical = (v: unknown): string => v instanceof Date ? JSON.stringify(v.toISOString()) : Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object"
  ? `{${Object.entries(v).sort(([a],[b]) => a.localeCompare(b)).map(([k,x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}` : JSON.stringify(v);

export async function exportContinuation(bookId: string, ownerId: string, transferId: string, graph: BackupGraph | null, runtime?: ContinuationRuntime, metadataOnly = false): Promise<Continuation> {
  let book = await readBook(bookId);
  if (!book || book.ownerUserId !== ownerId) throw new Error("NOT_OWNER");
  if (!metadataOnly && book.config.tianyanGraphId && !graph) throw new Error("GRAPH_UNAVAILABLE");
  const backup = metadataOnly ? { schemaVersion: 1 as const, book: { id:bookId, config:book.config }, chapters: [], files: [], graph: null } : await exportBookBackup(bookId, graph);
  const tables = TablesSchema.parse(Object.fromEntries(TABLES.map(t => [t, []])));
  let memorySourceVersion=0;
  const db=await requirePool().connect();
  try {
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  book=await readBook(bookId,db);
  if(!book || book.ownerUserId!==ownerId)throw new Error("NOT_OWNER");
  backup.book.config=book.config;
  memorySourceVersion=(await db.query("SELECT memory_source_version FROM book WHERE slug=$1",[bookId])).rows[0].memory_source_version;
  const collect = async (table: DomainTable, where: string, params: unknown[]) => {
    tables[table] = (await db.query<Record<string,unknown>>(`SELECT ${WORKFLOW_TRANSFER_COLUMNS[table] ?? "*"} FROM ${table} WHERE ${where}`, params)).rows;
    return tables[table];
  };
  for (const t of ["book_chapter", "workflow_streams", "agent_session", "chat_session", "tianyan_run", "agent_book"] as const) await collect(t, "book_id=$1", [bookId]);
  const loop = book.config.creationLoop as { loopId?: string } | undefined;
  if (loop?.loopId && !tables.workflow_streams.some(r => r.workflow_id === loop.loopId)) throw new Error("WORKFLOW_MISSING");
  const workflowIds = tables.workflow_streams.map(r => r.workflow_id);
  for (const t of ["workflow_events", "workflow_artifact"] as const) await collect(t, "workflow_id=ANY($1::text[])", [workflowIds]);
  await exportGeneralContinuation(db,tables,ownerId,bookId);
  if(!metadataOnly && tables.agent_run.some(row=>["queued","running","cancelling"].includes(String(row.status))))throw new Error("TRANSFER_DRAINING");
  const sessions = tables.agent_session.map(r => r.slug);
  await collect("agent_session_event", "session_id=ANY($1::text[])", [sessions]);
  await collect("studio_task_snapshots", "session_id=ANY($1::text[]) AND user_id=$2", [sessions, ownerId]);
  const chats = tables.chat_session.map(r => r.id);
  for (const t of ["chat_message", "chat_participant", "chat_read_state"] as const) await collect(t, "session_id=ANY($1::bigint[])", [chats]);
  await collect("agent", "id=ANY($1::bigint[]) OR origin=$2", [tables.agent_book.map(r => r.agent_id), `book:${bookId}`]);
  Object.assign(tables, await exportBookMemoryTransfer(db, bookId, ownerId));
  await collect("agent_memory_session_logicals", "owner_id=$1 AND book_id=$2", [ownerId, bookId]);
  const logicals = tables.agent_memory_session_logicals.map(r => r.logical_session_id);
  for (const t of ["agent_memory_session_bindings", "agent_memory_session_checkpoints"] as const) await collect(t, "owner_id=$1 AND logical_session_id=ANY($2::text[])", [ownerId, logicals]);
  await collect("agent_subtasks", "owner_id=$1 AND (slug=ANY($2::text[]) OR spec->'context'->>'bookId'=$3 OR context_packet->'scope'->>'bookId'=$3)", [ownerId, tables.agent_memory_session_bindings.map(r => r.task_id), bookId]);
  // Parent receipts are needed for the task tree's foreign keys; they contain history, never live leases.
  let parents = tables.agent_subtasks.map(r => r.parent_task_slug).filter(Boolean);
  while (parents.length) {
    const more = (await db.query<Record<string,unknown>>("SELECT * FROM agent_subtasks WHERE owner_id=$1 AND slug=ANY($2::text[])", [ownerId, parents])).rows;
    const unseen = more.filter(r => !tables.agent_subtasks.some(t => t.slug === r.slug));
    tables.agent_subtasks.push(...unseen);
    parents = unseen.map(r => r.parent_task_slug).filter(Boolean);
  }
  if (!metadataOnly && (tables.agent_subtasks.some(r => ["queued", "running"].includes(String(r.status))) || tables.agent_memory_session_bindings.some(r => !r.released_at))) throw new Error("TRANSFER_DRAINING");
  await collect("agent_root_budgets", "owner_id=$1 AND slug=ANY($2::text[])", [ownerId,tables.agent_subtasks.map(r=>r.root_budget_id).filter(Boolean)]);
  await collect("agent_budget_reservations", "owner_id=$1 AND root_id=ANY($2::bigint[])", [ownerId,tables.agent_root_budgets.map(r=>r.id)]);
  if(!metadataOnly && tables.agent_budget_reservations.some(r=>r.status==="reserved"))throw new Error("TRANSFER_DRAINING");
  await collect("agent_subtask_events", "task_id=ANY($1::text[])", [tables.agent_subtasks.map(r => r.slug)]);

  await db.query("COMMIT");
  } catch(error) {await db.query("ROLLBACK");throw error;} finally {db.release();}
  const immutableHashes=new Map<string,string>();
  for(const object of memoryTransferObjects(tables,bookPrefix(bookId)))immutableHashes.set(object.key,object.sha256);
  for(const r of tables.workflow_artifact)immutableHashes.set(String(r.object_key),String(r.sha256));
  const localKeys = new Set((await listObjectKeys(bookPrefix(bookId))).map(o => o.key));
  const cachedObjects = new Map((await listCachedSourceObjects("")).map(object=>[object.key,object.sha256]));
  const keys = new Set([...localKeys,...[...cachedObjects.keys()].filter(key=>key.startsWith(bookPrefix(bookId)))]);
  for (const artifact of tables.workflow_artifact) keys.add(String(artifact.object_key));
  for (const agent of tables.agent) if (agent.cover_key) keys.add(String(agent.cover_key));
  if (book.coverKey) keys.add(book.coverKey);
  const objects: Continuation["objects"] = await exportGeneralFiles(tables,metadataOnly);
  let bytesTotal = 0;
  for (const key of keys) {
    const cachedHash=metadataOnly ? immutableHashes.get(key) ?? (!localKeys.has(key) ? cachedObjects.get(key) : null) : null;
    if(cachedHash) { objects.push({key,sha256:cachedHash});continue; }
    const bytes = await readSourceObjectBytes(key);
    if (!bytes) throw new Error("TRANSFER_OBJECT_MISSING");
    bytesTotal += bytes.byteLength;
    if (!metadataOnly && bytesTotal > 70 * 1024 * 1024) throw new Error("BACKUP_TOO_LARGE");
    objects.push({ key, ...(!metadataOnly ? { base64: Buffer.from(bytes).toString("base64") } : {}), sha256: hashBytes(bytes) });
  }
  const savedTemplates=Array.isArray(book.config.templateIds) ? book.config.templateIds.filter((id):id is string=>typeof id==="string") : [];
  const resolved = await resolveBookTemplateIds(bookId, savedTemplates);
  const templateIds = [...resolved];
  for (const binding of await readBookSourceTemplates(bookId)) {
    const [source] = binding.sourceBookAssetId ? await queryStrict<{ slug: string }>("SELECT slug FROM asset WHERE id=$1 AND type='book'", [binding.sourceBookAssetId]) : [];
    if (!source) throw new Error("SOURCE_BINDING_MISSING");
    const index = templateIds.indexOf(binding.templateSlug);
    if (index >= 0) templateIds[index] = `cloud:${source.slug}`;
  }
  return ContinuationSchema.parse({ schemaVersion: 1, generalStateVersion: 1, transferId, ownerId, backup, coverKey: book.coverKey ?? null, memorySourceVersion, tables, objects, templateIds:[...new Set(templateIds)], runtime: runtime && !metadataOnly ? await exportContinuationRuntime(runtime,ownerId,bookId,String(book.config.tianyanGraphId ?? ""),String(book.config.tianyanSimDir ?? ""),tables.tianyan_run.map(r=>String(r.run_id))) : [] });
}

/** Rename only identity fields. Story text, model choices and confirmed outputs stay byte-for-byte intact. */
export function remap(value: unknown, oldBook: string, newBook: string, graphFrom: string, graphTo: string, key = ""): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(v => remap(v, oldBook, newBook, graphFrom, graphTo, key));
  if (key === "binding" && value && typeof value === "object" && "kind" in value && value.kind === "book" && "id" in value && value.id === oldBook) return { ...value, id:newBook };
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, remap(v, oldBook, newBook, graphFrom, graphTo, k)]));
  if (["bookId", "book_id", "domainId", "domain_id"].includes(key) && value === oldBook) return newBook;
  if (["graphId", "graph_id", "tianyanGraphId"].includes(key) && value === graphFrom) return graphTo;
  if (key === "origin" && value === `book:${oldBook}`) return `book:${newBook}`;
  return value;
}

export function validateContinuation(bundle: Continuation): void {
  validateGeneralContinuation(bundle.tables,bundle.ownerId,bundle.generalStateVersion===1);
  const objects = new Map(bundle.objects.map(o => [o.key, o]));
  if (objects.size !== bundle.objects.length) throw new Error("DUPLICATE_OBJECT");
  for (const o of objects.values()) if (o.base64 !== undefined && hashBytes(Buffer.from(o.base64, "base64")) !== o.sha256) throw new Error("TRANSFER_CHECKSUM_MISMATCH");
  for (const stream of bundle.tables.workflow_streams) {
    const events = bundle.tables.workflow_events.filter(e => e.workflow_id === stream.workflow_id).sort((a,b) => Number(a.sequence)-Number(b.sequence));
    if (events.length !== Number(stream.version) || events.some((e,i) => Number(e.sequence) !== i+1)) throw new Error("TRANSFER_HISTORY_INCOMPLETE");
    const snapshot = projectWorkflow(events.map(e => ({ id: e.event_id, workflowId: e.workflow_id, sequence: e.sequence, type: e.type,
      occurredAt: e.occurred_at, data: JSON.parse(String(e.data_json)), causationId: e.causation_id, correlationId: e.correlation_id })) as PersistedWorkflowEvent[]);
    for (const step of snapshot.steps) for (const ref of step.artifacts ?? []) {
      const artifact = bundle.tables.workflow_artifact.find(a => a.workflow_id === stream.workflow_id && a.step_id === step.id && a.artifact_id === ref.id);
      if (!artifact || objects.get(String(artifact.object_key))?.sha256 !== artifact.sha256 || artifact.sha256 !== ref.sha256) throw new Error("TRANSFER_ARTIFACT_MISSING");
    }
  }
  for (const artifact of bundle.tables.workflow_artifact) if (objects.get(String(artifact.object_key))?.sha256 !== artifact.sha256) throw new Error("TRANSFER_ARTIFACT_MISSING");
  assertMemoryTransferObjects(bundle.tables,objects,bookPrefix(bundle.backup.book.id));
}

export async function importContinuation(bundle: Continuation, localBookId: string, ownerId: string, graph: BackupGraph | null, runtime?: ContinuationRuntime, options: { merge?: boolean; removed?: Partial<Record<Table,Record<string,unknown>[]>>; existingKeys?: Partial<Record<Table,Set<string>>>; dryRun?: boolean } = {}): Promise<void> {
  bundle=ContinuationSchema.parse(bundle);
  const {merge=false,removed={},existingKeys,dryRun=false}=options;
  validateContinuation(bundle);
  if (bundle.ownerId !== ownerId) throw new Error("NOT_OWNER");
  if (bundle.backup.graph && !graph) throw new Error("GRAPH_UNAVAILABLE");
  const sourceBookId = bundle.backup.book.id;
  const graphFrom = bundle.backup.graph?.graphId ?? "";
  const graphTo = graphFrom;
  const pathFrom=String(bundle.backup.book.config.tianyanSimDir ?? "");
  const pathTo=runtime && pathFrom ? join(runtime.dataDir,"tianyan-runs",basename(pathFrom)) : "";
  const rebasePaths=(value:unknown):unknown=>Array.isArray(value)?value.map(rebasePaths):value&&typeof value==="object"&&!(value instanceof Date)
    ? Object.fromEntries(Object.entries(value).map(([k,v])=>[k,["simDir","simulationDir","tianyanSimDir"].includes(k)&&v===pathFrom&&pathTo?pathTo:rebasePaths(v)])):value;
  const directories=generalDirectories(bundle.tables.agent_session);
  const tables = rebasePaths(remap(bundle.tables, sourceBookId, localBookId, graphFrom, graphTo)) as Continuation["tables"];
  if(runtime?.projectRoot)for(const table of GENERAL_TRANSFER_TABLES)tables[table]=rebaseGeneralFiles(tables[table],runtime.projectRoot,directories) as Record<string,unknown>[];
  for(const row of tables.agent_interaction_binding)if(row.resource_kind==="book"&&row.resource_id===sourceBookId)row.resource_id=localBookId;
  for(const row of tables.agent_input) {
    const payload=row.payload as Record<string,unknown>, binding=payload.binding as {kind?:string;id?:string}|undefined;
    if(binding?.kind==="book"&&binding.id===sourceBookId)binding.id=localBookId;
    row.request_hash=hashBytes(canonical(payload));
  }
  for(const row of tables.agent_tool_call)row.input_hash=hashBytes(canonical({tool:row.tool,input:row.input,sideEffect:row.side_effect,...(row.retry_safe?{replaySafe:true}:{})}));
  for(const row of tables.agent_run) { row.lease_owner=null;row.lease_until=null; if(["queued","running","cancelling"].includes(String(row.status)))row.status=row.cancel_requested?"cancelled":"interrupted"; }

  const agentUids=new Map<string,string>();
  if(sourceBookId!==localBookId)for(const row of tables.agent)if(row.origin===`book:${localBookId}`)agentUids.set(String(row.uid),agentUid(String(row.origin),String(row.name)));
  const rebaseAgents=(value:unknown,key=""):unknown=>Array.isArray(value)?value.map(v=>rebaseAgents(v,key)):value&&typeof value==="object"
    ? Object.fromEntries(Object.entries(value).map(([k,v])=>[k,rebaseAgents(v,k)]))
    : typeof value==="string"&&["uid","agentUid","agent_uid","sender_ref","agent_ref"].includes(key)?agentUids.get(value)??value:value;
  for(const table of TABLES)tables[table]=tables[table].map(row=>rebaseAgents(row) as Record<string,unknown>);
  prepareMemoryTransferImport(tables,ownerId);
  for (const event of tables.workflow_events) {
    delete event.step_id;
    event.data_json = JSON.stringify(rebasePaths(remap(JSON.parse(String(event.data_json)), sourceBookId, localBookId, graphFrom, graphTo)));
  }
  for (const stream of tables.workflow_streams) {
    stream.execution_fence = "cached";
    stream.owner_user_id = ownerId;
    for (const key of ["snapshot_json", "mode", "created_at", "current_step_id", "usage_json", "auto_resume_count", "projection_version"]) {
      delete stream[key];
    }
  }
  for (const row of tables.studio_task_snapshots) {
    const snapshot=row.snapshot as {execution?:Record<string,unknown>};
    if(snapshot.execution && ["running","processing"].includes(String(snapshot.execution.status))) {
      snapshot.execution={...snapshot.execution,status:"error",error:"云端执行已停止，请在本地继续。",completedAt:Date.now()};
      row.cancel_requested=false;
    }
  }
  for (const row of tables.agent_subtasks) { row.lease_owner = null; row.lease_expires_at = null; }
  const prefix = bookPrefix(sourceBookId);
  const allowedKeys = new Set(tables.workflow_artifact.map(r => String(r.object_key)));
  for (const a of tables.agent) if (a.cover_key) allowedKeys.add(String(a.cover_key));
  for (const o of bundle.objects) {
    if (o.base64 === undefined) continue;
    const generalKey=generalFileKey(o.key,directories);
    if(generalKey) {
      if(!runtime?.projectRoot)throw new Error("TRANSFER_RUNTIME_UNAVAILABLE");
      if(!dryRun) {
        const directory=generalKey.split("/")[1]!;
        const registered=await queryStrict(`INSERT INTO workspace_root(domain,domain_id,owner_user_id,title) VALUES('uploads',$1,$2,'智能体资料')
          ON CONFLICT(domain,domain_id) DO UPDATE SET updated_at=now() WHERE workspace_root.owner_user_id=EXCLUDED.owner_user_id RETURNING domain_id`,[directory,ownerId]);
        if(!registered.length)throw new Error("TRANSFER_AGENT_SCOPE_INVALID");
        await importGeneralFile(generalKey,Buffer.from(o.base64,"base64"),runtime.projectRoot);
      }
      continue;
    }
    if (!o.key.startsWith(prefix) && !allowedKeys.has(o.key) && o.key !== bundle.coverKey) throw new Error("TRANSFER_OBJECT_SCOPE_INVALID");
    const key = o.key.startsWith(prefix) ? bookPrefix(localBookId) + o.key.slice(prefix.length) : o.key;
    if (key.split("/").some(p => p === "..") || key.includes("\\") || key.includes("\0")) throw new Error("TRANSFER_OBJECT_SCOPE_INVALID");
    const bytes = Buffer.from(o.base64, "base64");
    if(dryRun)continue;
    const existing = await readSourceObjectBytes(key);
    if (!merge && existing && hashBytes(existing) !== o.sha256) throw new Error("TRANSFER_OBJECT_COLLISION");
    await putSourceObject(key, bytes, "application/octet-stream");
  }
  if (bundle.runtime.length && !runtime) throw new Error("TRANSFER_RUNTIME_UNAVAILABLE");
  if (runtime && !dryRun) await importContinuationRuntime(bundle.runtime,runtime,ownerId,sourceBookId,localBookId,graphFrom,graphTo);
  if (graph && bundle.backup.graph && !dryRun) await replaceGraph(graph, { ...bundle.backup.graph,
    nodes:bundle.backup.graph.nodes.map(n=>({...n,properties:{...remap(n.properties,sourceBookId,localBookId,graphFrom,graphTo) as Record<string,unknown>,
      ...(n.labels.includes("Book")&&n.properties.id===sourceBookId?{id:localBookId}:{})}})),
  }, graphTo);
  const nativeTemplates=[...bundle.templateIds];
  // Existing cloud bindings keep their canonical Skill identity on the return trip.
  for(const binding of await readBookSourceTemplates(localBookId)) {
    const [source]=binding.sourceBookAssetId?await queryStrict<{slug:string}>("SELECT slug FROM asset WHERE id=$1 AND type='book'",[binding.sourceBookAssetId]):[];
    const index=source?nativeTemplates.indexOf(`cloud:${source.slug}`):-1;
    if(index>=0)nativeTemplates[index]=binding.templateSlug;
  }
  if(!dryRun)await withBookTransferImport(localBookId, () => saveBook({ ...bundle.backup.book.config, id: localBookId,
    ...(graphTo ? { tianyanGraphId: graphTo } : {}),
    ...(runtime && bundle.backup.book.config.tianyanSimDir ? { tianyanSimDir: join(runtime.dataDir,"tianyan-runs",basename(String(bundle.backup.book.config.tianyanSimDir))) } : {}), templateIds: nativeTemplates }, ownerId));

  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    await importBookMemoryTransfer(db,tables,ownerId,{merge,removed,existingKeys});
    const chatIds = new Map<string,unknown>(); const agentIds = new Map<string,unknown>(); const budgetIds = new Map<string,unknown>();
    const agentParents:Array<{id:unknown;parent:unknown}>=[];
    const order: DomainTable[] = ["workflow_streams", "workflow_events", "workflow_artifact", "book_chapter", "agent_session", ...GENERAL_TRANSFER_TABLES, "agent_session_event", "studio_task_snapshots", "tianyan_run", "chat_session", "chat_message", "chat_participant", "chat_read_state", "agent", "agent_book", "agent_root_budgets", "agent_budget_reservations", "agent_subtasks", "agent_subtask_events", "agent_memory_session_logicals", "agent_memory_session_bindings", "agent_memory_session_checkpoints"];
    for (const table of order) {
      const returnedColumns = WORKFLOW_TRANSFER_COLUMNS[table] ?? "*";
      const metadata = (await db.query<{ column_name: string; data_type: string; is_identity: string; column_default: string | null }>(
        "SELECT column_name,data_type,is_identity,column_default FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position", [table])).rows;
      const rows = table === "agent_subtasks" ? [...tables[table]].sort((a,b) => Number(a.depth ?? 0)-Number(b.depth ?? 0)) : tables[table];
      for (const source of rows) {
        const row = { ...source };
        if(table==="agent") {
          const existing=(await db.query("SELECT id,owner_user_id,origin,name FROM agent WHERE uid=$1",[row.uid])).rows[0];
          if(existing && !merge) {
            if(existing.owner_user_id!==row.owner_user_id || existing.origin!==row.origin || existing.name!==row.name)throw new Error("TRANSFER_AGENT_COLLISION");
            agentIds.set(String(source.id),existing.id);continue;
          }
          // A source numeric parent ID must never point to an unrelated local card.
          row.parent_id=null;
        }
        if (["chat_message", "chat_participant", "chat_read_state"].includes(table)) row.session_id = chatIds.get(String(row.session_id));
        if (table === "agent_budget_reservations") row.root_id = budgetIds.get(String(row.root_id));
        if (table === "agent_book") row.agent_id = agentIds.get(String(row.agent_id));
        if(Object.keys(row).some(key=>!metadata.some(c=>c.column_name===key))) throw new Error("TRANSFER_SCHEMA_MISMATCH");
        if(metadata.some(c=>c.column_name==="id" && ["bigint","integer"].includes(c.data_type)))delete row.id;
        const columns = metadata.filter(c => Object.hasOwn(row,c.column_name) && !(c.column_name === "id" && ["bigint","integer"].includes(c.data_type))).map(c => c.column_name);
        if (!columns.length || columns.some(c => !/^[a-z_][a-z0-9_]*$/u.test(c))) throw new Error("TRANSFER_SCHEMA_MISMATCH");
        // Schema columns come from this database; JSON values remain parameters. Numeric identities are newly allocated.
        const names = columns.map(c => `"${c}"`).join(",");
        const keys=ROW_KEYS[table];
        const where=keys.map((key,i)=>`"${key}" IS NOT DISTINCT FROM $${i+1}`).join(" AND ");
        const previous=merge ? (await db.query(`SELECT ${returnedColumns} FROM ${table} WHERE ${where}`,keys.map(key=>row[key]))).rows[0] : null;
        let stored:Record<string,unknown>;
        if(previous) {
          if(existingKeys && !existingKeys[table]?.has(canonical(ROW_KEYS[table].map(key=>source[key]))))throw new Error("WORKSPACE_ID_COLLISION");
          // Immutable checkpoints are only compared; they must never be updated in place.
          if(table==="agent_memory_session_checkpoints") {
            if(previous.content_hash!==row.content_hash)throw new Error("WORKSPACE_IMMUTABLE_CONFLICT");
            stored=previous;
          } else {
            const changes=columns.filter(key=>!keys.includes(key));
            stored=changes.length ? (await db.query(`UPDATE ${table} SET (${changes.map(c=>`"${c}"`).join(",")})=(SELECT ${changes.map(c=>`"${c}"`).join(",")} FROM jsonb_populate_record(NULL::${table},$1::jsonb)) WHERE ${keys.map((key,i)=>`"${key}" IS NOT DISTINCT FROM $${i+2}`).join(" AND ")} RETURNING ${returnedColumns}`,[JSON.stringify(row),...keys.map(key=>row[key])])).rows[0] : previous;
          }
        } else stored=(await db.query(`INSERT INTO ${table} (${names}) SELECT ${names} FROM jsonb_populate_record(NULL::${table},$1::jsonb) RETURNING ${returnedColumns}`, [JSON.stringify(row)])).rows[0];
        const result={rows:[stored]};
        if (table === "chat_session") chatIds.set(String(source.id), result.rows[0].id);
        if (table === "agent_root_budgets") budgetIds.set(String(source.id),result.rows[0].id);
        if (table === "agent") { agentIds.set(String(source.id), result.rows[0].id);if(source.parent_id)agentParents.push({id:result.rows[0].id,parent:source.parent_id}); }
      }
    }
    for(const table of [...order].reverse())for(const row of removed[table] ?? []) {
      if(table==="workflow_streams")await db.query("DELETE FROM workflow_steps WHERE workflow_id IS NOT DISTINCT FROM $1",[row.workflow_id]);
      const keys=Object.hasOwn(row,"id")?["id"]:ROW_KEYS[table];
      await db.query(`DELETE FROM ${table} WHERE ${keys.map((key,i)=>`"${key}" IS NOT DISTINCT FROM $${i+1}`).join(" AND ")}`,keys.map(key=>row[key]));
    }
    for (const stream of tables.workflow_streams) {
      const history = tables.workflow_events
        .filter((e) => e.workflow_id === stream.workflow_id)
        .sort((a, b) => Number(a.sequence) - Number(b.sequence))
        .map((e) => ({
          id: String(e.event_id),
          workflowId: String(e.workflow_id),
          sequence: Number(e.sequence),
          type: e.type as PersistedWorkflowEvent["type"],
          occurredAt: String(e.occurred_at),
          data: JSON.parse(String(e.data_json)) as Readonly<Record<string, unknown>>,
          causationId: (e.causation_id as string | null) ?? null,
          correlationId: (e.correlation_id as string | null) ?? null,
        }));
      await syncWorkflowProjectionFromEvents(db, String(stream.workflow_id), history);
    }
    for(const ref of agentParents)if(agentIds.has(String(ref.parent)))await db.query("UPDATE agent SET parent_id=$2 WHERE id=$1",[ref.id,agentIds.get(String(ref.parent))]);
    if(bundle.coverKey)await db.query("UPDATE book SET cover_key=$2 WHERE slug=$1",[localBookId,bundle.coverKey.startsWith(prefix)?bookPrefix(localBookId)+bundle.coverKey.slice(prefix.length):bundle.coverKey]);
    await db.query("UPDATE book SET memory_source_version=$2,execution_transfer=execution_transfer || jsonb_build_object('dataReady',true,'version',$3::integer) WHERE slug=$1", [localBookId,bundle.memorySourceVersion,bundle.tables.workflow_streams.reduce((sum,r)=>sum+Number(r.version),0)]);
    await db.query(dryRun ? "ROLLBACK" : "COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
}
