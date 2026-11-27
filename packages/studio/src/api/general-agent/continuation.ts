import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import type { DatabaseConnection } from "@skoob/core/db";
import { bookFs } from "@skoob/core";

export const GENERAL_TRANSFER_TABLES = ["agent_input","agent_run","agent_tool_call","agent_public_event","agent_interaction_binding",
  "agent_attachment","agent_attachment_segment","agent_artifact","agent_workspace","agent_workspace_version","agent_durable_runtime","agent_durable_commit"] as const;
export type GeneralTransferTable = typeof GENERAL_TRANSFER_TABLES[number];
export const GENERAL_TRANSFER_KEYS: Record<GeneralTransferTable,readonly string[]> = {
  agent_input:["slug"],agent_run:["slug"],agent_tool_call:["slug"],agent_public_event:["event_id"],
  agent_interaction_binding:["owner_id","resource_kind","resource_id"],agent_attachment:["slug"],
  agent_attachment_segment:["attachment_id","revision","ordinal"],agent_artifact:["slug","revision"],agent_workspace:["slug"],agent_workspace_version:["workspace_id","revision"],
  agent_durable_runtime:["scope"],agent_durable_commit:["runtime_id","seq"],
};
type Rows = Record<string,unknown>[];
export type GeneralTransferTables = Record<GeneralTransferTable,Rows> & { agent_session:Rows };
const hash = (s:string|Uint8Array) => createHash("sha256").update(s).digest("hex");
export const generalDirectories = (sessions: Rows) => new Set(sessions.flatMap(row=>[`general-${hash(String(row.slug))}`,`general-artifacts-${hash(String(row.slug))}`,`general-workspaces-${hash(String(row.slug))}`]));

export async function exportGeneralContinuation(db:DatabaseConnection,tables:GeneralTransferTables,owner:string,bookId:string) {
  const bindings=await db.query("SELECT * FROM agent_interaction_binding WHERE owner_id=$1 AND resource_kind='book' AND resource_id=$2",[owner,bookId]);
  const linked=await db.query("SELECT * FROM agent_session WHERE owner_user_id=$1 AND slug=ANY($2::text[])",[owner,bindings.rows.map(r=>r.session_id)]);
  tables.agent_session=[...new Map([...tables.agent_session,...linked.rows].map(r=>[r.slug,r])).values()];
  const sessions=tables.agent_session.map(r=>r.slug);
  for(const table of ["agent_input","agent_run","agent_public_event","agent_attachment","agent_artifact","agent_workspace","agent_interaction_binding"] as const)
    tables[table]=(await db.query(`SELECT * FROM ${table} WHERE owner_id=$1 AND session_id=ANY($2::text[])`,[owner,sessions])).rows;
  tables.agent_tool_call=(await db.query("SELECT * FROM agent_tool_call WHERE run_id=ANY($1::text[])",[tables.agent_run.map(r=>r.slug)])).rows;
  tables.agent_attachment_segment=(await db.query("SELECT * FROM agent_attachment_segment WHERE attachment_id=ANY($1::text[])",[tables.agent_attachment.map(r=>r.slug)])).rows;
  tables.agent_workspace_version=(await db.query("SELECT * FROM agent_workspace_version WHERE workspace_id=ANY($1::text[])",[tables.agent_workspace.map(r=>r.slug)])).rows;
  tables.agent_durable_runtime=(await db.query("SELECT * FROM agent_durable_runtime WHERE scope=ANY($1::text[])",[sessions.map(id=>`general:${owner}:${id}`)])).rows;
  tables.agent_durable_commit=(await db.query("SELECT * FROM agent_durable_commit WHERE runtime_id=ANY($1::bigint[]) ORDER BY runtime_id,seq",[tables.agent_durable_runtime.map(r=>r.id)])).rows;
}

