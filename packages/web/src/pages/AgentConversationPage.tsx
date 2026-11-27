import { CreationDraftScope } from "../components/CreationDraftScope";
import { AgentInteractionPanel } from "../components/agent/AgentInteractionPanel";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { inferGeneralPersona, type AgentDestination, type ArtifactRef, type GeneralAttachment } from "../lib/general-agent-contracts";
import { ArtifactHtmlPreview } from "../components/agent/ArtifactHtmlPreview";
import { AgentMarkdown } from "../components/agent/AgentMarkdown";
import { AgentOnboarding } from "../components/agent/AgentOnboarding";
import { SkoobLogo } from "../components/SkoobLogo";
import { fetchOfficialPersonas, ENGINE_NAMES, type PublicPersona } from "../lib/official-personas";
import { useAgentDestination } from "../hooks/use-agent-destination";
import { useAgentConversation } from "../hooks/use-agent-conversation";
import { useComposerPersonas, selectedComposerAdvisor } from "../hooks/use-composer-personas";
import { usePersonalBots } from "../hooks/use-personal-bots";
import { fetchGeneralArtifact, fetchGeneralOriginal, retryGeneralAttachment } from "../lib/general-agent-api";
import { creationNavigationState, destinationPath } from "../lib/agent-navigation";
import { readAuth } from "../lib/auth-storage";
import { EMPTY_SUMMON, type Summoned } from "../types/composer";
import "../styles/general-agent.css";

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob), link = document.createElement("a");
  link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function AttachmentResource({ sessionId, attachment, refresh }: { sessionId: string; attachment: GeneralAttachment; refresh: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const labels = { uploading: "正在上传", stored: "等待解析", parsing: "正在解析", ready: "可读取", failed: "解析失败" };
  const act = async (retry: boolean) => {
    setBusy(true); setError(null);
    try {
      if (retry) { await retryGeneralAttachment(sessionId, attachment.id, attachment.revision); await refresh(); }
      else saveBlob(await fetchGeneralOriginal(sessionId, attachment.id, attachment.revision), attachment.filename);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "附件操作失败"); }
    finally { setBusy(false); }
  };
  return <details className="ga-resource" open={attachment.status === "failed" ? true : undefined}><summary>{attachment.filename} · {labels[attachment.status]}{attachment.status === "failed" ? "，点右侧「重试解析」可就地恢复" : ""}</summary>
    <p>{(attachment.byteLength / 1024).toFixed(1)} KB · 版本 {attachment.revision}{attachment.charCount !== undefined ? ` · ${attachment.charCount.toLocaleString()} 字` : ""}</p>
    {(error || attachment.error) && <p className="ga-error">{error ?? attachment.error?.message}</p>}
    <button type="button" disabled={busy} onClick={() => void act(false)}>下载原文件</button>
    {attachment.status === "failed" && <button type="button" disabled={busy} onClick={() => void act(true)}>{busy ? "正在重试…" : "重试解析"}</button>}
  </details>;
}

