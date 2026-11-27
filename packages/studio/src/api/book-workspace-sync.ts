import { GENERAL_TRANSFER_TABLES, generalDirectories, generalFileKey, validateGeneralContinuation } from "./general-agent/continuation.js";
import { z } from "zod";
import { normalizeMemoryTransfer, assertMemoryTransferScope } from "@skoob/memory";
import { basename } from "node:path";
import { agentUid, bookPrefix } from "@skoob/core/db";
import { canonical, hashBytes, remap, ROW_KEYS, TABLES, type Continuation, type Table } from "./book-continuation-data.js";
import { BookBackupSchema } from "./book-cloud-backup.js";
import { RuntimeFilesSchema, runtimeFileKey, type RuntimeFiles } from "./book-continuation-runtime.js";

export interface ExecutionData {graph:Continuation["backup"]["graph"];runtime:RuntimeFiles}
export function executionManifest(data:ExecutionData) {
  const graph=data.graph?{...data.graph,nodes:data.graph.nodes.map(n=>({...n,labels:[...n.labels].sort()})).sort((a,b)=>a.key.localeCompare(b.key)),edges:[...data.graph.edges].sort((a,b)=>canonical(a).localeCompare(canonical(b)))}:null;
  const graphHash=hashBytes(canonical(graph)),runtimeHashes=Object.fromEntries(data.runtime.map(f=>[runtimeFileKey(f),f.sha256]));
  return {graphHash,runtimeHashes,digest:hashBytes(canonical({graphHash,runtimeHashes}))};
}
export type ExecutionManifest=ReturnType<typeof executionManifest>;

