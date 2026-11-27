import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AudioLines, BookOpen, Box, Brain, ChevronRight, Goal, History, Image, Loader2, Radio, Shield, Smile, Sparkles, UserRound, Users, Wrench, X } from "lucide-react";
import { generateCover, type GraphAgent } from "../../lib/api";
import type { ExpertTeamView } from "../../lib/general-agent-api";
import type { ProductionAgentMediaLibrary } from "../../lib/production-api";
import { ProductionMediaLibraryPreview } from "../production/ProductionAgentLibrary";
import { AgentAvatar } from "../simulation/AgentAvatar";
import { hueOf } from "../../lib/sim-theater";
import { agentTypeOf, tierLabel } from "../../types/experts";
import { Button } from "../ui/Button";
import { useAgentDossier } from "./use-agent-dossier";
import "../../styles/agent-dossier.css";

export const AGENT_DOSSIER_SECTIONS = [
  { id: "identity", label: "身份与人格", icon: UserRound }, { id: "images", label: "形象图库", icon: Image },
  { id: "voice", label: "声音与音色", icon: AudioLines }, { id: "motion", label: "动作与表情", icon: Smile },
  { id: "avatar", label: "2D / 3D 化身", icon: Box }, { id: "memory", label: "独立记忆", icon: Brain },
  { id: "skills", label: "知识、技能与工具", icon: Wrench }, { id: "tasks", label: "目标与任务", icon: Goal },
  { id: "relations", label: "关系与团队", icon: Users }, { id: "runtime", label: "感知、设备与运行", icon: Radio },
  { id: "history", label: "成长与作品选用", icon: History }, { id: "ownership", label: "归属与设置", icon: Shield },
] as const;
type SectionId = typeof AGENT_DOSSIER_SECTIONS[number]["id"];
export interface AgentDossierProps {
  uid: string; name: string; profile?: GraphAgent | null; media?: ProductionAgentMediaLibrary; teams?: readonly ExpertTeamView[];
  onClose: () => void; onChat?: (name: string) => void; onPortrait?: (uid: string, url: string | null) => void;
  onOpenMedia?: (kind: "image" | "voice") => void; onGenerateImage?: () => void; onCreateVoice?: () => void;
}
function Empty({ children, pending = false }: { children: ReactNode; pending?: boolean }) {
  return <div className="agent-dossier-empty">{pending && <span className="agent-dossier-status">待接入</span>}<p>{children}</p></div>;
}
function Fields({ values }: { values: readonly (readonly [string, string | undefined])[] }) {
  return <dl className="agent-dossier-fields">{values.filter(([, value]) => value?.trim()).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}
function Lines({ label, values }: { label: string; values?: readonly string[] }) {
  return values?.length ? <section className="agent-dossier-list"><h4>{label}</h4><ul>{values.map((value, index) => <li key={index}>{value}</li>)}</ul></section> : null;
}
const taskLabels: Record<string, string> = { queued: "等待执行", running: "执行中", completed: "已交稿", needs_input: "需要补充", failed: "执行失败", cancelled: "已停止" };

/** Complete dossier of the existing Agent. Capability sections never manufacture data or start a task on open. */
export function AgentDossier(props: AgentDossierProps) {
  const data = useAgentDossier(props.uid, props.profile, props.media);
  const [section, setSection] = useState<SectionId>("identity"), [drawing, setDrawing] = useState(false), [drawError, setDrawError] = useState("");
  const [portrait, setPortrait] = useState<{ uid: string; url: string | null }>();
  const dialog = useRef<HTMLDivElement>(null), headingId = useId(), panelId = useId();
  const profile = data.profile, name = profile?.name || props.name, journey = profile?.journey;
  const media = data.media?.media ?? [], images = media.filter(item => item.mediaType === "image"), voices = media.filter(item => ["audio", "voice"].includes(item.mediaType));
  const motions = media.filter(item => item.mediaType === "video" || /动作|表情/.test(`${item.view} ${item.purpose}`));
  const teams = props.teams?.filter(team => team.members.some(member => member.agentUid === props.uid)) ?? [];
  const tasks = teams.flatMap(team => team.tasks.filter(task => task.agentUid === props.uid).map(task => ({ ...task, teamTitle: team.title })));
  const photo = portrait?.uid === props.uid ? portrait.url : images.find(item => item.isPrimary && item.url)?.url ?? profile?.portraitUrl ?? images.find(item => item.url)?.url;
  const current = AGENT_DOSSIER_SECTIONS.find(item => item.id === section)!;
  const type = profile?.agentType ? agentTypeOf(profile.agentType)?.label : "";
  useEffect(() => { setSection("identity"); setDrawError(""); }, [props.uid]);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLButtonElement>("[data-dossier-close]")?.focus();
    return () => { if (before?.isConnected) before.focus(); };
  }, []);
  const generate = async () => {
    if (props.onGenerateImage) { props.onGenerateImage(); return; }
    setDrawing(true); setDrawError("");
    try { const result = await generateCover("agent", props.uid); setPortrait({ uid: props.uid, url: result.url }); props.onPortrait?.(props.uid, result.url); data.retry(); }
    catch (error) { setDrawError(error instanceof Error ? error.message : "画像生成失败"); }
    finally { setDrawing(false); }
  };
  const content = (): ReactNode => {
    switch (section) {
      case "identity": return <><Fields values={[["人设", profile?.persona], ["背景", profile?.bio], ["外貌", profile?.appearance], ["行为", profile?.behavior], ["冲突", profile?.conflict]]} />{!profile?.persona && !profile?.bio && !profile?.appearance && <Empty>这个 Agent 还没有补充身份档案。</Empty>}{Boolean(profile?.flowTags?.length) && <div className="agent-dossier-tags">{profile!.flowTags.map(tag => <span key={tag}>{tag}</span>)}</div>}</>;
      case "images": return <><div className="agent-dossier-actions">{props.onOpenMedia && <Button size="sm" onClick={() => props.onOpenMedia?.("image")}>管理形象图库<ChevronRight size={13} /></Button>}<Button size="sm" disabled={drawing} onClick={() => void generate()}>{drawing ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}生成画像</Button></div>{data.mediaError ? <p role="alert">{data.mediaError}</p> : !images.length && <Empty>尚未上传或生成形象。形象会保存到同一个 Agent 的图库。</Empty>}<div className="agent-dossier-gallery">{images.map(item => <figure key={item.id ?? item.url}><ProductionMediaLibraryPreview entry={item} label={name} /><figcaption>{item.view || item.fileName || "角色形象"}{item.isPrimary && <span>主图</span>}</figcaption></figure>)}</div></>;
      case "voice": return <><div className="agent-dossier-actions">{props.onOpenMedia && <Button size="sm" onClick={() => props.onOpenMedia?.("voice")}>打开声音库<ChevronRight size={13} /></Button>}{props.onCreateVoice && <Button size="sm" onClick={props.onCreateVoice}><AudioLines size={13} />生成／录制音色</Button>}</div>{!voices.length && <Empty>尚无声音资料。可保存角色录音或音色引用；实际使用取决于所选声音／视频模型。</Empty>}<div className="agent-dossier-audios">{voices.map((item, index) => <article key={item.id ?? index}><strong>{item.view || item.fileName || "角色声音"}</strong>{item.url ? <ProductionMediaLibraryPreview entry={{ ...item, mediaType: "audio" }} label={`${name}声音预览`} /> : <p>已登记音色引用，声音服务接入后可试听。</p>}{item.purpose && <small>{item.purpose}</small>}</article>)}</div></>;
      case "motion": return <>{!motions.length && <Empty>尚无动作或表情素材。已有动作视频、表情图片会按原媒体用途展示。</Empty>}<div className="agent-dossier-gallery">{motions.map((item, index) => <figure key={item.id ?? index}><ProductionMediaLibraryPreview entry={item} label={`${name}动作表情`} /><figcaption>{item.view || item.purpose || item.fileName}</figcaption></figure>)}</div><Empty pending>动作／表情与化身的驱动映射尚未接入。</Empty></>;
      case "avatar": return <Empty pending>可驱动的 2D／3D 化身、口型与桌面宠物尚未接入。当前头像和导演台预演不等于数字人化身。</Empty>;
      case "memory": return journey ? <><Lines label="经历" values={journey.experiences} /><Lines label="已确认的事实" values={journey.facts} /><Lines label="记住的教训" values={journey.fails} /><Lines label="关系记忆" values={journey.relations} />{![...journey.experiences, ...journey.facts, ...journey.fails, ...journey.relations].length && <Empty>当前可见档案没有记忆条目。</Empty>}</> : <Empty>当前接口没有返回可见的独立记忆。没有可见记录不代表该 Agent 没有记忆。</Empty>;
      case "skills": return <><Fields values={[["能力", profile?.abilities]]} />{journey?.skills.length ? <section className="agent-dossier-list"><h4>经历中形成的手段</h4><ul>{journey.skills.map((skill, index) => <li key={index}><strong>{skill.situation}</strong><p>{skill.tactic}</p>{skill.evidence && <small>{skill.evidence}</small>}</li>)}</ul></section> : !profile?.abilities && <Empty>当前可见档案没有能力描述或已沉淀手段。</Empty>}<Empty pending>独立知识资料、已绑定技能和可调用工具的管理接口尚未接入本档案。</Empty></>;
      case "tasks": return <><Fields values={[["长期目标", profile?.goal]]} />{!tasks.length && <Empty>当前没有提供这个 Agent 的任务记录。长期目标与实际执行任务分别管理。</Empty>}{tasks.map(task => <article className="agent-dossier-entry" key={task.id}><small>{task.teamTitle} · {taskLabels[task.status] || task.status}</small><h4>{task.instruction}</h4>{task.summary && <p>{task.summary}</p>}{task.childSessionId && <a href={`/agent/${encodeURIComponent(task.childSessionId)}`}>查看实际执行记录</a>}</article>)}</>;
      case "relations": return <><Fields values={[["关系设定", profile?.relationships]]} />{!teams.length && <Empty>当前没有提供这个 Agent 所属的任务团队。</Empty>}{teams.map(team => <article className="agent-dossier-entry" key={team.id}><h4>{team.title}</h4><p>{team.objective}</p><div className="agent-dossier-tags">{team.members.map(member => <span key={member.agentUid}>{member.role}{member.agentUid === props.uid ? " · 当前 Agent" : ""}</span>)}</div></article>)}</>;
      case "runtime": return <>{tasks.length > 0 && <section className="agent-dossier-list"><h4>当前提供的任务状态</h4><ul>{tasks.map(task => <li key={task.id}>{taskLabels[task.status] || task.status} · {task.instruction}</li>)}</ul></section>}<Empty pending>尚未接入此 Agent 的设备连接、摄像头／屏幕感知或机器人控制。任务执行状态不等于设备在线状态。</Empty></>;
      case "history": return <><Fields values={[["成长设定", profile?.growth], ["当前境界", profile?.currentRealm || profile?.realm?.current]]} />{journey?.evolutions.map((entry, index) => <article className="agent-dossier-entry" key={index}><small>{entry.at} · {entry.runs} 场经历</small><p>{entry.changes}</p></article>)}{profile?.lineage?.branchOf && <p>派生自 {profile.lineage.branchOf.fromName} · {profile.lineage.branchOf.fromTitle}</p>}{profile?.lineage?.branches.map(branch => <p key={branch.uid}>作品分身：{branch.name}</p>)}{!journey?.evolutions.length && !profile?.lineage?.branchOf && !profile?.lineage?.branches.length && <Empty>当前可见档案没有成长版本或作品分身记录。</Empty>}<p className="agent-dossier-note">作品中选用的形象与声音由该作品保存，选择不会替换此 Agent 的全局主图。</p></>;
      case "ownership": return <><Fields values={[["Agent UID", props.uid], ["来源作品", profile?.bookTitle], ["原图谱引用", profile?.graphId]]} /><Empty>所属用户与读写权限由现有账号服务管理；当前档案接口未返回可编辑的归属设置。</Empty></>;
    }
  };
  return <div className="agent-dossier-mask" onClick={props.onClose} onKeyDown={event => {
    if (event.key === "Escape") { event.stopPropagation(); props.onClose(); }
    if (event.key === "Tab") { const controls = dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled),a[href],audio[controls],[tabindex='0']"); if (!controls?.length) return; const first = controls[0], last = controls[controls.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } }
  }}><div ref={dialog} className="agent-dossier" role="dialog" aria-modal="true" aria-labelledby={headingId} onClick={event => event.stopPropagation()}>
    <header className="agent-dossier-head"><AgentAvatar name={name} hue={hueOf(props.uid)} portraitUrl={photo} agentType={profile?.agentType} size="lg" /><div><small>角色智能体 · 完整档案</small><h2 id={headingId}>{name}</h2><p>{[type, profile?.tier ? tierLabel(profile.tier) : ""].filter(Boolean).join(" · ") || "同一 Agent · 持续积累"}</p></div><button data-dossier-close type="button" className="agent-dossier-close" aria-label="关闭智能体档案" onClick={props.onClose}><X size={19} /></button></header>
    <div className="agent-dossier-workspace"><nav aria-label="智能体档案能力"><div className="agent-dossier-nav-label">档案与能力</div>{AGENT_DOSSIER_SECTIONS.map(({ id, label, icon: Icon }) => <button type="button" key={id} className={section === id ? "is-active" : ""} aria-current={section === id ? "page" : undefined} aria-controls={panelId} onClick={() => setSection(id)}><Icon size={16} /><span>{label}</span></button>)}</nav><main id={panelId} className="agent-dossier-content"><h3>{current.label}</h3>{data.loading && <p className="agent-dossier-note" role="status"><Loader2 size={13} className="spin" />正在读取同源档案…</p>}{data.profileError && <p role="alert">{data.profileError} <Button size="sm" variant="ghost" onClick={data.retry}>重试</Button></p>}{content()}{drawError && <p role="alert">{drawError}</p>}</main></div>
    <footer className="agent-dossier-foot"><span><BookOpen size={13} />档案与素材沿用同一个 Agent</span>{props.onChat && <Button size="sm" onClick={() => { props.onChat?.(name); props.onClose(); }}>与 {name} 交流<ChevronRight size={13} /></Button>}<Button size="sm" variant="ghost" onClick={props.onClose}>关闭档案</Button></footer>
  </div></div>;
}