function ArtifactContent({ sessionId, artifact, onClose, onUse }: { sessionId: string; artifact: ArtifactRef; onClose: () => void; onUse: () => void }) {
  const [content, setContent] = useState<{ image?: string; text?: string; binary?: boolean } | null>(null), [error, setError] = useState<string | null>(null), [preview, setPreview] = useState(false);
  const panel = useRef<HTMLElement>(null), closeButton = useRef<HTMLButtonElement>(null);
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width:800px)").matches);
  useEffect(() => {
    const query = window.matchMedia("(max-width:800px)"), change = () => setNarrow(query.matches);
    query.addEventListener("change", change); return () => query.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null; closeButton.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [artifact.id, artifact.revision]);
  useEffect(() => {
    const controller = new AbortController(); let url: string | undefined;
    setContent(null); setError(null); setPreview(false);
    void fetchGeneralArtifact(sessionId, artifact.id, artifact.revision, controller.signal).then(async blob => {
      if (controller.signal.aborted) return;
      if (/^image\/(png|jpeg|webp)$/.test(blob.type)) { url = URL.createObjectURL(blob); setContent({ image: url }); }
      else if (blob.type.startsWith("text/") || blob.type.includes("json")) { const text = await blob.text(); if (!controller.signal.aborted) setContent({ text }); }
      else setContent({ binary: true });
    }).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "产物暂不可读"); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [sessionId, artifact.id, artifact.revision]);
  const download = async () => {
    try {
      const blob = await fetchGeneralArtifact(sessionId, artifact.id, artifact.revision);
      saveBlob(blob, artifact.title);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "下载失败"); }
  };
  return <aside ref={panel} className="ga-artifact-panel" role={narrow ? "dialog" : undefined} aria-modal={narrow || undefined} aria-label="产物详情" onKeyDown={event => {
    if (!narrow || event.key !== "Tab") return;
    const controls = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe') ?? []);
    const first = controls[0], last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }}>
    <header><div><h2>{artifact.title}</h2><small>版本 {artifact.revision}</small></div><button ref={closeButton} type="button" onClick={onClose}>关闭</button></header>
    <div className="ga-artifact-actions"><button type="button" onClick={() => void download()}>下载</button><button type="button" onClick={onUse}>继续引用</button>
      {(artifact.kind === "code" || artifact.kind === "file") && <button type="button" onClick={() => setPreview(value => !value)}>{preview ? "查看文件" : "交互预览"}</button>}</div>
    {error && <p role="alert" className="ga-error">{error}</p>}
    {preview ? <ArtifactHtmlPreview sessionId={sessionId} artifact={artifact} /> : content?.image ? <img className="ga-artifact-image" src={content.image} alt={artifact.title} />
      : content?.text !== undefined ? artifact.kind === "report" ? <AgentMarkdown text={content.text} /> : <pre className="ga-artifact-text">{content.text}</pre> : content?.binary ? <p>此文件可下载后查看。</p> : !error && <p role="status">正在读取产物…</p>}
  </aside>;
}

export function AgentConversationPage() {
  const { sessionId } = useParams<{ sessionId: string }>();
  return sessionId ? <AgentConversationEntry key={sessionId} />
    : <CreationDraftScope>{id => <AgentConversationEntry key={id} draftId={id} />}</CreationDraftScope>;
}

