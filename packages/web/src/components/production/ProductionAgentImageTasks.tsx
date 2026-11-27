import { useCallback,useEffect,useRef,useState } from "react";
import { cancelAgentProductionImageJob,getAgentProductionImageJob,listAgentProductionImageJobs,type AgentImageJobView } from "../../lib/production-api";
import { Button } from "../ui/Button";
const labels:Record<AgentImageJobView["status"],string>={queued:"待执行",submitting:"生成中",pending:"等待结果",completed:"已完成",failed:"失败",uncertain:"受理结果待核实",recoverable:"原件待登记",cancelled:"已停止"};
const terminal=(job:AgentImageJobView)=>["completed","failed","cancelled"].includes(job.status);
/** Job facts stay with the Agent gallery; reopening reads the same task IDs. */
export function ProductionAgentImageTasks({agentUid,revision,onCompleted}:{agentUid:string;revision:number;onCompleted?:()=>Promise<void>}) {
  const [jobs,setJobs]=useState<AgentImageJobView[]>([]),[cursor,setCursor]=useState<string|null>(null),[error,setError]=useState("");
  const currentUid=useRef(agentUid),onCompletedRef=useRef(onCompleted),completed=useRef(new Set<string>());
  currentUid.current=agentUid;onCompletedRef.current=onCompleted;
  const receive=useCallback((uid:string,items:AgentImageJobView[],replace=false)=>{
    if(currentUid.current!==uid)return;
    setJobs(prior=>replace?items:[...new Map([...prior,...items].map(item=>[item.id,item])).values()]);
    let changed=false;
    for(const item of items) if(item.status==="completed"&&!completed.current.has(item.id)){completed.current.add(item.id);changed=true;}
    if(changed)void onCompletedRef.current?.().catch(reason=>{
      if(currentUid.current===uid)setError(reason instanceof Error?reason.message:"原图已完成，图库刷新失败，请重试。");
    });
  },[]);
  const load=useCallback(async(uid:string,next?:string,signal?:AbortSignal)=>{
    try{const result=await listAgentProductionImageJobs(uid,next,signal);if(signal?.aborted||currentUid.current!==uid)return;
      receive(uid,result.jobs,!next);setCursor(result.nextCursor);setError("");
    }catch(reason){if(!signal?.aborted&&currentUid.current===uid)setError(reason instanceof Error?reason.message:"人物图片记录读取失败");}
  },[receive]);
  useEffect(()=>{
    const controller=new AbortController();setJobs([]);setCursor(null);setError("");completed.current=new Set();
    void load(agentUid,undefined,controller.signal);return()=>controller.abort();
  },[agentUid,load]);
  useEffect(()=>{if(revision)void load(agentUid);},[agentUid,revision,load]);
  const pending=jobs.filter(item=>!terminal(item)).map(item=>item.id).join(",");
  useEffect(()=>{
    if(!pending)return;
    const controller=new AbortController();
    const timer=window.setInterval(()=>{
      void Promise.all(pending.split(",").map(async id=>(await getAgentProductionImageJob(agentUid,id,controller.signal)).job))
        .then(items=>{if(!controller.signal.aborted)receive(agentUid,items);})
        .catch(reason=>{if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:"原图片任务查询失败");});
    },2500);
    return()=>{window.clearInterval(timer);controller.abort();};
  },[agentUid,pending,receive]);
  const query=async(job:AgentImageJobView,cancel=false)=>{
    try{const result=cancel?await cancelAgentProductionImageJob(agentUid,job.id):await getAgentProductionImageJob(agentUid,job.id);receive(agentUid,[result.job]);setError("");}
    catch(reason){if(currentUid.current===agentUid)setError(reason instanceof Error?reason.message:"任务操作失败");}
  };
  if(!jobs.length&&!error)return null;
  return <section aria-label="人物图片生成记录" className="production-media-library">
    <header className="production-media-library__heading"><strong>人物图片生成记录</strong><small>关闭页面后可继续查询同一任务，生成结果仍归属此 Agent。</small></header>
    {error?<p role="status" className="production-media-library__error">{error}<Button size="sm" variant="ghost" onClick={()=>void load(agentUid)}>重试</Button></p>:null}
    {jobs.map(job=><article key={job.id} className="production-media-library__item">
      <strong>#{job.id} · {labels[job.status]}</strong><small>{job.model} · {job.prompt}</small>
      {job.error?<small role="status" className="production-media-library__error">{job.error}</small>:null}
      {job.cancelReceipt?<small>{job.cancelReceipt.message}</small>:null}
      <div className="production-media-library__actions">
        {job.media?.url?<a href={job.media.url} target="_blank" rel="noreferrer">查看原图 #{job.media.id}</a>:null}
        {!terminal(job)?<><Button size="sm" variant="ghost" onClick={()=>void query(job)}>{job.status==="recoverable"?"补登记原件":"查询原任务"}</Button><Button size="sm" variant="ghost" onClick={()=>void query(job,true)}>请求停止</Button></>:null}
      </div>
    </article>)}
    {cursor?<Button size="sm" variant="ghost" onClick={()=>void load(agentUid,cursor)}>更多生成记录</Button>:null}
  </section>;
}
