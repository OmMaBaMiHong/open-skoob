import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { RunnerControl } from "./control.mjs";
import { previewPort, previewRequest, PREVIEW_LIMITS } from "./service-preview.mjs";
import { terminalJob } from "./state-store.mjs";
import { restoreWorkspace, snapshotWorkspace, runnerError } from "./workspace.mjs";
const shellQuote=value=>"'"+value.replaceAll("'", "'\"'\"'")+"'";
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
const commandProgram=fileURLToPath(new URL("./native-command.mjs",import.meta.url));
/** Trusted desktop host only. Reuses workspace versions and request receipts;
 * commands execute on the user's OS and never require Docker or a cloud Runner. */
export class NativeRunnerControl extends RunnerControl {
  constructor(root) {super(root,"native-node",{imageId:"native-node"});}
  execute(scope,id,input) {
    if(typeof input.command!=="string"||!input.command.trim())throw runnerError("INVALID_COMMAND","命令不能为空");
    if(input.timeoutMs!==undefined&&(!Number.isSafeInteger(input.timeoutMs)||input.timeoutMs<=0))throw runnerError("INVALID_TIMEOUT","超时必须为正数");
    if(input.previewPort!==undefined)previewPort(input.previewPort);
    return this.store.submit(scope,id,input,"native-node");
  }
  async advance(saved) {
    let job=this.store.job(saved,saved.id);
    if(terminalJob(job.status)) {this.store.updateJob(job.id,{containerRemoved:true});return;}
    const directory=this.jobDirectory(job);
    await mkdir(directory,{recursive:true});
    if(job.cancelRequested)await writeFile(join(directory,"cancel"),"");
    let result;
    try{result=JSON.parse(await readFile(join(directory,"result.json"),"utf8"));}catch(error){if(error.code!=="ENOENT")throw error;}
    if(result) {
      const buffers=await Promise.all(["stdout","stderr"].map(name=>readFile(join(directory,name+".log")).catch(()=>Buffer.alloc(0))));
      let snapshot,exportError;
      try {snapshot=await snapshotWorkspace(join(directory,"workspace"));}
      catch(cause) {exportError={code:"EXPORT_FAILED",message:`命令已结束，工作区导出失败：${cause.message}。原始文件保留在 ${join(directory,"workspace")}`};}

      this.store.settle(job.id,{...result,...(exportError?{status:result.status==="cancelled"?"cancelled":"failed",error:exportError}:{}),stdout:buffers[0].subarray(0,100000).toString(),stderr:buffers[1].subarray(0,100000).toString(),
        truncated:buffers.some(b=>b.length>100000),files:snapshot?.files.map(({data,...file})=>file) ?? [],
        logs:{stdout:{sha256:hash(buffers[0]),byteLength:buffers[0].length},stderr:{sha256:hash(buffers[1]),byteLength:buffers[1].length},retentionBytes:Math.max(1,...buffers.map(b=>b.length)),complete:!result.limitExceeded,limitExceeded:!!result.limitExceeded},
        ...(result.error?{error:{code:"LOCAL_COMMAND_FAILED",message:result.error}}:{})},snapshot);
      this.store.updateJob(job.id,{containerRemoved:true});return;
    }
    if(job.status!=="queued") {
      if(!job.pid) {
        try {const started=JSON.parse(await readFile(join(directory,"started.json"),"utf8"));job=this.store.updateJob(job.id,{status:"running",pid:started.pid}) ?? this.store.job(saved,saved.id);}
        catch(error) {if(error.code!=="ENOENT")throw error;this.store.updateJob(job.id,{status:"interrupted",error:{code:"LOCAL_DISPATCH_UNCERTAIN",message:"启动回执暂不可读取，保留原请求核实，未重新派发"}});return;}
      }
      if(job.pid)try{process.kill(job.pid,0);}catch(error){if(error.code==="ESRCH")this.store.updateJob(job.id,{status:"interrupted",error:{code:"LOCAL_PROCESS_LOST",message:"本机执行进程已结束但回执尚不可读取，保留原请求供核实"}});}
      return;
    }
    if(job.cancelRequested) {this.store.settle(job.id,{status:"cancelled",exitCode:null,stdout:"",stderr:"",truncated:false,files:[]},null);return;}
    await restoreWorkspace(join(directory,"workspace"),this.snapshot(job,job.workspaceId,job.expectedRevision));
    const lsp=fileURLToPath(new URL("./lsp-command.mjs",import.meta.url));
    const command=job.command.replace(/^node \/opt\/runner\/lsp-command\.mjs /,`${shellQuote(process.execPath)} ${shellQuote(lsp)} `);
    await writeFile(join(directory,"command.json"),JSON.stringify({...job,command}));
    this.store.updateJob(job.id,{status:"start_requested"});
    const child=spawn(process.execPath,[commandProgram,directory],{detached:true,stdio:"ignore"});
    await new Promise((resolve,reject)=>{child.once("spawn",resolve);child.once("error",reject);});
    this.store.updateJob(job.id,{status:"running",pid:child.pid});child.unref();
  }
  async logs(scope,id,stream) {this.store.job(scope,id);if(!["stdout","stderr"].includes(stream))throw runnerError("INVALID_STREAM","日志流无效");return readFile(join(this.jobDirectory({id}),stream+".log"));}
  async requestPreview(scope,id,input) {
    input=previewRequest(input);
    const job=this.store.job(scope,id);
    if(!job.previewPort||job.status!=="running")throw runnerError("PREVIEW_UNAVAILABLE","本机预览服务未运行");
    if(!input.path.startsWith("/")||input.path.startsWith("//"))throw runnerError("INVALID_PATH","预览路径无效");
    const response=await fetch(`http://127.0.0.1:${job.previewPort}${input.path}`,{method:input.method,headers:input.headers,body:input.body?Buffer.from(input.body,"base64"):undefined,redirect:"manual",signal:AbortSignal.timeout(PREVIEW_LIMITS.timeoutMs)});
    const headers={};for(const name of ["content-type","location","cache-control"])if(response.headers.has(name))headers[name]=response.headers.get(name);
    const chunks=[];let size=0;
    if(response.body)for await(const chunk of response.body) {
      size+=chunk.length;if(size>PREVIEW_LIMITS.responseBytes)throw runnerError("PREVIEW_RESPONSE_LIMIT","预览响应超过现有传输容量");chunks.push(chunk);
    }
    return {status:response.status,headers,body:Buffer.concat(chunks).toString("base64")};
  }
}