function AgentConversationEntry({ draftId }: { draftId?: string }) {
  const { sessionId } = useParams<{ sessionId: string }>(), navigate = useNavigate();
  const location = useLocation();
  const agent = useAgentConversation({ session: { kind: "session", sessionId: sessionId ?? null },
    onSent: id => { if (id !== sessionId) navigate(`/agent/${encodeURIComponent(id)}`); } });
  const [personas, setPersonas] = useState<PublicPersona[]>([]), [selectedPersona, setSelectedPersona] = useState("auto");
  const [suggestion, setSuggestion] = useState("");
  const [personaError, setPersonaError] = useState("");
  useEffect(() => {
    let active = true;
    void fetchOfficialPersonas().then(result => { if (active) setPersonas(result.personas); }).catch(() => { if (active) setPersonaError("官方角色暂时无法读取，仍可继续普通聊天。"); });
    return () => { active = false; };
  }, []);
  const latestInput = agent.latestInput;
  const pendingBot = (location.state as { selectedBot?: { id: string; name: string; ownerId?: string; greeting?: string } } | null)?.selectedBot;
  const routedBot = pendingBot?.ownerId && pendingBot.ownerId === readAuth()?.userId ? pendingBot : undefined;
  const [selection, setSelection] = useState({ botId: routedBot?.id ?? null, directed: false });
  const botSettings = usePersonalBots(!sessionId);
  const readyBot = botSettings.view?.bots.find(item => item.enabled && item.id ===
    (selection.botId ?? (selectedPersona === "auto" && !selection.directed ? botSettings.view?.preferences.defaultSubjectId : null)));
  const botName = latestInput?.soulBot?.name ?? readyBot?.name;
  const botSubtitle = latestInput?.soulBot?.stageLabel ?? readyBot?.stageLabel;
  const explicitPersona = sessionId ? latestInput?.officialPersonaId : selectedPersona === "auto" ? undefined : selectedPersona;
  const directory = useComposerPersonas(Boolean(latestInput?.capabilityRefs.some(ref => ["persona", "template-resource", "user-agent"].includes(ref.kind))));
  const advisor = selectedComposerAdvisor(directory.items, latestInput?.capabilityRefs ?? [], explicitPersona);
  const personaId = explicitPersona ?? inferGeneralPersona(sessionId ? latestInput : undefined);
  const persona = personas.find(item => item.id === personaId) ?? (!explicitPersona ? personas.find(item => item.id === "zhushen") : undefined);
  const sender = (runId: string) => {
    const userMessage = agent.state?.messages.find(message => message.role === "user" && message.runId === runId);
    const input = agent.state?.inputs.find(input => input.messageId === userMessage?.messageId);
    if (input?.soulBot) return { id: `soul-bot:${input.soulBot.subjectId}`, name: input.soulBot.name };
    const selected = input && selectedComposerAdvisor(directory.items, input.capabilityRefs, input.officialPersonaId);
    if (selected) return { id: selected.ref.id, name: selected.name, avatarUrl: undefined };
    return input ? personas.find(item => item.id === inferGeneralPersona(input)) : persona;
  };
  const observeInitialSelection = useCallback((summoned: Summoned) => {
    const botId = summoned.caps.find(cap => cap.ref.kind === "soul-bot")?.ref.id ?? null;
    const directed = summoned.caps.some(cap => ["persona", "template-resource", "template", "user-agent", "book-team", "book-agent"].includes(cap.ref.kind));
    setSelection(previous => previous.botId === botId && previous.directed === directed ? previous : { botId, directed });
  }, []);
  const [artifact, setArtifact] = useState<ArtifactRef | null>(null), [error, setError] = useState<string | null>(null);
  const opening = useRef(false);
  const destinations = Object.values(agent.state?.tools ?? {}).filter(tool => tool.status === "succeeded" && tool.destination);
  const openDestination = useCallback(async (_callId: string, destination: AgentDestination) => {
    if (!sessionId || opening.current) return false;
    opening.current = true; setError(null);
    try {
      const state = destination.kind === "creation" && !destination.bookId ? await creationNavigationState(sessionId, destination) : undefined;
      navigate(destinationPath(destination), { state });
      return true;
    } catch (cause) { setError(cause instanceof Error ? cause.message : "打开任务失败，请重试"); return false; }
    finally { opening.current = false; }
  }, [sessionId, navigate]);
  useAgentDestination({ sessionId, state: agent.state, connection: agent.connection,
    restoreHistory: Boolean(location.state?.restoreConversation), onDestination: openDestination });
  useEffect(() => { setArtifact(null); setError(null); }, [sessionId]);
  useEffect(() => { const close = (event: KeyboardEvent) => { if (event.key === "Escape") setArtifact(null); }; window.addEventListener("keydown", close); return () => window.removeEventListener("keydown", close); }, []);
  const question = agent.question;
  const creationHeading = question?.action ? question.action.kind === "novel_creation" ? "长篇小说创作" : "短篇小说创作" : undefined;
  const useArtifact = (ref: ArtifactRef) => {
    try { agent.addReference(ref); setArtifact(null); setError(null); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "引用失败"); }
  };
  return <div className={`ga-conversation ${artifact ? "has-artifact" : ""}`}>
    <section className="ga-thread">
      <header className="ga-thread-header"><div className="ga-persona-heading">{!botName && !advisor && persona?.avatarUrl && <img src={persona.avatarUrl} alt="" className="ga-persona-avatar" />}<div><h1>{creationHeading ?? botName ?? advisor?.name ?? persona?.name ?? "主神·阿伟"}</h1><span>{agent.connection === "reconnecting" ? "正在恢复连接，已有内容保留" : creationHeading ? "在创作意图中完善需求，确认后开始生成" : botSubtitle ?? advisor?.summary ?? persona?.bio ?? "聊想法、问问题，也可以随时开始创作或拆书"}</span></div></div><Link to={sessionId ? "/agent" : "/create"}>{sessionId ? "新会话" : "返回首页"}</Link></header>
      <AgentInteractionPanel conversation={agent} sender={sender} messagesClassName="ga-messages" inputClassName="ga-input-area"
        composerOptions={{ officialPersonaId: explicitPersona, suggestion,
          ...(!sessionId ? { transport: { key: `agent:new:${draftId}` }, onSummonedChange: observeInitialSelection,
            ...(routedBot ? { initialSummoned: { ...EMPTY_SUMMON, caps: [{ ref: { kind: "soul-bot", id: routedBot.id }, label: routedBot.name }] } } : {}) } : {}) }}
        renderResource={(item, index) => item.kind === "attachment"
          ? <AttachmentResource key={index} sessionId={item.sessionId} attachment={item.resource} refresh={agent.refresh} />
          : <button className="ga-resource" type="button" key={index} onClick={() => setArtifact(item.resource)}>{item.resource.title} · v{item.resource.revision}</button>}
        beforeMessages={<>
        {!sessionId && <div className="ga-empty"><SkoobLogo variant="mascot" className="ga-brand-mascot" decorative /><h2>{botName ? `和${botName}开始新会话` : persona?.welcome ?? "把想做的事交给我"}</h2>
          {readyBot && readyBot.id === routedBot?.id && routedBot.greeting && <p className="companion-line">{routedBot.greeting}</p>}
          {!botName && <><p>选一个想交流的伙伴，也可以直接开始。</p>
          <div className="ga-persona-options" aria-label="选择官方角色"><button type="button" aria-pressed={selectedPersona === "auto"} onClick={() => setSelectedPersona("auto")}><span><strong>按场景选择</strong><small>根据本次需求安排助手</small></span></button>{personas.map(item => <button type="button" key={item.id} aria-pressed={selectedPersona === item.id} onClick={() => { setSelectedPersona(item.id); setSuggestion(""); }}>
            {item.avatarUrl && <img src={item.avatarUrl} alt="" className="ga-persona-avatar" />}<span><strong>{item.name}</strong><small>{ENGINE_NAMES[item.engine]}</small></span>
          </button>)}</div>
          <div className="ga-starters">{persona?.starters.map(text => <button type="button" key={text} onClick={() => setSuggestion(text)}>{text}</button>)}</div>
          {personaError && <p className="ga-note">{personaError}</p>}</>}
        </div>}
        {sessionId && !botName && !advisor && <p className="ga-note ga-welcome">{persona?.welcome ?? "我是阿伟，可以陪你讨论、整理材料，并协助创作或拆书。"}</p>}
        {(!sessionId || agent.state?.messages.filter(message => message.role === "user").length === 1) && <AgentOnboarding />}
        </>}
        afterMessages={<>
          {error && <p className="ga-error" role="alert">{error}</p>}
        {destinations.map(tool => <button type="button" className="ga-resource" key={tool.callId} onClick={() => void openDestination(tool.callId, tool.destination!)}>
          {tool.destination!.kind === "creation" ? "打开小说创作" : "查看拆书进度与报告"}
        </button>)}
        </>} />
    </section>
    {artifact && sessionId && <ArtifactContent sessionId={sessionId} artifact={artifact} onClose={() => setArtifact(null)} onUse={() => useArtifact(artifact)} />}
  </div>;
}
