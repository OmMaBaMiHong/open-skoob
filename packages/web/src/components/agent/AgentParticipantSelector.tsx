import { useState, type ReactNode } from "react";
import "../../styles/agent-configuration.css";
import { Button } from "../ui/Button";

export function AgentParticipantSelector({ entries,selected,onChange,disabled = false,minimum = 0,onInspect,empty }: {
  entries: { id: string;name: string;meta?: ReactNode }[];selected: readonly string[];onChange: (ids: string[]) => void;disabled?: boolean;minimum?: number;
  onInspect?: (id: string) => void;empty?: ReactNode;
}) {
  const [search,setSearch]=useState("");
  const visible=entries.filter(entry => !search.trim() || entry.name.includes(search.trim()));
  return <div className="agent-participants"><input className="search" aria-label="搜索参与角色" placeholder="搜索角色…" value={search} onChange={event => setSearch(event.target.value)} />
    <div className="roster">{visible.map(entry => {
      const checked=selected.includes(entry.id);
      return <div className={`agent${checked ? " on" : ""}`} key={entry.id}><label><input type="checkbox" checked={checked} disabled={disabled || checked && selected.length<=minimum}
        onChange={event => onChange(event.target.checked ? [...new Set([...selected,entry.id])] : selected.filter(id => id!==entry.id))} />{entry.name}{entry.meta && <span className="w">{entry.meta}</span>}</label>
        {onInspect && <Button size="sm" variant="ghost" aria-label={`查看${entry.name}画像`} onClick={() => onInspect(entry.id)}>画像</Button>}</div>;
    })}{!entries.length && <span className="hint">{empty ?? "暂无可关联角色"}</span>}{entries.length>0 && !visible.length && <span className="hint">没有匹配的角色</span>}</div>
  </div>;
}
