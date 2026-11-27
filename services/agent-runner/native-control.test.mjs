import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {NativeRunnerControl} from "./native-control.mjs";
const scope={ownerId:"native-user",sessionId:"native-session"};
async function settled(control,id) {
  for(let i=0;i<200;i++){await control.tick();const job=control.job(scope,id);if(job.result)return job;await new Promise(r=>setTimeout(r,25));}
  throw new Error("Native command did not settle");
}
test("native execution survives controller restart, reuses request identity and returns files/logs",async()=>{
  const root=await mkdtemp(join(tmpdir(),"skoob-native-"));let control=await NativeRunnerControl.open({root});
  try{
    const workspace=control.create(scope,"workspace");
    const input={requestId:"command",expectedRevision:workspace.revision,expectedIncarnation:workspace.incarnation,
      command:`${JSON.stringify(process.execPath)} -e "setTimeout(()=>{require('fs').writeFileSync('answer.txt','本机完成');console.log('native done')},100)"`};
    const first=control.execute(scope,"workspace",input);
    await control.tick();await control.close();control=await NativeRunnerControl.open({root});
    assert.equal(control.execute(scope,"workspace",input).id,first.id);
    const result=await settled(control,first.id);assert.equal(result.status,"succeeded");assert.match(result.result.stdout,/native done/);
    assert.equal(Buffer.from(control.read(scope,"workspace","answer.txt").data,"base64").toString(),"本机完成");
    assert.throws(()=>control.job({...scope,ownerId:"other"},first.id));
  }finally{await control.close();await rm(root,{recursive:true,force:true});}
});
test("cancels the original local process and does not dispatch it again",async()=>{
  const root=await mkdtemp(join(tmpdir(),"skoob-native-stop-")),control=await NativeRunnerControl.open({root});
  try{
    const workspace=control.create(scope,"workspace");
    const input={requestId:"long",expectedRevision:workspace.revision,command:`${JSON.stringify(process.execPath)} -e "setInterval(()=>{},1000)"`};
    const first=control.execute(scope,"workspace",input);await control.tick();
    control.cancelRequest(scope,"workspace",input.requestId);
    assert.equal((await settled(control,first.id)).status,"cancelled");
    assert.equal(control.execute(scope,"workspace",input).id,first.id);
  }finally{await control.close();await rm(root,{recursive:true,force:true});}
});
test("returns a completed command's export failure instead of leaving its workspace busy forever",async()=>{
  const root=await mkdtemp(join(tmpdir(),"skoob-native-export-")),control=await NativeRunnerControl.open({root});
  try {
    const workspace=control.create(scope,"workspace");
    const job=control.execute(scope,workspace.id,{requestId:"export",expectedRevision:workspace.revision,command:"ln -s missing link"});
    const result=await settled(control,job.id);
    assert.equal(result.status,"failed");assert.equal(result.result.error.code,"EXPORT_FAILED");
    assert.equal(control.workspace(scope,workspace.id).activeJobId,null);
  }finally{await control.close();await rm(root,{recursive:true,force:true});}
});
