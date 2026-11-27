import { useEffect, useRef, useState, type MouseEventHandler, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowDownToLine, AudioLines, FolderOpen, ImagePlus, LoaderCircle, Pencil, Play, RefreshCw, Sparkles, Star, Trash2, Users } from "lucide-react";
import { ApiError,type GraphAgent } from "../../lib/api";
import type { ProductionAgentMedia, ProductionAgentMediaLibrary } from "../../lib/production-api";
import { recoverAgentProductionMedia } from "../../lib/production-api";
import { AUTH_CHANGED_EVENT } from "../../lib/auth-storage";
import { agentMediaRecoveryScope,readAgentMediaRecoveries,rememberAgentMediaRecovery,forgetAgentMediaRecovery } from "../../lib/production-agent-media-recovery";
import { Button } from "../ui/Button";
import "../../styles/production-agent-library.css";
import { ProductionAgentImageTasks } from "./ProductionAgentImageTasks";

export type ProductionMediaEntry = {
  id: string | number | null;
  mediaType: string;
  fileName?: string | null;
  url?: string | null;
  view?: string | null;
  purpose?: string | null;
  isOriginal?: boolean;
  isPrimary?: boolean;
};

export type ProductionMediaMetadata = { view: string; purpose: string };
export type ProductionMediaGenerationInput = ProductionMediaMetadata & { prompt: string };
type MediaOperation = "upload" | "generate" | "primary" | "edit" | "delete";
type OperationState = { busy: MediaOperation | null; error: string; notice: string };

export function ProductionRecordingPlayer({ url, label }: { url: string; label: string }) {
  return <audio className="production-recording-player" src={url} controls preload="none" aria-label={label} />;
}

export function ProductionMediaLibraryPreview({ entry, label, onPreview }: {
  entry: Pick<ProductionMediaEntry, "mediaType" | "url" | "fileName">;
  label: string;
  onPreview?: MouseEventHandler<HTMLButtonElement>;
}) {
  const mediaLabel = entry.fileName || label;
  const content = entry.mediaType === "image" && entry.url ? <img src={entry.url} alt={onPreview ? "" : mediaLabel} loading="lazy" />
    : entry.mediaType === "video" && entry.url ? <video src={entry.url} controls={!onPreview} preload="metadata" aria-hidden={onPreview ? true : undefined} aria-label={onPreview ? undefined : mediaLabel} />
      : entry.mediaType === "audio" && entry.url ? (onPreview ? <AudioLines aria-hidden="true" /> : <ProductionRecordingPlayer url={entry.url} label={mediaLabel} />)
        : <span><ArrowDownToLine size={16} />媒体原件</span>;
  if (onPreview) return <button type="button" className="production-media-library__preview" aria-label={`预览 ${label}`} onClick={onPreview}>
    {content}{entry.mediaType === "video" && <Play className="production-media-library__play" aria-hidden="true" />}
  </button>;
  return <div className="production-media-library__preview">{content}</div>;
}