export function validateGeneralContinuation(tables:GeneralTransferTables,owner:string,complete=true) {
  const sessions=new Set(tables.agent_session.filter(r=>r.owner_user_id===owner).map(r=>r.slug));
  const runs=new Set(tables.agent_run.map(r=>r.slug)),attachments=new Set(tables.agent_attachment.map(r=>r.slug));
  const workspaces=new Set(tables.agent_workspace.map(r=>r.slug));
  const runtimes=new Set(tables.agent_durable_runtime.map(r=>r.id));
  for(const table of GENERAL_TRANSFER_TABLES)for(const row of tables[table]) {
    if(row.owner_id!==undefined && row.owner_id!==owner || row.session_id!==undefined && !sessions.has(row.session_id))throw new Error("TRANSFER_AGENT_SCOPE_INVALID");
    if(row.run_id!==undefined && row.run_id!==null && !runs.has(row.run_id))throw new Error("TRANSFER_AGENT_SCOPE_INVALID");
    if(table==="agent_tool_call"&&!runs.has(row.run_id) || table==="agent_attachment_segment"&&!attachments.has(row.attachment_id))throw new Error("TRANSFER_AGENT_SCOPE_INVALID");
    if(table==="agent_workspace_version"&&!workspaces.has(row.workspace_id))throw new Error("TRANSFER_AGENT_SCOPE_INVALID");
    if(table==="agent_durable_runtime"&&![...sessions].some(id=>row.scope===`general:${owner}:${id}`) || table==="agent_durable_commit"&&!runtimes.has(row.runtime_id))throw new Error("TRANSFER_AGENT_SCOPE_INVALID");
  }
  for(const runtime of tables.agent_durable_runtime) {
    const commits=tables.agent_durable_commit.filter(c=>c.runtime_id===runtime.id).sort((a,b)=>Number(a.seq)-Number(b.seq));
    if(commits.length!==Number(runtime.revision)||commits.some((c,i)=>Number(c.seq)!==i+1))throw new Error("TRANSFER_AGENT_HISTORY_INCOMPLETE");
  }
  for(const session of tables.agent_session) {
    const events=tables.agent_public_event.filter(e=>e.session_id===session.slug).sort((a,b)=>Number(a.seq)-Number(b.seq));
    if(complete && Number(session.general_contract_version)===1 && (events.length!==Number(session.public_event_seq)||events.some((e,i)=>Number(e.seq)!==i+1)))throw new Error("TRANSFER_AGENT_HISTORY_INCOMPLETE");
  }
}

/** Logical upload keys retain session identity across hosts; absolute roots do not. */
export function generalFileKey(path:string,directories:Set<string>):string|undefined {
  if(!/^(?:\/|[A-Za-z]:[\\/]|uploads\/)/.test(path)||/[\r\n\0]/.test(path))return undefined;
  const match=path.replaceAll("\\","/").match(/(?:^|\/)uploads\/(general-[^/]+)\/(.+)$/);
  if(!match || !directories.has(match[1]!) || match[2]!.split("/").some(s=>!s||s==="."||s===".."))return undefined;
  return `uploads/${match[1]}/${match[2]}`;
}
export function generalFiles(tables:GeneralTransferTables) {
  const directories=generalDirectories(tables.agent_session),files=new Map<string,string>();
  const visit=(value:unknown):void=>{
    if(typeof value==="string") {const key=generalFileKey(value,directories);if(key)files.set(key,value);}
    else if(Array.isArray(value))value.forEach(visit);
    else if(value&&typeof value==="object")Object.values(value).forEach(visit);
  };
  for(const table of ["agent_attachment","agent_attachment_segment","agent_artifact","agent_workspace","agent_workspace_version"] as const)visit(tables[table]);
  return files;
}
export async function exportGeneralFiles(tables:GeneralTransferTables,metadataOnly:boolean) {
  const result=[];
  for(const [key,path] of generalFiles(tables)) {
    const bytes=await bookFs.readFileBinary(path);
    result.push({key,sha256:hash(bytes),...(!metadataOnly?{base64:Buffer.from(bytes).toString("base64")}:{})});
  }
  return result;
}
export function rebaseGeneralFiles(value:unknown,root:string,directories:Set<string>):unknown {
  if(typeof value==="string") {const key=generalFileKey(value,directories);return key?resolve(root,key):value;}
  if(Array.isArray(value))return value.map(v=>rebaseGeneralFiles(v,root,directories));
  if(value&&typeof value==="object" && !(value instanceof Date))return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,rebaseGeneralFiles(v,root,directories)]));
  return value;
}
export async function importGeneralFile(key:string,bytes:Uint8Array,root:string) {
  const target=resolve(root,key);await bookFs.mkdir(join(target,".."),{recursive:true});await bookFs.writeFileBinary(target,bytes);
}
