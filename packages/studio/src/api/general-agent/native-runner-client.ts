import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { GeneralRunnerClient, RunnerRequestError, type RunnerScope } from "./runner-client.js";

type NativeControl = {
  start():void; close():Promise<void>;
  create(scope:RunnerScope,id:string):unknown; workspace(scope:RunnerScope,id:string):unknown;
  list(scope:RunnerScope,id:string,revision?:number):unknown; read(scope:RunnerScope,id:string,path:string,revision?:number):unknown;
  snapshot(scope:RunnerScope,id:string,revision?:number):unknown; mutate(scope:RunnerScope,id:string,operation:string,input:unknown):unknown;
  recover(scope:RunnerScope,id:string,input:unknown):unknown; execute(scope:RunnerScope,id:string,input:unknown):unknown;
  job(scope:RunnerScope,id:string):unknown; jobByRequest(scope:RunnerScope,id:string,requestId:string):unknown;
  cancelRequest(scope:RunnerScope,id:string,requestId:string):unknown; logs(scope:RunnerScope,id:string,stream:string):Promise<Uint8Array>;
  requestPreview(scope:RunnerScope,id:string,input:unknown):Promise<unknown>;
};
/** Same response validation and tool contracts as the cloud backend, no socket. */
export class NativeRunnerClient extends GeneralRunnerClient {
  override readonly executionEnvironment = "local" as const;
  override readonly identity:string;
  override readonly baseUrl:string;
  private control?:Promise<NativeControl>;
  constructor(private readonly directory:string) {
    super("http://native.invalid","native-in-process-transport-not-a-network-token");
    this.identity=`local-${createHash("sha256").update(directory).digest("hex")}`;
    this.baseUrl=`local://${directory}`;
  }
  private open() {
    return this.control ??= (async()=>{
      const bundled=new URL("./native-runner/native-control.mjs",import.meta.url);
      const moduleUrl=existsSync(bundled)?bundled:new URL("../../../../../services/agent-runner/native-control.mjs",import.meta.url);
      const module: { NativeRunnerControl:{ open(input:{root:string}):Promise<NativeControl> } } = await import(moduleUrl.href);
      const control=await module.NativeRunnerControl.open({root:this.directory});control.start();return control;
    })().catch(error=>{this.control=undefined;throw error;});
  }
  async close() {if(this.control)await(await this.control).close();this.control=undefined;}
  protected override async response(scope:RunnerScope,method:string,path:string,body?:unknown,signal?:AbortSignal):Promise<Response> {
    signal?.throwIfAborted();const control=await this.open();
    const url=new URL(path,"http://native.invalid"),parts=url.pathname.split("/"),id=decodeURIComponent(parts[3]??""),action=parts[4];
    const revision=url.searchParams.has("revision")?Number(url.searchParams.get("revision")):undefined;
    const input=body as {workspaceId?:string;requestId?:string}|undefined;
    try {
      let value:unknown;
      if(parts[2]==="workspaces" && url.searchParams.has("incarnation")) {
        const workspace=control.workspace(scope,id) as {incarnation:string};
        if(workspace.incarnation!==url.searchParams.get("incarnation"))throw new RunnerRequestError("WORKSPACE_REPLACED","原工作区已更换",true,409);
      }
      if(path==="/health")value={status:"ready",imageId:"native-node",protocol:2,servicePreview:1};
      else if(path==="/v1/workspaces"&&method==="POST")value=control.create(scope,input!.workspaceId!);
      else if(parts[2]==="jobs") {
        if(action==="logs")return new Response(new Uint8Array(await control.logs(scope,id,url.searchParams.get("stream")!)));
        value=action==="preview"?await control.requestPreview(scope,id,body):control.job(scope,id);
      } else if(parts[2]==="workspaces") {
        if(action===undefined)value=control.workspace(scope,id);
        else if(action==="files")value=control.list(scope,id,revision);
        else if(action==="snapshot")value=control.snapshot(scope,id,revision);
        else if(action==="file"&&method==="GET")value=control.read(scope,id,url.searchParams.get("path")!,revision);
        else if(action==="file")value=await control.mutate(scope,id,method==="PATCH"?"patch":"write",body);
        else if(action==="restore")value=await control.mutate(scope,id,"restore",body);
        else if(action==="recover")value=await control.recover(scope,id,body);
        else if(action==="execute")value=control.execute(scope,id,body);
        else if(action==="execution")value=control.jobByRequest(scope,id,url.searchParams.get("requestId")!);
        else if(action==="cancel-execution")value=control.cancelRequest(scope,id,input!.requestId!);
        else throw new Error("Unsupported native operation");
      } else throw new Error("Unsupported native route");
      return new Response(JSON.stringify(value),{headers:{"Content-Type":"application/json"}});
    } catch(error) {
      if(error instanceof RunnerRequestError)throw error;
      const failure=error as {code?:string;message?:string;status?:number};
      throw new RunnerRequestError(failure.code??"LOCAL_EXECUTION_FAILED",failure.message??String(error),!!failure.code && /^(?:INVALID_|NOT_FOUND$|WORKSPACE_|FILE_CHANGED$|PATCH_|IDEMPOTENCY_CONFLICT$)/.test(failure.code),failure.status??503);
    }
  }
}