/** Shared controlled prompt/view/purpose form and media card grid for all production asset libraries. */
export function ProductionMediaLibrary<T extends ProductionMediaEntry>(props: {
  title: string;
  description: string;
  entries: readonly T[];
  loading: boolean;
  error?: string;
  prompt: string;
  view: string;
  purpose: string;
  onPromptChange?: (value: string) => void;
  onViewChange: (value: string) => void;
  onPurposeChange: (value: string) => void;
  uploadAccept?: string;
  onUpload: (file: File, metadata: ProductionMediaMetadata) => Promise<void>;
  onGenerate?: (input: ProductionMediaGenerationInput) => Promise<void>;
  onDiscuss?: (input: ProductionMediaGenerationInput) => void;
  generationNotice?: string;
  /** Same-Agent gallery target; scene/prop libraries retain their project jobs. */
  agentUid?: string;
  onSetPrimary?: (entry: T) => Promise<void>;
  onEditEntry?: (entry: T, patch: ProductionMediaMetadata) => Promise<void>;
  onDeleteEntry?: (entry: T) => Promise<void>;
  onPickFromLibrary?: () => void;
  onReplaceFromLibrary?: (entry: T) => void;
  promptControls?: ReactNode;
  onAdopt: (entry: T) => void;
  onReplace?: (entry: T) => void;
  onRefresh?: () => Promise<void>;
  settingsHref?: string;
  adoptLabel?: string;
  replaceLabel?: string;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [operation, setOperation] = useState<OperationState>({ busy: null, error: "", notice: "" });
  const [editingEntry, setEditingEntry] = useState<{ id: string | number; view: string; purpose: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | number | null>(null);
  const [generationRevision,setGenerationRevision] = useState(0);
  const [,setAuthRevision]=useState(0);
  useEffect(()=>{const changed=()=>setAuthRevision(value=>value+1);window.addEventListener(AUTH_CHANGED_EVENT,changed);return()=>window.removeEventListener(AUTH_CHANGED_EVENT,changed);},[]);
  const recoveryScope=props.agentUid?agentMediaRecoveryScope(props.agentUid):null;
  const scopeKey=recoveryScope?.key;
  const [recovery,setRecovery] = useState<{key:string|undefined;ids:string[]}>(()=>({key:scopeKey,ids:recoveryScope?readAgentMediaRecoveries(recoveryScope):[]}));
  const currentScopeKey=useRef(scopeKey);currentScopeKey.current=scopeKey;
  useEffect(()=>{
    setOperation({busy:null,error:"",notice:""});
    setRecovery({key:scopeKey,ids:recoveryScope?readAgentMediaRecoveries(recoveryScope):[]});
  },[scopeKey]);
  const recoveryId=recovery.key===scopeKey?recovery.ids[0]:undefined;
  const run = async (busy: MediaOperation, success: string, action: () => Promise<void>) => {
    const actionScope=recoveryScope;
    setOperation({ busy, error: "", notice: "" });
    try {
      await action();
      if(currentScopeKey.current!==actionScope?.key)return;
      setOperation({ busy: null, error: "", notice: success });
    } catch (error) {
      if(actionScope && error instanceof ApiError){
        const payload=error.payload as {error?:{recoveryId?:unknown}}|undefined;
        if(typeof payload?.error?.recoveryId === "string"){
          const ids=rememberAgentMediaRecovery(actionScope,payload.error.recoveryId);
          if(currentScopeKey.current===actionScope.key)setRecovery({key:actionScope.key,ids});
        }
      }
      if(currentScopeKey.current!==actionScope?.key)return;
      setOperation({ busy: null, error: error instanceof Error ? error.message : "媒体操作失败", notice: "" });
    }
  };
  const upload = async (file?: File) => {
    if (!file) return;
    await run("upload", "原件已保存到素材库。", async () => {
      await props.onUpload(file, { view: props.view.trim(), purpose: props.purpose.trim() });
      await props.onRefresh?.();
    });
  };
  const generate = async () => {
    const onGenerate = props.onGenerate;
    if (!onGenerate || !props.prompt.trim()) return;
    await run("generate", props.generationNotice ?? (props.agentUid ? "图片任务已提交；原件完成后回到同一 Agent 图库。" : "生成原件已保存到素材库。"), async () => {
      try {
        await onGenerate({ prompt: props.prompt.trim(), view: props.view.trim(), purpose: props.purpose.trim() });
        await props.onRefresh?.();
      } finally { setGenerationRevision(value=>value+1); }
    });
  };
  const setPrimary = async (entry: T) => {
    if (!props.onSetPrimary) return;
    await run("primary", "主形象已更新；已有作品引用保持不变。", async () => {
      await props.onSetPrimary!(entry);
      await props.onRefresh?.();
    });
  };
  const saveEdit = async (entry: T) => {
    if (!props.onEditEntry || !editingEntry) return;
    await run("edit", "素材信息已更新。", async () => {
      await props.onEditEntry!(entry, { view: editingEntry.view.trim(), purpose: editingEntry.purpose.trim() });
      setEditingEntry(null);
      await props.onRefresh?.();
    });
  };
  const removeEntry = async (entry: T) => {
    if (!props.onDeleteEntry) return;
    await run("delete", "已从角色图库移除该素材。", async () => {
      await props.onDeleteEntry!(entry);
      setConfirmDeleteId(null);
      await props.onRefresh?.();
    });
  };

  return <div className="production-media-library">
    <header className="production-media-library__heading"><strong>{props.title}</strong><small>{props.description}</small></header>
    <div className="production-media-library__form">
      <label><span>视角 / 用途</span><input value={props.view} onChange={(event) => props.onViewChange(event.currentTarget.value)} placeholder="如：正面、侧面、全身" /></label>
      <label><span>资源用途</span><input value={props.purpose} onChange={(event) => props.onPurposeChange(event.currentTarget.value)} placeholder="如：角色定妆、场景参考" /></label>
      <div className="production-media-library__actions">
        <input ref={fileInput} type="file" accept={props.uploadAccept ?? "image/*,video/*,audio/*"} aria-label={`选择${props.title}原件`} onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; void upload(file); }} />
        <Button size="sm" variant="secondary" disabled={operation.busy !== null} onClick={() => fileInput.current?.click()}><ImagePlus size={14} />{operation.busy === "upload" ? "上传中…" : "上传原件"}</Button>
        {props.onPickFromLibrary ? <Button size="sm" variant="ghost" disabled={operation.busy !== null} onClick={props.onPickFromLibrary}><FolderOpen size={14} />从素材库选择</Button> : null}
      </div>
      {props.onGenerate && <>
        {props.promptControls}
        <label><span>生成指令</span><textarea value={props.prompt} onChange={(event) => props.onPromptChange?.(event.currentTarget.value)} rows={4} placeholder="描述要生成的图片或媒体；只有点击生成才提交任务。" /></label>
        <small>一期使用现有云端 AI 生图设置；ComfyUI 后续接入。查看、选用和加入画布都不会触发生图。</small>
        <Button size="sm" variant="secondary" disabled={operation.busy !== null || !props.prompt.trim()} onClick={() => void generate()}><Sparkles size={14} />{operation.busy === "generate" ? "生成中…" : "云端生成到素材库"}</Button>
      </>}
      {props.onDiscuss && <div className="production-media-library__actions">
        <Button size="sm" variant="secondary" onClick={() => props.onDiscuss?.({ prompt: props.prompt, view: props.view, purpose: props.purpose })}><Sparkles size={14} />交给制作 Agent</Button>
        {props.onRefresh && <Button size="sm" variant="ghost" aria-label="刷新素材" disabled={props.loading} onClick={() => { setGenerationRevision(value => value + 1); void props.onRefresh?.(); }}><RefreshCw size={14} /></Button>}
      </div>}
      {props.settingsHref ? <Link className="production-media-library__settings" to={props.settingsHref}>管理图片模型设置</Link> : null}
    </div>
    {operation.error ? <small className="production-media-library__error" role="alert">媒体操作失败：{operation.error}</small> : null}
    {recoveryScope && recoveryId ? <Button size="sm" variant="ghost" disabled={operation.busy!==null} onClick={()=>void run("upload","已保存原件已恢复到同一 Agent 图库。",async()=>{
      await recoverAgentProductionMedia(recoveryScope.agentUid,recoveryId);
      const ids=forgetAgentMediaRecovery(recoveryScope,recoveryId);
      if(currentScopeKey.current===recoveryScope.key)setRecovery({key:recoveryScope.key,ids});
      await props.onRefresh?.();
    })}>恢复已上传原件{recovery.ids.length>1?`（${recovery.ids.length}）`:""}</Button> : null}
    {operation.notice ? <small className="production-media-library__notice" role="status">{operation.notice}</small> : null}
    {props.agentUid ? <ProductionAgentImageTasks key={scopeKey} agentUid={props.agentUid} revision={generationRevision} onCompleted={props.onRefresh} /> : null}
    {props.error ? <div className="production-media-library__error" role="alert">素材库读取失败：{props.error}{props.onRefresh ? <Button size="sm" variant="ghost" onClick={() => void props.onRefresh?.()}>重试</Button> : null}</div> : null}
    {props.loading ? <small className="production-media-library__status" role="status"><LoaderCircle size={13} />正在读取素材…</small> : null}
    <div className="production-media-library__grid">{props.entries.map((entry, index) => {
      const usable = entry.id !== null && ["image", "video", "audio"].includes(entry.mediaType);
      const isEditing = entry.id !== null && editingEntry?.id === entry.id;
      const isConfirmingDelete = entry.id !== null && confirmDeleteId === entry.id;
      return <article key={`${entry.id ?? "legacy"}:${index}`} className="production-media-library__item">
        <ProductionMediaLibraryPreview entry={entry} label={props.title} />
        {isEditing ? <div className="production-media-library__edit-fields">
          <input aria-label="编辑视角" value={editingEntry.view} onChange={(event) => setEditingEntry({ ...editingEntry, view: event.currentTarget.value })} placeholder="视角（如：正面）" />
          <input aria-label="编辑用途" value={editingEntry.purpose} onChange={(event) => setEditingEntry({ ...editingEntry, purpose: event.currentTarget.value })} placeholder="用途（如：角色定妆）" />
          <div className="production-media-library__item-actions">
            <Button size="sm" variant="primary" disabled={operation.busy !== null} onClick={() => void saveEdit(entry)}>保存</Button>
            <Button size="sm" variant="ghost" disabled={operation.busy !== null} onClick={() => setEditingEntry(null)}>取消</Button>
          </div>
        </div> : <>
          <small>{entry.view || entry.purpose || entry.mediaType}{entry.isOriginal === false ? " · 历史缩略图" : ""}</small>
          <div className="production-media-library__item-actions">
            {usable ? <Button size="sm" variant="secondary" onClick={() => props.onAdopt(entry)}>{props.adoptLabel ?? "加入画布"}</Button> : <small>无可读取的原件 ID</small>}
            {props.onReplace && usable ? <Button size="sm" variant="ghost" onClick={() => props.onReplace?.(entry)}>{props.replaceLabel ?? "替换所选节点"}</Button> : null}
            {props.onSetPrimary && entry.mediaType === "image" && entry.id !== null ? <Button size="sm" variant="ghost" disabled={operation.busy !== null || entry.isPrimary} aria-pressed={entry.isPrimary} onClick={() => void setPrimary(entry)}><Star size={12} />{entry.isPrimary ? "主形象" : "设为主形象"}</Button> : null}
            {props.onEditEntry && entry.id !== null ? <Button size="sm" variant="ghost" disabled={operation.busy !== null} onClick={() => { setConfirmDeleteId(null); setEditingEntry({ id: entry.id!, view: entry.view ?? "", purpose: entry.purpose ?? "" }); }}><Pencil size={12} />编辑</Button> : null}
            {props.onReplaceFromLibrary && entry.id !== null ? <Button size="sm" variant="ghost" disabled={operation.busy !== null} onClick={() => props.onReplaceFromLibrary?.(entry)}><RefreshCw size={12} />素材库更换</Button> : null}
            {props.onDeleteEntry && entry.id !== null ? (isConfirmingDelete ? <>
              <Button size="sm" variant="primary" disabled={operation.busy !== null} onClick={() => void removeEntry(entry)}>确认删除</Button>
              <Button size="sm" variant="ghost" disabled={operation.busy !== null} onClick={() => setConfirmDeleteId(null)}>取消</Button>
            </> : <Button size="sm" variant="ghost" disabled={operation.busy !== null} onClick={() => { setEditingEntry(null); setConfirmDeleteId(entry.id!); }}><Trash2 size={12} />删除</Button>) : null}
          </div>
        </>}
      </article>;
    })}</div>
    {!props.entries.length && !props.loading ? <p className="production-media-library__empty">暂无素材</p> : null}
  </div>;
}

