import { expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeRunnerClient } from "./native-runner-client.js";
import { createServer } from "node:net";
it("uses the local transport for files, commands, preview and cancellation with durable request identity",async()=>{
  const root=await mkdtemp(join(tmpdir(),"skoob-native-client-")),client=new NativeRunnerClient(root);
  const scope={ownerId:"owner",sessionId:"session"};
  const port=await new Promise<number>(resolve=>{const server=createServer();server.listen(0,"127.0.0.1",()=>{const port=(server.address() as {port:number}).port;server.close(()=>resolve(port));});});
  let requestId="preview";
  try {
    const workspace=await client.create(scope,"workspace");
    const command=`${JSON.stringify(process.execPath)} -e "require('http').createServer((req,res)=>res.end('本机预览')).listen(${port},'127.0.0.1')"`;
    const job=await client.execute(scope,workspace.id,{requestId,expectedRevision:workspace.revision,command,previewPort:port});
    let preview;
    for(let i=0;i<100;i++) {
      try {preview=await client.preview(scope,job.id,{method:"GET",path:"/",headers:{},body:""});break;}catch {await new Promise(r=>setTimeout(r,30));}
    }
    expect(preview!.bytes.toString()).toBe("本机预览");
    await client.cancelExecution(scope,workspace.id,requestId);
    let result;
    for(let i=0;i<100;i++) {result=await client.job(scope,job.id);if(result.result)break;await new Promise(r=>setTimeout(r,30));}
    expect(result?.status).toBe("cancelled");
    expect((await client.execute(scope,workspace.id,{requestId,expectedRevision:workspace.revision,command,previewPort:port})).id).toBe(job.id);
    await expect(client.snapshot(scope,workspace.id,undefined,undefined,"wrong-incarnation")).rejects.toMatchObject({code:"WORKSPACE_REPLACED"});
  } finally {
    const cancellation=await client.cancelExecution(scope,"workspace",requestId).catch(()=>undefined);
    if(cancellation?.job)for(let i=0;i<200;i++) {
      if((await client.job(scope,cancellation.job.id)).result)break;
      await new Promise(r=>setTimeout(r,30));
    }
    await client.close();await rm(root,{recursive:true,force:true});
  }
},15000);