/** Database numeric IDs and index/lease bookkeeping are not portable document identities. */
export function workspaceDocument(input: Continuation, bookId = input.backup.book.id): Continuation {
  const source=input.backup.book.id;
  const bundle=JSON.parse(JSON.stringify(remap(input,source,bookId,"",""))) as Continuation;
  for(const table of GENERAL_TRANSFER_TABLES)bundle.tables[table] ??=[];
  const generalRoots=generalDirectories(bundle.tables.agent_session);
  const portablePaths=(value:unknown):unknown=>Array.isArray(value)?value.map(portablePaths):value&&typeof value==="object"?Object.fromEntries(Object.entries(value).map(([key,v])=>[key,["simDir","simulationDir","tianyanSimDir"].includes(key)&&typeof v==="string"&&v?basename(v):portablePaths(v)])):typeof value==="string" ? generalFileKey(value,generalRoots) ?? value : value;
  bundle.backup.book.config=portablePaths(bundle.backup.book.config) as Record<string,unknown>;
  bundle.backup.book.id=bookId;
  bundle.backup.book.config.id=bookId;
  bundle.backup.book.config.templateIds=bundle.templateIds;
  delete bundle.backup.book.config.clientSync;
  bundle.backup.files=[]; bundle.backup.chapters=[]; bundle.backup.graph=null; bundle.runtime=[];
  const chats=new Map(bundle.tables.chat_session.map(r=>[String(r.id),r.uid]));
  const agents=new Map(bundle.tables.agent.map(r=>[String(r.id),r.origin===`book:${bookId}`?agentUid(`book:${bookId}`,String(r.name)):r.uid]));
  const agentRefs=new Map(bundle.tables.agent.map(r=>[String(r.uid),agents.get(String(r.id))]));
  const runtimes=new Map(bundle.tables.agent_durable_runtime.map(r=>[String(r.id),r.scope]));
  const budgets=new Map(bundle.tables.agent_root_budgets.map(r=>[String(r.id),r.slug]));
  for(const table of TABLES)for(const row of bundle.tables[table]) {
    if(["chat_message","chat_participant","chat_read_state"].includes(table))row.session_id=chats.get(String(row.session_id)) ?? row.session_id;
    if(table==="agent_durable_commit")row.runtime_id=runtimes.get(String(row.runtime_id)) ?? row.runtime_id;
    if(table==="agent_book")row.agent_id=agents.get(String(row.agent_id)) ?? row.agent_id;
    if(table==="agent_budget_reservations")row.root_id=budgets.get(String(row.root_id)) ?? row.root_id;
    for(const key of ["sender_ref","agent_ref"])if(typeof row[key]==="string")row[key]=agentRefs.get(row[key] as string) ?? row[key];
    if(table==="agent") {row.uid=agents.get(String(row.id));row.parent_id=agents.get(String(row.parent_id)) ?? null;row.id=row.uid;}
    else if(table==="agent_durable_runtime")row.id=row.scope;
    else if(table==="chat_session")row.id=row.uid;
    else if(table==="agent_root_budgets")row.id=row.slug;
    else if(table!=="agent_memory_session_bindings")delete row.id;
    if(table==="agent_interaction_binding" && row.resource_kind==="book" && row.resource_id===source)row.resource_id=bookId;
    if(table==="agent_run") {delete row.lease_owner;delete row.lease_until;}
    if(table==="agent_durable_commit")row.writes=JSON.stringify(portablePaths(JSON.parse(String(row.writes))));
    if(table==="workflow_streams") {delete row.execution_fence;delete row.next_run_at;delete row.snapshot_json;row.owner_user_id ??= input.ownerId;}
    if(table==="workflow_events")row.data_json=JSON.stringify(portablePaths(remap(JSON.parse(String(row.data_json)),source,bookId,"","")));
  }
  for(const t of TABLES)bundle.tables[t]=bundle.tables[t].map(r=>portablePaths(r) as Record<string,unknown>);
  for(const row of bundle.tables.agent_input)row.request_hash=hashBytes(canonical(row.payload));
  for(const row of bundle.tables.agent_tool_call)row.input_hash=hashBytes(canonical({tool:row.tool,input:row.input,sideEffect:row.side_effect,...(row.retry_safe?{replaySafe:true}:{})}));
  normalizeMemoryTransfer(bundle.tables);
  const from=bookPrefix(source),to=bookPrefix(bookId);
  bundle.objects=bundle.objects.map(o=>({key:o.key.startsWith(from)?to+o.key.slice(from.length):o.key,sha256:o.sha256}));
  if(bundle.coverKey?.startsWith(from))bundle.coverKey=to+bundle.coverKey.slice(from.length);
  return bundle;
}
export const workspaceRowKey=(table:Table,row:Record<string,unknown>)=>canonical(ROW_KEYS[table].map(key=>row[key]));
export function workspaceRevision(document:Continuation):string {
  return hashBytes(canonical({book:document.backup.book,coverKey:document.coverKey,memorySourceVersion:document.memorySourceVersion,templateIds:document.templateIds,
    tables:Object.fromEntries(TABLES.map(t=>[t,[...document.tables[t]].sort((a,b)=>workspaceRowKey(t,a).localeCompare(workspaceRowKey(t,b)))])),
    objects:[...document.objects].sort((a,b)=>a.key.localeCompare(b.key))}));
}
const ChangeSchema=z.object({table:z.enum(TABLES),key:z.string(),before:z.string().nullable(),row:z.record(z.string(),z.unknown()).nullable()}).strict();
export const WorkspaceDeltaSchema=z.object({
  requestId:z.string().uuid(),revision:z.string(),book:z.record(z.string(),z.unknown()),coverKey:z.string().nullable(),memorySourceVersion:z.number().int().min(0).max(1),templateIds:z.array(z.string()),
  changes:z.array(ChangeSchema),objects:z.array(z.object({key:z.string(),before:z.string().nullable(),sha256:z.string().nullable(),base64:z.string().optional()}).strict()),
  execution:z.object({before:z.string(),graph:BookBackupSchema.shape.graph.optional(),runtime:RuntimeFilesSchema}).optional(),
}).strict();
export type WorkspaceDelta=z.infer<typeof WorkspaceDeltaSchema>;
export function workspaceDelta(before:Continuation,after:Continuation,requestId:string,revision:string):WorkspaceDelta {
  const changes:WorkspaceDelta["changes"]=[];
  for(const table of TABLES) {
    const old=new Map(before.tables[table].map(r=>[workspaceRowKey(table,r),r]));
    for(const row of after.tables[table]) {
      const key=workspaceRowKey(table,row),prior=old.get(key);old.delete(key);
      if(canonical(prior)!==canonical(row))changes.push({table,key,before:prior?hashBytes(canonical(prior)):null,row});
    }
    for(const [key,row] of old)changes.push({table,key,before:hashBytes(canonical(row)),row:null});
  }
  const old=new Map(before.objects.map(o=>[o.key,o.sha256]));
  const objects:WorkspaceDelta["objects"]=[];
  for(const object of after.objects) {
    const previous=old.get(object.key) ?? null;old.delete(object.key);
    if(previous!==object.sha256)objects.push({key:object.key,before:previous,sha256:object.sha256});
  }
  for(const [key,sha256] of old)objects.push({key,before:sha256,sha256:null});
  return {requestId,revision,book:after.backup.book.config,coverKey:after.coverKey,memorySourceVersion:after.memorySourceVersion,templateIds:after.templateIds,changes,objects};
}
/** Apply only to the exact cloud version acknowledged by the client; retries cannot overwrite newer work. */
export function mergeWorkspaceDelta(current:Continuation,delta:WorkspaceDelta):Continuation {
  if(workspaceRevision(current)!==delta.revision)throw new Error("WORKSPACE_VERSION_CONFLICT");
  const merged=structuredClone(current);
  for(const change of delta.changes) {
    const rows=merged.tables[change.table],index=rows.findIndex(r=>workspaceRowKey(change.table,r)===change.key),prior=rows[index];
    if((prior?hashBytes(canonical(prior)):null)!==change.before || change.row && workspaceRowKey(change.table,change.row)!==change.key)throw new Error("WORKSPACE_VERSION_CONFLICT");
    if(change.table==="agent" && (prior?.origin ?? change.row?.origin)!==`book:${current.backup.book.id}`)throw new Error("WORKSPACE_SHARED_AGENT_READ_ONLY");
    if(index>=0)rows.splice(index,1);
    if(change.row)rows.push(change.row);
  }
  for(const change of delta.objects) {
    const index=merged.objects.findIndex(o=>o.key===change.key);
    if((merged.objects[index]?.sha256 ?? null)!==change.before)throw new Error("WORKSPACE_VERSION_CONFLICT");
    if(index>=0)merged.objects.splice(index,1);
    if(change.sha256) {
      if(change.base64===undefined || hashBytes(Buffer.from(change.base64,"base64"))!==change.sha256)throw new Error("WORKSPACE_OBJECT_INVALID");
      merged.objects.push({key:change.key,sha256:change.sha256,base64:change.base64});
    }
  }
  merged.backup.book.config=delta.book;merged.coverKey=delta.coverKey;merged.memorySourceVersion=delta.memorySourceVersion;merged.templateIds=delta.templateIds;
  assertWorkspaceScope(merged);
  return merged;
}
export function assertWorkspaceScope(bundle:Continuation):void {
  const book=bundle.backup.book.id,owner=bundle.ownerId;
  if(bundle.backup.book.config.id!==book)throw new Error("WORKSPACE_SCOPE_INVALID");
  const workflows=new Set(bundle.tables.workflow_streams.map(r=>r.workflow_id));
  const sessions=new Set(bundle.tables.agent_session.map(r=>r.slug));
  const chats=new Set(bundle.tables.chat_session.map(r=>r.id));
  const agents=new Set(bundle.tables.agent.map(r=>r.id));
  const tasks=new Set(bundle.tables.agent_subtasks.map(r=>r.slug));
  const budgets=new Set(bundle.tables.agent_root_budgets.map(r=>r.slug));
  const logicals=new Set(bundle.tables.agent_memory_session_logicals.map(r=>r.logical_session_id));
  assertMemoryTransferScope(bundle.tables,owner,book);
  validateGeneralContinuation(bundle.tables,owner,bundle.generalStateVersion===1);
  for(const table of TABLES)for(const row of bundle.tables[table]) {
    if(row.book_id!==undefined && row.book_id!==null && row.book_id!==book)throw new Error("WORKSPACE_SCOPE_INVALID");
    for(const key of ["owner_id","owner_user_id"])if(row[key]!==undefined && row[key]!==null && row[key]!==owner)throw new Error("WORKSPACE_SCOPE_INVALID");
    if(table.startsWith("workflow_") && !workflows.has(row.workflow_id))throw new Error("WORKSPACE_SCOPE_INVALID");
    if(["agent_session_event","studio_task_snapshots"].includes(table) && !sessions.has(row.session_id))throw new Error("WORKSPACE_SCOPE_INVALID");
    if(["chat_message","chat_participant","chat_read_state"].includes(table) && !chats.has(row.session_id))throw new Error("WORKSPACE_SCOPE_INVALID");
    if(table==="agent_book" && !agents.has(row.agent_id))throw new Error("WORKSPACE_SCOPE_INVALID");
    if(table==="agent_subtask_events" && !tasks.has(row.task_id))throw new Error("WORKSPACE_SCOPE_INVALID");
    if(table==="agent_subtasks") {
      const context=(row.spec as {context?:{bookId?:string}}|undefined)?.context;
      const scope=(row.context_packet as {scope?:{bookId?:string}}|undefined)?.scope;
      if(context?.bookId && context.bookId!==book || scope?.bookId && scope.bookId!==book || row.parent_task_slug && !tasks.has(row.parent_task_slug) || row.root_budget_id && !budgets.has(row.root_budget_id))throw new Error("WORKSPACE_SCOPE_INVALID");
    }
    if(table==="agent_budget_reservations" && !budgets.has(row.root_id))throw new Error("WORKSPACE_SCOPE_INVALID");
    if(["agent_memory_session_bindings","agent_memory_session_checkpoints"].includes(table) && !logicals.has(row.logical_session_id))throw new Error("WORKSPACE_SCOPE_INVALID");
  }
  const artifacts=new Set(bundle.tables.workflow_artifact.map(r=>String(r.object_key)));
  for(const row of bundle.tables.workflow_artifact)if(!String(row.object_key).startsWith(`workflow-artifacts/${row.workflow_id}/`))throw new Error("WORKSPACE_SCOPE_INVALID");
  for(const object of bundle.objects) {
    if(object.key.split("/").some(p=>p===".."||p===".") || object.key.includes("\\") || object.key.includes("\0"))throw new Error("WORKSPACE_SCOPE_INVALID");
    if(!generalFileKey(object.key,generalDirectories(bundle.tables.agent_session)) && !object.key.startsWith(bookPrefix(book)) && !artifacts.has(object.key) && !(object.key.startsWith("covers/") && (object.key===bundle.coverKey || bundle.tables.agent.some(a=>a.cover_key===object.key))))throw new Error("WORKSPACE_SCOPE_INVALID");
  }
}

export function workspaceRemovals(previous:Continuation,next:Continuation):Partial<Record<Table,Record<string,unknown>[]>> {
  const before=workspaceDocument(previous),removed:Partial<Record<Table,Record<string,unknown>[]>>={};
  for(const table of TABLES) {
    const keys=new Set(next.tables[table].map(row=>workspaceRowKey(table,row)));
    removed[table]=previous.tables[table].filter((_,index)=>!keys.has(workspaceRowKey(table,before.tables[table][index]!)));
  }
  return removed;
}
