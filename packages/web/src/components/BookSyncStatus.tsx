import { useEffect, useState } from "react";
import { fetchJson } from "../lib/api";
import { Cloud, CloudDownload, HardDrive } from "lucide-react";

export function BookStorageBadge({state,pending,error}:{state:"cloud-only"|"cloud-linked"|"local-only";pending?:boolean;error?:string}) {
  const Icon=state==="local-only"?HardDrive:state==="cloud-only"?CloudDownload:Cloud;
  const label=state==="local-only"?"仅本地":state==="cloud-only"?"云端作品":error?"同步需处理":pending?"待同步":"云端同步 · 已在本地";
  const title=error?`本地内容已保留：${error}`:state==="local-only"?"作品保存在这台电脑，还未与云端书关联。":state==="cloud-only"?"点击后读取云端数据，在本地工作台继续。":"这是同一本云端作品的本地工作区；修改是否上传由云端同步开关控制。";
  return <span data-storage-state={state} title={title}><Icon size={12} aria-hidden /> {label}</span>;
}

interface SyncState { linked:boolean; enabled:boolean; pending:boolean; error:string|null }
/** Shared by the workbench and file view; saved locally does not imply uploaded. */
export function BookSyncStatus({bookId}:{bookId?:string}) {
  const [state,setState]=useState<SyncState|null>(null);
  useEffect(()=>{
    let stopped=false;
    setState(null);
    if(!bookId || bookId.startsWith("cloud:"))return;
    const refresh=async()=>{
      try {const result=await fetchJson<SyncState>(`/books/${encodeURIComponent(bookId)}/workspace/status`);if(!stopped)setState(result);}
      catch { /* Existing deployments may not expose the local workspace endpoint yet. */ }
    };
    void refresh();const timer=setInterval(()=>void refresh(),15_000);
    return ()=>{stopped=true;clearInterval(timer);};
  },[bookId]);
  if(!state?.linked)return null;
  const message=state.error ? `本地修改已保留：${state.error}` : !state.enabled ? "本地执行 · 云端同步已关闭" : state.pending ? "本地执行 · 修改待同步" : "本地执行 · 云端同步已开启";
  return <span className="wb-engine-tag" role={state.error?"alert":"status"} title={message}>{state.error?"本地修改已保留 · 同步需处理":message}</span>;
}
