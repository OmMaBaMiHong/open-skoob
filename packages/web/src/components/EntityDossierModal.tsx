import { useEffect, useState } from "react";
import { ArrowLeft, Loader2 } from "lucide-react";
import { DetailModal } from "./GenreTeamDetail";
import { Button } from "./ui/Button";
import { fetchJson, type EntityDossier } from "../lib/api";
import { EntityDossierBody } from "./knowledge-graph/EntityDossierBody";
import { ProfileRegenButton } from "./knowledge-graph/ProfileRegenButton";
import "./EntityDossierModal.css";

/**
 * 实体档案模态（侧边栏资产卡「详情→」）。
 * 渲染体已抽到 EntityDossierBody 共用——图谱节点点击、悬停信息卡与这里
 * 同一份渲染，保证"同一实体同一档案"。本组件只负责模态壳与数据拉取。
 */
export function EntityDossierModal({slug,entityId,name,onClose}: {
  slug:string; entityId:string; name:string; onClose:()=>void;
}) {
  const [path,setPath]=useState([{id:entityId,name}]);
  const current=path[path.length-1]!;
  const [data,setData]=useState<EntityDossier|null>(null);
  const [error,setError]=useState(false);
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();let cancelled=false;setData(null);setError(false);
    fetchJson<EntityDossier>(`/deconstructions/${encodeURIComponent(slug)}/entities/${encodeURIComponent(current.id)}/dossier`,{signal:controller.signal,cache:"no-store"})
      .then(value=>{if(!cancelled)setData(value);}).catch(()=>{if(!cancelled)setError(true);});
    return()=>{cancelled=true;controller.abort();};
  },[slug,current.id,attempt]);
  const open=(id:string,name:string)=>setPath(previous=>[...previous,{id,name}]);

  return <DetailModal onClose={onClose}>
    {path.length>1 && <Button variant="ghost" aria-label={`返回${path[path.length-2]!.name}`} onClick={()=>setPath(previous=>previous.slice(0,-1))}><ArrowLeft size={14}/>返回{path[path.length-2]!.name}</Button>}
    <div className="dcw-stage-head"><h2>{current.name}</h2>{data && <span className="dcw-total">{data.kind}{data.plotWeight != null && data.plotWeight > 0 ? ` · 权重 ${data.plotWeight}` : ""}</span>}</div>
    {error ? <div role="alert">未能读取档案，请重试。<Button variant="ghost" onClick={()=>setAttempt(value=>value+1)}>重试</Button></div>
    : !data ? <p role="status"><Loader2 size={14} className="spin"/>正在读取档案…</p>
    : <EntityDossierBody data={data} onOpenEntity={open}
        regen={<ProfileRegenButton graphId={slug} name={current.name} onRegenerated={()=>setAttempt(value=>value+1)} />} />}
  </DetailModal>;
}
