// One OS command with a durable receipt. It survives an API/host connection loss.
import { spawn } from "node:child_process";
import { readFile, writeFile, rename, access } from "node:fs/promises";
import { Transform } from "node:stream";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
const directory=process.argv[2],spec=JSON.parse(await readFile(join(directory,"command.json"),"utf8"));
const atomic=async(name,value)=>{await writeFile(join(directory,name+".tmp"),JSON.stringify(value));await rename(join(directory,name+".tmp"),join(directory,name));};
let cancelled=false,timedOut=false;
const child=spawn(spec.command,{cwd:join(directory,"workspace"),shell:true,detached:process.platform!=="win32",stdio:["ignore","pipe","pipe"]});
const streams=[createWriteStream(join(directory,"stdout.log")),createWriteStream(join(directory,"stderr.log"))];
const retentionBytes=64*1024*1024;
let limitExceeded=false;
for(const [index,source] of [child.stdout,child.stderr].entries()) {
  let retained=0;
  source.pipe(new Transform({transform(chunk,_encoding,done) {
    const keep=chunk.subarray(0,Math.max(0,retentionBytes-retained));
    retained+=keep.length; if(keep.length<chunk.length)limitExceeded=true;
    done(null,keep);
  }})).pipe(streams[index]);
}
const stop=()=>{try {if(process.platform==="win32")child.kill("SIGTERM");else process.kill(-child.pid,"SIGTERM");}catch{}};
let escalation;
const terminate=()=>{stop();escalation??=setTimeout(()=>{try{if(process.platform==="win32")child.kill("SIGKILL");else process.kill(-child.pid,"SIGKILL");}catch{}},5000);};
const poll=setInterval(()=>{void access(join(directory,"cancel")).then(()=>{cancelled=true;terminate();}).catch(()=>{});},250);
const timeout=spec.timeoutMs?setTimeout(()=>{timedOut=true;terminate();},spec.timeoutMs):undefined;
let failure;
child.on("error",error=>{failure=error.message;});
const finished=new Promise(resolve=>child.once("close",code=>resolve(code)));
await atomic("started.json",{pid:process.pid,commandPid:child.pid});
const exitCode=await finished;
clearInterval(poll);clearTimeout(timeout);clearTimeout(escalation);
await Promise.all(streams.map(stream=>stream.closed?undefined:new Promise(resolve=>stream.once("close",resolve))));
await atomic("result.json",{status:cancelled?"cancelled":timedOut?"timed_out":exitCode===0?"succeeded":"failed",exitCode,error:failure,limitExceeded});
