import { createHash } from "node:crypto";
import { readdir, readFile, mkdir, writeFile, lstat, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";

const hash = (value:string | Uint8Array)=>createHash("sha256").update(value).digest("hex");
export interface ContinuationRuntime { projectRoot?:string; dataDir:string; profilesDir:string }
export const RuntimeFilesSchema = z.array(z.object({ group:z.enum(["creation","run","profiles"]), directory:z.string(), path:z.string(), base64:z.string(), sha256:z.string() }));
export type RuntimeFiles = z.infer<typeof RuntimeFilesSchema>;
export const runtimeFileKey=(file:Pick<RuntimeFiles[number],"group"|"directory"|"path">)=>JSON.stringify([file.group,file.directory,file.path]);
const safePath=(value:string)=>value && !value.startsWith("/") && !value.includes("\\") && !value.includes("\0") && value.split("/").every(p=>p && p!=="." && p!=="..");
const ownerBook=(owner:string,book:string)=>hash(JSON.stringify([owner,book]));
export const runtimeBookDirectory=ownerBook;
async function exists(path:string) { try { return await lstat(path); } catch(e) { if((e as NodeJS.ErrnoException).code==="ENOENT")return null;throw e; } }
export function validateRuntimeFiles(files:RuntimeFiles,owner:string,book:string):void {
  for(const file of files) {
    if(!safePath(file.path)||!safePath(file.directory)||file.directory.includes("/") || file.group==="creation"&&file.directory!==ownerBook(owner,book))throw new Error("TRANSFER_SIMULATION_SCOPE_INVALID");
    if(hash(Buffer.from(file.base64,"base64"))!==file.sha256)throw new Error("TRANSFER_CHECKSUM_MISMATCH");
  }
}

export async function exportContinuationRuntime(runtime:ContinuationRuntime, owner:string, bookId:string, graphId:string, simDir:string, runIds:string[]):Promise<RuntimeFiles> {
  const files:RuntimeFiles=[];
  const directories:Array<{group:RuntimeFiles[number]["group"];directory:string;root:string}>=[];
  const creation=ownerBook(owner,bookId);
  directories.push({group:"creation",directory:creation,root:join(runtime.dataDir,"tianyan-creation",creation)});
  const ids=new Set(runIds);
  let temporarySimulation=false;
  if(simDir) {
    const id=basename(simDir);
    temporarySimulation=resolve(simDir)===resolve(tmpdir(),"skoob-tianyan-runs",id);
    if(!safePath(id) || !temporarySimulation && resolve(simDir)!==resolve(runtime.dataDir,"tianyan-runs",id))throw new Error("TRANSFER_SIMULATION_SCOPE_INVALID");
    const statePath=join(runtime.profilesDir,id,"state.json");
    if(await exists(statePath)) {
      const state=JSON.parse(await readFile(statePath,"utf8")) as {graph_id?:string};
      if(state.graph_id!==graphId)throw new Error("TRANSFER_SIMULATION_SCOPE_INVALID");
      directories.push({group:"profiles",directory:id,root:join(runtime.profilesDir,id)});
    }
    ids.add(id);
  }
  for(const id of ids) { if(!safePath(id)||id.includes("/"))throw new Error("TRANSFER_SIMULATION_SCOPE_INVALID");directories.push({group:"run",directory:id,root:temporarySimulation && id===basename(simDir)?simDir:join(runtime.dataDir,"tianyan-runs",id)}); }
  let total=0;
  for(const entry of directories) {
    const rootStat=await exists(entry.root);
    // The engine may discard its temporary workspace; durable profiles, PG runs and creation checkpoints remain authoritative.
    if(!rootStat) { if(simDir && !temporarySimulation && entry.group==="run" && entry.directory===basename(simDir))throw new Error("TRANSFER_SIMULATION_MISSING");continue; }
    if(rootStat.isSymbolicLink()||!rootStat.isDirectory())throw new Error("TRANSFER_SYMLINK_UNSUPPORTED");
    const walk=async(relative:string):Promise<void>=>{
      for(const item of await readdir(join(entry.root,relative),{withFileTypes:true})) {
        const path=relative?`${relative}/${item.name}`:item.name;
        if(item.isSymbolicLink())throw new Error("TRANSFER_SYMLINK_UNSUPPORTED");
        if(item.isDirectory())await walk(path);
        else if(item.isFile()) {
          const bytes=await readFile(join(entry.root,path));total+=bytes.length;
          if(total>70*1024*1024)throw new Error("BACKUP_TOO_LARGE");
          files.push({group:entry.group,directory:entry.directory,path,base64:bytes.toString("base64"),sha256:hash(bytes)});
        }
      }
    };
    await walk("");
  }
  return files;
}

export async function importContinuationRuntime(files:RuntimeFiles,runtime:ContinuationRuntime,owner:string,sourceBook:string,localBook:string,graphFrom:string,graphTo:string, previous:RuntimeFiles=[]):Promise<void> {
  validateRuntimeFiles(files,owner,sourceBook);
  for(const file of files) {
    if(!safePath(file.path)||!safePath(file.directory)||file.directory.includes("/"))throw new Error("TRANSFER_SIMULATION_SCOPE_INVALID");
    if(file.group==="creation"&&file.directory!==ownerBook(owner,sourceBook))throw new Error("TRANSFER_SIMULATION_SCOPE_INVALID");
    const parent=file.group==="profiles"?runtime.profilesDir:join(runtime.dataDir,file.group==="creation"?"tianyan-creation":"tianyan-runs");
    const directory=file.group==="creation"?ownerBook(owner,localBook):file.directory;
    const root=resolve(parent,directory);const path=resolve(root,file.path);
    if(!path.startsWith(`${root}${sep}`))throw new Error("TRANSFER_SIMULATION_SCOPE_INVALID");
    let bytes=Buffer.from(file.base64,"base64");
    if(hash(bytes)!==file.sha256)throw new Error("TRANSFER_CHECKSUM_MISMATCH");
    // The manager's lookup changes to the copied graph; checkpoint bytes and round databases stay exact.
    if(file.group==="profiles"&&file.path==="state.json"&&graphFrom!==graphTo) {
      const state=JSON.parse(bytes.toString("utf8"));if(state.graph_id!==graphFrom)throw new Error("TRANSFER_SIMULATION_SCOPE_INVALID");
      bytes=Buffer.from(JSON.stringify({...state,graph_id:graphTo}));
    }
    for(let dir=dirname(path);dir.startsWith(resolve(parent));dir=dirname(dir)) {
      const stat=await exists(dir);if(stat?.isSymbolicLink())throw new Error("TRANSFER_SYMLINK_UNSUPPORTED");
      if(dir===resolve(parent))break;
    }
    const old=await exists(path);
    if(old) {
      if(!old.isFile())throw new Error("TRANSFER_SIMULATION_COLLISION");
      const digest=hash(await readFile(path));
      if(digest!==hash(bytes) && digest!==previous.find(p=>runtimeFileKey(p)===runtimeFileKey(file))?.sha256)throw new Error("TRANSFER_SIMULATION_COLLISION");
    }
    await mkdir(dirname(path),{recursive:true});
    const temporary=`${path}.${randomUUID()}.tmp`;
    await writeFile(temporary,bytes);await rename(temporary,path);
  }
  // Imported profiles still need the rebased working directory after the source's temporary files expired.
  for(const directory of new Set(files.filter(file=>file.group==="profiles").map(file=>file.directory)))await mkdir(join(runtime.dataDir,"tianyan-runs",directory),{recursive:true});
}
