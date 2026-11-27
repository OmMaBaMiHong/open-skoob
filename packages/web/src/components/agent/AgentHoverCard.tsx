import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AudioLines, ChevronRight, Loader2 } from "lucide-react";
import type { GraphAgent } from "../../lib/api";
import type { ProductionAgentMediaLibrary } from "../../lib/production-api";
import { hueOf } from "../../lib/sim-theater";
import { AgentAvatar } from "../simulation/AgentAvatar";
import { useAgentDossier } from "./use-agent-dossier";
import "../../styles/agent-dossier.css";

export interface AgentHoverCardProps {
  uid: string; name: string; profile?: GraphAgent | null; media?: ProductionAgentMediaLibrary; children?: ReactNode;
  onOpenProfile: () => void; onOpenMedia?: (kind: "image" | "voice") => void;
}
/** Compact identity preview. Hover never generates media, starts playback or changes a work's selected references. */
export function AgentHoverCard(props: AgentHoverCardProps) {
  const [open, setOpen] = useState(false), [position, setPosition] = useState({ left: 12, top: 12 });
  const anchor = useRef<HTMLSpanElement>(null), card = useRef<HTMLElement>(null), closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // A modal handoff can restore focus to the opener without a new user entry.
  const handedOff = useRef(false);
  const id = useId();
  const data = useAgentDossier(props.uid, props.profile, props.media, open);
  const media = data.media?.media ?? [], photo = media.find(item => item.mediaType === "image" && item.isPrimary && item.url)?.url ?? data.profile?.portraitUrl ?? media.find(item => item.mediaType === "image" && item.url)?.url;
  const voice = media.find(item => item.mediaType === "audio" && item.url);
  const cancelClose = () => { clearTimeout(closeTimer.current); };
  const hide = () => { cancelClose(); closeTimer.current = setTimeout(() => setOpen(false), 120); };
  const show = () => {
    if (handedOff.current) return;
    cancelClose(); const rect = anchor.current?.getBoundingClientRect();
    if (rect) setPosition({ left: Math.max(12, Math.min(rect.left, window.innerWidth - 308)), top: rect.bottom + 300 > window.innerHeight ? Math.max(12, rect.top - 292) : rect.bottom + 8 });
    setOpen(true);
  };
  const dismissForHandoff = () => { cancelClose(); handedOff.current = true; setOpen(false); };
  const openProfile = () => { dismissForHandoff(); props.onOpenProfile(); };
  const openMedia = (kind: "image" | "voice") => { dismissForHandoff(); props.onOpenMedia?.(kind); };
  useEffect(() => { handedOff.current = false; setOpen(false); return () => clearTimeout(closeTimer.current); }, [props.uid]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { const target = event.target as Node; if (!anchor.current?.contains(target) && !card.current?.contains(target)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } };
    const reposition = () => setOpen(false);
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape); window.addEventListener("resize", reposition); window.addEventListener("scroll", reposition, true);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); window.removeEventListener("resize", reposition); window.removeEventListener("scroll", reposition, true); };
  }, [open]);
  return <span className="agent-hover-anchor" ref={anchor} onMouseEnter={() => { handedOff.current = false; show(); }} onMouseLeave={hide} onFocus={event => {
    const from = event.relatedTarget;
    // A fresh keyboard entry remains available; focus restored from a modal is not one.
    if (from instanceof Element && !anchor.current?.contains(from) && !card.current?.contains(from) && !from.closest('[aria-modal="true"]')) handedOff.current = false;
    show();
  }} onBlur={event => { if (!card.current?.contains(event.relatedTarget as Node) && !anchor.current?.contains(event.relatedTarget as Node)) hide(); }} onClick={event => { if (!event.defaultPrevented) openProfile(); }}>
    {props.children ?? <button type="button" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} className="agent-hover-trigger"><AgentAvatar name={props.name} hue={hueOf(props.uid)} portraitUrl={photo} size="sm" /><span>{props.name}</span></button>}
    {open && createPortal(<aside ref={card} id={id} className="agent-hover-card" role="dialog" aria-label={`${props.name}档案预览`} style={position} onMouseEnter={cancelClose} onMouseLeave={hide} onFocus={cancelClose} onBlur={event => { if (!card.current?.contains(event.relatedTarget as Node) && !anchor.current?.contains(event.relatedTarget as Node)) hide(); }} onClick={event => event.stopPropagation()}>
      <button type="button" className="agent-hover-identity" onClick={openProfile}><AgentAvatar name={props.name} hue={hueOf(props.uid)} portraitUrl={photo} size="lg" /><span><strong>{data.profile?.name || props.name}</strong><small>角色智能体</small></span><ChevronRight size={16} /></button>
      <p className="agent-hover-persona">{data.profile?.persona || data.profile?.bio || (data.loading ? "正在读取人设…" : "尚未补充人设")}</p>
      {voice?.url ? <div className="agent-hover-voice"><span><AudioLines size={13} />{voice.view || voice.purpose || "角色声音"}</span><audio src={voice.url} controls preload="none" aria-label={`${props.name}声音预览`} /></div> : <p className="agent-hover-empty">{data.loading ? <><Loader2 size={12} className="spin" />正在读取角色素材…</> : data.mediaError ? "声音资料暂不可读" : "尚无可试听的角色录音"}</p>}
      {data.profileError && <p className="agent-hover-empty" role="alert">档案暂不可读 <button type="button" onClick={data.retry}>重试</button></p>}
      <div className="agent-hover-actions"><button type="button" onClick={openProfile}>查看完整档案<ChevronRight size={12} /></button>{props.onOpenMedia && <button type="button" onClick={() => openMedia("voice")}>声音库</button>}</div>
    </aside>, document.body)}
  </span>;
}
