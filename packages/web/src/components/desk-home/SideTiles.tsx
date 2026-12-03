import { Button, buttonClass } from "../ui/Button";
/** 脑洞轨道两侧的两块：左边狗头军师（创作顾问），右边天王分身。同属天王分身，分别提供快捷提问与原型浏览。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, UserRound } from "lucide-react";
import { fetchAgentPrototypes, fetchSkills, type AgentPrototype, type SkillInfo } from "../../lib/api";
import { apiUrl } from "../../lib/api-origin";
import { createResourceHref } from "../../lib/create-resources";
import { uiShellHref } from "../../lib/ui-shell";
import { SafeCover } from "./Showcase";
import { reducedMotion, ripple } from "./effects";

const useTicker = (count: number, ms: number, paused: boolean) => {
  const [i, setI] = useState(0);
  const saved = useRef(count); saved.current = count;
  useEffect(() => { if (count < 2 || paused || reducedMotion()) return; const id = window.setInterval(() => setI(v => (v + 1) % saved.current), ms); return () => clearInterval(id); }, [count, ms, paused]);
  return [i % Math.max(1, count), setI] as const;
};

/** 狗头军师：创作顾问。气泡里轮换它擅长的话题，点话题或"问它"把问题带进输入台。 */
export function AdvisorTile({ bookTitle, onAsk }: { bookTitle: string | null; onAsk: (text: string, skill: SkillInfo) => void }) {
  const [skill, setSkill] = useState<SkillInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetchSkills({ summary: true }).then(list => {
      if (!alive) return;
      const advisor = list.find(s => s.name === "狗头军师") ?? list.find(s => s.catalogGroup === "strategist") ?? null;
      setSkill(advisor); if (!advisor) setError("专家当前不可用，请检查可用目录。");
    }).catch(() => { if (alive) setError("专家目录暂不可用，请稍后重试。"); });
    return () => { alive = false; };
  }, []);
  const topics = useMemo(() => (skill?.triggers ?? []).filter(t => t.trim()).slice(0, 6), [skill]);
  const [hover, setHover] = useState(false);
  const [i] = useTicker(topics.length, 3600, hover);
  const name = skill?.name ?? "狗头军师";
  const ask = (topic?: string) => { if (skill) onAsk(`${topic ? `关于「${topic}」，` : ""}帮我看看${bookTitle ? `《${bookTitle}》` : "这本书"}接下来怎么写`, skill); };
  return <div className="dh-tile dh-advisor" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
    <header className="dh-head"><DogMark /><h2>{name}</h2><p>天王分身 · 创作顾问</p></header>
    <div className="dh-bubble">
      {topics.length ? <><small>它擅长</small><b key={i}>「{topics[i]}」</b></> : <span>{skill?.description ?? error ?? "正在读取专家目录…"}</span>}
    </div>
    {skill?.description && <p className="dh-advisor-desc">{skill.description.replace(/^用户(想|需要)/, "擅长")}</p>}
    <div className="dh-topics">{topics.slice(0, 4).map(t => <button type="button" key={t} onClick={e => { ripple(e); ask(t); }}>{t}</button>)}</div>
    <footer className="dh-foot"><Button surface="desk" disabled={!skill} onClick={e => { ripple(e); ask(); }}>问它<ArrowRight size={12} /></Button></footer>
  </div>;
}

/** 天王分身：人物原型，封面轮播。 */
export function PersonaTile() {
  const { search } = useLocation();
  const [items, setItems] = useState<readonly AgentPrototype[]>([]);
  useEffect(() => { let alive = true; fetchAgentPrototypes().then(list => { if (alive) setItems(list); }).catch(() => undefined); return () => { alive = false; }; }, []);
  const [hover, setHover] = useState(false);
  const [i, setI] = useTicker(items.length, 3200, hover);
  const p = items[i];
  const href = uiShellHref(createResourceHref("agent", search), search);
  return <div className="dh-tile dh-persona" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
    <header className="dh-head"><span className="dh-ic" data-tone="violet"><UserRound size={13} /></span><h2>天王分身</h2><p>{items.length ? `${items.length} 项原型` : "角色分身 · 设定分身"}</p></header>
    {p ? <Link to={href} className="dh-persona-card" key={p.id} onClick={e => ripple(e)}>
      <span className="dh-persona-img"><SafeCover src={p.coverUrl ? apiUrl(p.coverUrl) : null} title={p.name} /></span>
      <span className="dh-persona-tx"><b>{p.name}</b><small>{p.role}{p.tags?.length ? ` · ${p.tags.slice(0, 2).join(" · ")}` : ""}</small></span>
    </Link> : <p className="dh-empty">正在读取模板…</p>}
    <footer className="dh-foot"><span className="dh-dots">{items.slice(0, 6).map((it, k) => <i key={it.id} className={k === i % 6 ? "is-on" : ""} onClick={() => setI(k)} />)}</span><Link to={href} className={buttonClass({ surface: "desk" })}>挑一个<ArrowRight size={12} /></Link></footer>
  </div>;
}

function DogMark() {
  return <svg className="dh-dog" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="35" r="23" fill="var(--desk-mascot-fur)" /><path d="M12 24 20 7l8 14Z" fill="var(--desk-mascot-ear)" /><path d="M52 24 44 7l-8 14Z" fill="var(--desk-mascot-ear)" /><circle cx="24" cy="33" r="3.2" fill="var(--desk-mascot-ink)" /><circle cx="40" cy="33" r="3.2" fill="var(--desk-mascot-ink)" /><ellipse cx="32" cy="42" rx="5" ry="3.6" fill="var(--desk-mascot-ink)" /><path d="M26 48q6 5 12 0" stroke="var(--desk-mascot-ink)" strokeWidth="2" fill="none" strokeLinecap="round" /><path d="M10 19h44l-4-8H14Z" fill="var(--desk-mascot-cap)" /><rect x="28" y="7" width="8" height="5" rx="1" fill="var(--desk-mascot-crest)" /></svg>;
}
