/**
 * 剧场右栏「角色」页签：本场在场角色的档案卡 + 名单。
 * 名单按剧情权重排序，显示权重条与本场发言数；点名单切换档案卡，档案卡可单独聊或看完整档案。
 */
import { useMemo, useState } from "react";
import { FileText, MessageCircle } from "lucide-react";
import type { TheaterMember } from "../../lib/sim-theater";
import { agentTypeOf } from "../../types/experts";
import { AgentAvatar } from "./AgentAvatar";

export function CastView({ members, speaking, onChat, onOpenProfile }: {
  members: readonly TheaterMember[];
  speaking?: string | null;
  onChat: (name: string) => void;
  onOpenProfile: (target: { kind: "agent"; name: string }) => void;
}) {
  const sorted = useMemo(() => [...members].sort((a, b) => b.plotWeight - a.plotWeight || b.speeches - a.speeches), [members]);
  const [picked, setPicked] = useState<string | null>(null);
  const focus = sorted.find(m => m.id === picked) ?? sorted.find(m => m.name === speaking) ?? sorted[0];
  if (!focus) return <p className="prod-empty">这一场还没有角色上场。</p>;
  const type = agentTypeOf(focus.agentType);
  return <div className="cast-view">
    <section className="cast-card">
      <AgentAvatar name={focus.name} hue={focus.hue} agentType={focus.agentType} portraitUrl={focus.portraitUrl ?? undefined} size="lg" />
      <h3>{focus.name}</h3>
      <p className="cast-type">{type.label}{focus.status === "online" ? " · 在场" : ""}</p>
      <div className="cast-weight"><span>剧情权重</span><i><b style={{ width: `${Math.min(100, focus.plotWeight)}%` }} /></i><em>{focus.plotWeight}</em></div>
      {focus.bio && <p className="cast-bio">{focus.bio}</p>}
      <div className="cast-actions">
        <button type="button" onClick={() => onChat(focus.id)}><MessageCircle size={14} />单独聊</button>
        <button type="button" onClick={() => onOpenProfile({ kind: "agent", name: focus.id })}><FileText size={14} />完整档案</button>
      </div>
    </section>
    <div className="cast-list-head"><span>本场在场 {sorted.length}</span><span>权重 · 发言</span></div>
    <ul className="cast-list">{sorted.map(m => <li key={m.id}>
      <button type="button" className={`${m.id === focus.id ? "is-on" : ""}${m.name === speaking ? " is-speaking" : ""}`} onClick={() => setPicked(m.id)}>
        <AgentAvatar name={m.name} hue={m.hue} agentType={m.agentType} portraitUrl={m.portraitUrl ?? undefined} size="sm" />
        <span className="cast-n"><b>{m.name}</b><small>{agentTypeOf(m.agentType).label}{m.name === speaking ? " · 正在说" : ""}</small></span>
        <i className="cast-w"><b style={{ width: `${Math.min(100, m.plotWeight)}%` }} /></i>
        <em>{m.speeches}</em>
      </button>
    </li>)}</ul>
  </div>;
}