/** Agent picker plus the shared media library. Selection is read-only until the user chooses an action. */
export function ProductionAgentLibrary(props: {
  mode: "actors" | "characters";
  agents: readonly GraphAgent[];
  agentsLoading: boolean;
  agentsError: string;
  agentsHasMore: boolean;
  agentQuery: string;
  onAgentQueryChange: (query: string) => void;
  onLoadMoreAgents: () => void;
  boundAgentUids: readonly string[];
  selectedAgentUid: string;
  onSelectAgent: (uid: string) => void;
  onBindAgent: (uid: string) => void;
  libraries: Readonly<Record<string, ProductionAgentMediaLibrary>>;
  libraryErrors: Readonly<Record<string, string>>;
  libraryLoading: boolean;
  onRefreshLibrary: (uid: string) => Promise<void>;
  view: string;
  purpose: string;
  onViewChange: (value: string) => void;
  onPurposeChange: (value: string) => void;
  selectedNodeAgentUid?: string;
  onAddAgentToCanvas: (uid: string) => void;
  onAddMediaToCanvas: (uid: string, media: ProductionAgentMedia) => void;
  onReplaceSelectedMedia: (uid: string, media: ProductionAgentMedia) => void;
  onSetPrimaryMedia: (uid: string, mediaId: number) => Promise<void>;
  onUploadMedia: (uid: string, file: File, metadata: ProductionMediaMetadata) => Promise<void>;
  onDiscussMedia: (agent: { uid: string; name: string }, input: ProductionMediaGenerationInput) => void;
}) {
  const {
    mode, agents, agentsLoading, agentsError, agentsHasMore, agentQuery, onAgentQueryChange, onLoadMoreAgents,
    boundAgentUids, selectedAgentUid, onSelectAgent, onBindAgent, libraries, libraryErrors, libraryLoading,
    onRefreshLibrary, selectedNodeAgentUid, onAddAgentToCanvas, onAddMediaToCanvas, onReplaceSelectedMedia,
    onSetPrimaryMedia, onUploadMedia, onDiscussMedia, view, purpose,
  } = props;
  const agent = agents.find((item) => item.uid === selectedAgentUid);
  const library = selectedAgentUid ? libraries[selectedAgentUid] : undefined;
  const name = agent?.name ?? library?.name ?? selectedAgentUid;
  const agentBound = boundAgentUids.includes(selectedAgentUid);

  useEffect(() => {
    if (!selectedAgentUid && boundAgentUids.length) onSelectAgent(boundAgentUids[0]!);
  }, [boundAgentUids, onSelectAgent, selectedAgentUid]);

  return <section className="production-agent-library" aria-label={mode === "actors" ? "演员库与角色图库" : "角色设计与角色图库"}>
    <header className="production-agent-library__intro">
      <div className="production-agent-library__icon"><Users size={17} /></div>
      <div><strong>{mode === "actors" ? "演员库" : "角色设计"}</strong><small>人物身份始终引用原 Agent；图片与声音归属同一图库。</small></div>
    </header>
    <label className="production-agent-library__search"><span>查找可访问的 Agent</span>
      <input value={agentQuery} onChange={(event) => onAgentQueryChange(event.currentTarget.value)} placeholder="按人物名称搜索" aria-label="搜索 Agent" />
    </label>
    {agentsLoading ? <small className="production-agent-library__status" role="status"><LoaderCircle size={13} />读取 Agent 目录…</small> : null}
    {agentsError ? <small className="production-agent-library__error" role="alert">Agent 目录读取失败：{agentsError}</small> : null}
    {(agents.length || Object.keys(libraries).length) ? <div className="production-agent-library__directory" role="listbox" aria-label="选择 Agent 查看图库">
      {[...new Map([
        ...Object.entries(libraries).map(([uid, item]) => [uid, { uid, name: item.name, portraitUrl: null, bookTitle: undefined as string | undefined }] as const),
        ...agents.flatMap((item) => item.uid ? [[item.uid, { uid: item.uid, name: item.name, portraitUrl: item.portraitUrl, bookTitle: item.bookTitle }] as const] : []),
      ]).values()].map((item) => <button key={item.uid} type="button" role="option" aria-selected={selectedAgentUid === item.uid}
        className={`production-agent-library__directory-item${selectedAgentUid === item.uid ? " is-selected" : ""}`} onClick={() => onSelectAgent(item.uid)}>
        {item.portraitUrl ? <img src={item.portraitUrl} alt="" loading="lazy" /> : <span aria-hidden="true"><Users size={14} /></span>}
        <span><strong>{item.name}</strong><small>{[boundAgentUids.includes(item.uid) ? "本集已选" : "原 Agent", item.bookTitle].filter(Boolean).join(" · ")}</small></span>
      </button>)}
    </div> : null}
    {agentsHasMore ? <Button size="sm" variant="ghost" disabled={agentsLoading} onClick={onLoadMoreAgents}>加载更多 Agent</Button> : null}
    {selectedAgentUid && (agent || library) ? <>
      <article className="production-agent-library__identity">
        {agent?.portraitUrl ? <img src={agent.portraitUrl} alt="" /> : <span aria-hidden="true"><Users size={18} /></span>}
        <div><strong>{name}</strong><small>UID：{selectedAgentUid}</small></div>
        <Button size="sm" variant="secondary" onClick={() => onAddAgentToCanvas(selectedAgentUid)}>加入画布</Button>
        {!agentBound ? <Button size="sm" variant="secondary" onClick={() => onBindAgent(selectedAgentUid)}>选用角色 · 加入本集</Button>
          : <span className="production-agent-library__bound">已加入本集</span>}
      </article>
      <ProductionMediaLibrary
        agentUid={selectedAgentUid}
        title="同源 Agent 图库" description={`${library?.name ?? name} 的图片、视频与声音；设主形象不改变作品既有引用。`}
        entries={library?.media ?? []} loading={libraryLoading && !library} error={libraryErrors[selectedAgentUid]}
        prompt="" view={view} purpose={purpose}
        onViewChange={props.onViewChange} onPurposeChange={props.onPurposeChange}
        onUpload={(file, metadata) => onUploadMedia(selectedAgentUid, file, metadata)}
        onDiscuss={input => onDiscussMedia({ uid: selectedAgentUid, name }, input)}
        onRefresh={() => onRefreshLibrary(selectedAgentUid)}
        settingsHref="/settings/models"
        onSetPrimary={(media) => media.id === null ? Promise.resolve() : onSetPrimaryMedia(selectedAgentUid, Number(media.id))}
        onAdopt={(media) => onAddMediaToCanvas(selectedAgentUid, media)}
        onReplace={selectedNodeAgentUid === selectedAgentUid ? (media) => onReplaceSelectedMedia(selectedAgentUid, media) : undefined}
      />
    </> : <p className="production-agent-library__empty">选择人物后查看同一 Agent 的图库和音频资料。</p>}
  </section>;
}
