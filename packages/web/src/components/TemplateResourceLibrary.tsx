import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Eye, FilePlus2, Loader2, Pencil, Plus, RotateCw, Upload, X } from "lucide-react";
import {
  exportTemplateResource,
  fetchTemplateResource,
  fetchTemplateResources,
  forkTemplateResource,
  hasLatestTemplateCandidate,
  initialTemplateResourceVersion,
  newTemplateResourceBundle,
  parseTemplateResourceText,
  reviewTemplateResource,
  retryTemplateResource,
  saveTemplateResource,
  setTemplateResourceVisibility,
  templateResourceHistoryVersions,
  useTemplateResource,
  type TemplateResource,
  type TemplateResourceCard,
  type TemplateResourceBundle,
  type TemplateResourceScope,
  type TemplateResourceType,
  type TemplateResourceUseResult,
} from "../lib/template-resources";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton";
import { invalidateApiCache } from "../lib/api-cache";
import "../styles/template-resources.css";

interface Props {
  /** Platform management mode uses the same APIs with trusted official writes. */
  admin?: boolean;
  /** A genre shelf, or the role/world-setting shelves shown under 智能体. */
  allowedTypes?: ReadonlyArray<TemplateResourceType>;
  onUse?: (result: TemplateResourceUseResult) => void;
}

const TYPE_LABEL: Record<TemplateResourceType, string> = { genre: "流派", agent: "角色模板", setting: "设定模板" };
const TYPE_ORDER: ReadonlyArray<TemplateResourceType> = ["genre", "agent", "setting"];
const EXAMPLES: ReadonlyArray<{ type: TemplateResourceType; label: string; href: string }> = [
  { type: "agent", label: "热血主角", href: "/template-examples/hot-blooded-protagonist.json" },
  { type: "genre", label: "种田经营", href: "/template-examples/farming-management.json" },
  { type: "agent", label: "智慧导师", href: "/template-examples/wise-mentor.json" },
  { type: "genre", label: "悬疑调查", href: "/template-examples/mystery-investigation.json" },
];

interface EditorState {
  bundle: TemplateResourceBundle;
  raw: string;
  issues: string[];
  resource: TemplateResource | null;
}

function stateLabel(resource: TemplateResourceCard): string {
  const labels: Record<TemplateResource["state"], string> = {
    draft: "草稿", ingesting: "入库中", ready: "可用", failed: "入库失败",
  };
  return labels[resource.state];
}

function sourceLabel(resource: TemplateResourceCard): string {
  return resource.official ? "平台模板" : "用户模板";
}

function reviewLabel(status: string): string {
  return ({ pending: "待审核", approved: "已通过", rejected: "已驳回" } as Record<string, string>)[status] ?? status;
}

function initialBundle(type: TemplateResourceType): EditorState {
  const bundle = newTemplateResourceBundle(type);
  return { bundle, raw: "", issues: [], resource: null };
}

function versionOf(resource: TemplateResourceCard): number {
  return resource.version;
}

export function TemplateResourceLibrary({ admin = false, allowedTypes = TYPE_ORDER, onUse }: Props) {
  const allowedTypeKey = allowedTypes.join("|");
  const types = useMemo(() => {
    const allowed = new Set(allowedTypeKey.split("|"));
    return TYPE_ORDER.filter(type => allowed.has(type));
  }, [allowedTypeKey]);
  const [selectedType, setSelectedType] = useState<TemplateResourceType>(types[0] ?? "genre");
  const [scope, setScope] = useState<TemplateResourceScope>(admin ? "admin" : "public");
  const [items, setItems] = useState<TemplateResourceCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [detail, setDetail] = useState<TemplateResource | null>(null);
  const [detailLatest, setDetailLatest] = useState<TemplateResource | null>(null);
  const [detailVersion, setDetailVersion] = useState<number | "">("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [reviewReason, setReviewReason] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!types.includes(selectedType)) setSelectedType(types[0] ?? "genre");
  }, [selectedType, types]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadError("");
    fetchTemplateResources(types.length === 1 ? types[0]! : selectedType, scope)
      .then(result => { if (alive) setItems(result.items ?? []); })
      .catch(error => { if (alive) setLoadError(error instanceof Error ? error.message : "模板列表读取失败"); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [refreshKey, scope, selectedType, types]);

  const refresh = () => { invalidateApiCache("catalog"); setRefreshKey(value => value + 1); };
  const typeTitle = types.length === 1 ? TYPE_LABEL[types[0]!] : "人物原型与世界设定";

  const openEditor = (type = selectedType) => {
    setMessage(""); setEditor(initialBundle(type));
  };

  const openImport = () => fileInput.current?.click();

  const readFile = async (file?: File) => {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = await parseTemplateResourceText({ text, fileName: file.name, fallbackType: selectedType });
      const editorTypes = new Set(types);
      if (!editorTypes.has(parsed.bundle.type)) {
        parsed.bundle.type = types[0] ?? "genre";
        parsed.issues.push(`模板类型不属于当前板块，已切换为${TYPE_LABEL[parsed.bundle.type]}。`);
      }
      setMessage(""); setEditor({ ...parsed, resource: null });
    } catch (error) {
      setEditor({
        ...initialBundle(selectedType), raw: "",
        issues: [error instanceof Error ? `读取文件失败：${error.message}` : "读取文件失败"],
      });
    }
  };

  const openDetail = async (resource: TemplateResourceCard, version?: number) => {
    setBusy(`detail:${resource.assetId}`); setMessage("");
    try {
      const result = await fetchTemplateResource(resource.assetId, version);
      setDetail(result.resource);
      if (version === undefined) {
        setDetailLatest(result.resource);
        setDetailVersion(initialTemplateResourceVersion(result.resource));
      } else {
        setDetailVersion(version);
      }
      setReviewReason(result.resource.reviewReason ?? "");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "模板详情读取失败");
    } finally { setBusy(""); }
  };

  const openDetailVersion = async (resource: TemplateResource, version: number) => {
    setBusy(`detail:${resource.assetId}`); setMessage("");
    try {
      const result = await fetchTemplateResource(resource.assetId, version);
      setDetail(result.resource);
      setDetailVersion(version);
      setReviewReason(result.resource.reviewReason ?? "");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "模板版本读取失败");
    } finally { setBusy(""); }
  };

  const editResource = async (resource: TemplateResourceCard) => {
    setBusy(`edit:${resource.assetId}`); setMessage("");
    try {
      const result = await fetchTemplateResource(resource.assetId);
      const bundle = result.resource.bundle;
      setEditor({ bundle, raw: result.resource.originalText ?? JSON.stringify(bundle, null, 2), issues: [], resource: result.resource });
      setDetail(null);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "模板读取失败");
    } finally { setBusy(""); }
  };

  const changeVisibility = async (resource: TemplateResource) => {
    setBusy(`visibility:${resource.assetId}`); setMessage("");
    try {
      await setTemplateResourceVisibility(resource.assetId, resource.visibility === "public" ? "private" : "public");
      refresh();
      if (detail?.assetId === resource.assetId) await openDetail(resource);
    } catch (error) { setMessage(error instanceof Error ? error.message : "发布状态更新失败"); }
    finally { setBusy(""); }
  };

  const retryResource = async (resource: TemplateResourceCard) => {
    setBusy(`retry:${resource.assetId}`); setMessage("");
    try {
      const result = await retryTemplateResource(resource.assetId);
      refresh();
      if (editor?.resource?.assetId === resource.assetId) {
        setEditor(current => current ? { ...current, resource: result.resource } : current);
        setMessage(result.resource.error ?? "");
      } else { setDetail(result.resource); setDetailLatest(result.resource); setDetailVersion(initialTemplateResourceVersion(result.resource)); setMessage(""); }
    } catch (error) { setMessage(error instanceof Error ? error.message : "重试失败"); }
    finally { setBusy(""); }
  };

  const reviewResource = async (resource: TemplateResource, decision: "approved" | "rejected") => {
    if (decision === "rejected" && !reviewReason.trim()) {
      setMessage("驳回时请填写审核原因，作者可以在我的模板中查看。"); return;
    }
    setBusy(`review:${resource.assetId}`); setMessage("");
    try {
      const result = await reviewTemplateResource(resource.assetId, decision, reviewReason);
      setDetail(result.resource); setDetailLatest(result.resource); setDetailVersion(initialTemplateResourceVersion(result.resource)); setReviewReason(result.resource.reviewReason ?? reviewReason); refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : "审核状态更新失败"); }
    finally { setBusy(""); }
  };

  const forkResource = async (resource: TemplateResource) => {
    setBusy(`fork:${resource.assetId}`); setMessage("");
    try {
      const result = await forkTemplateResource(resource.assetId);
      setEditor({ bundle: result.resource.bundle, raw: result.resource.originalText ?? JSON.stringify(result.resource.bundle, null, 2), issues: [], resource: result.resource });
      setDetail(null); setScope("mine"); refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : "复制模板失败"); }
    finally { setBusy(""); }
  };

  const downloadBundle = async (resource: TemplateResource, version?: number) => {
    setBusy(`export:${resource.assetId}`); setMessage("");
    try {
      const bundle = version === undefined ? resource.bundle : await exportTemplateResource(resource.assetId, version);
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url; anchor.download = `${resource.slug || resource.assetId}-v${version ?? versionOf(resource)}.json`;
      anchor.click(); URL.revokeObjectURL(url);
    } catch (error) { setMessage(error instanceof Error ? error.message : "导出失败"); }
    finally { setBusy(""); }
  };

  const downloadOriginalText = (resource: TemplateResource) => {
    if (resource.originalText === undefined) return;
    const blob = new Blob([resource.originalText], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = `${resource.slug || resource.assetId}-original.txt`;
    anchor.click(); URL.revokeObjectURL(url);
  };

  const useResource = async (resource: TemplateResource, version = versionOf(resource)) => {
    if (!onUse) return;
    setBusy(`use:${resource.assetId}`); setMessage("");
    try {
      const result = await useTemplateResource(resource.assetId, version);
      onUse(result);
      setDetail(null);
    } catch (error) { setMessage(error instanceof Error ? error.message : "模板暂时无法使用"); }
    finally { setBusy(""); }
  };

  const save = async (draft: boolean) => {
    if (!editor) return;
    setMessage("");
    if (!draft) {
      const missing = [
        !editor.bundle.name.trim() && "名称",
        !editor.bundle.summary.trim() && "简介",
        !editor.bundle.content.trim() && "正文",
        !editor.bundle.applicability.trim() && "适用范围",
      ].filter(Boolean);
      if (missing.length) { setMessage(`先补齐：${missing.join("、")}。原始上传内容仍保留。`); return; }
    }
    setBusy("save");
    try {
      const result = await saveTemplateResource({
        bundle: editor.bundle,
        draft,
        ...(editor.resource?.assetId ? { assetId: editor.resource.assetId } : {}),
        ...(editor.raw ? { originalText: editor.raw } : {}),
        ...(admin ? { official: true } : {}),
      });
      if (!admin) setScope("mine");
      refresh();
      setEditor(current => current ? { ...current, resource: result.resource } : current);
      if (result.resource.state === "failed") {
        setMessage(result.resource.error || "本次入库失败，已保留模板和原始上传内容，可修改后重试。");
      } else {
        setEditor(null); setDetail(result.resource); setDetailLatest(result.resource);
        setDetailVersion(initialTemplateResourceVersion(result.resource));
        setMessage("");
      }
    } catch (error) {
      setMessage(error instanceof Error ? `${error.message}；模板和原始上传内容仍保留。` : "保存失败；模板和原始上传内容仍保留。");
    } finally { setBusy(""); }
  };

  const beginEdit = (resource: TemplateResourceCard) => { void editResource(resource); };
  const canManage = (resource: TemplateResourceCard) => admin ? resource.official : scope === "mine";

  return (
    <section className={`tr-library${admin ? " is-admin" : ""}`} aria-label={`${typeTitle}模板资源`}>
      <header className="tr-heading">
        <div>
          <span className="tr-eyebrow">模板资源</span>
          <h2>{admin ? "模板资源管理" : typeTitle}</h2>
          <p>{admin ? "平台新增、导入、编辑和发布统一走模板资源入库。" : "查看可用资源，或上传 Markdown 与 JSON 模板包。"}</p>
        </div>
        <div className="tr-heading-actions">
          {admin ? <>
            <Button size="sm" variant="secondary" onClick={() => openEditor(selectedType)}><Plus size={15} />新建</Button>
            <Button size="sm" variant="primary" onClick={openImport}><Upload size={15} />导入</Button>
          </> : <>
            <Button size="sm" variant="secondary" onClick={() => openEditor(selectedType)}><FilePlus2 size={15} />新建草稿</Button>
            <Button size="sm" variant="primary" onClick={openImport}><Upload size={15} />上传模板</Button>
          </>}
          <input ref={fileInput} className="tr-hidden" type="file" accept=".json,.md,.markdown,application/json,text/markdown,text/plain" onChange={event => { void readFile(event.target.files?.[0]); event.currentTarget.value = ""; }} />
        </div>
      </header>

      <nav className="tr-controls" aria-label="模板资源筛选">
        {types.length > 1 && <div className="tr-tabs" role="tablist" aria-label="资源类型">
          {types.map(type => <Button key={type} size="sm" variant="ghost" role="tab" aria-selected={selectedType === type} onClick={() => setSelectedType(type)}>{TYPE_LABEL[type]}</Button>)}
        </div>}
        {!admin && <div className="tr-tabs" role="group" aria-label="资源范围">
          <Button size="sm" variant="ghost" aria-pressed={scope === "public"} onClick={() => setScope("public")}>公开模板</Button>
          <Button size="sm" variant="ghost" aria-pressed={scope === "mine"} onClick={() => setScope("mine")}>我的模板</Button>
        </div>}
        {!admin && <div className="tr-examples"><span>下载示例：</span>{EXAMPLES.filter(example => types.includes(example.type)).map(example => <a key={example.href} href={example.href} download>{example.label}</a>)}</div>}
      </nav>

      {message && !editor && !detail && <p className="tr-notice" role="status">{message}</p>}
      {loadError && <p className="tr-error" role="alert">{loadError}</p>}
      {loading ? <p className="tr-muted" role="status"><Loader2 className="tr-spin" size={16} />正在读取模板…</p> : items.length ? (
        <div className="tr-grid">
          {items.map(resource => <article key={resource.assetId} className="tr-card">
            <div className="tr-card-top"><span className={`tr-state is-${resource.state}`}>{stateLabel(resource)}</span><span>{resource.visibility === "public" ? "公开" : "私有"}</span></div>
            <Button type="button" size="sm" variant="ghost" className="tr-card-title" onClick={() => void openDetail(resource)}>{resource.name}</Button>
            <p className="tr-summary">{resource.summary || "尚无简介"}</p>
            <div className="tr-tags">{resource.tags?.map(tag => <span key={tag}>{tag}</span>)}</div>
            <div className="tr-meta"><span>{TYPE_LABEL[resource.type]}</span><span>{sourceLabel(resource)}</span><span>v{versionOf(resource)}</span><span>审核：{reviewLabel(resource.reviewStatus)}</span></div>
            {resource.state === "failed" && <p className="tr-error">{resource.error || "上次入库失败"}</p>}
            <div className="tr-card-actions">
              <Button size="sm" variant="secondary" onClick={() => void openDetail(resource)}><Eye size={14} />详情</Button>
              {canManage(resource) && <Button size="sm" variant="secondary" onClick={() => beginEdit(resource)}><Pencil size={14} />编辑</Button>}
              {resource.state === "failed" && canManage(resource) && <Button size="sm" variant="secondary" onClick={() => void retryResource(resource)} disabled={busy === `retry:${resource.assetId}`}><RotateCw size={14} />重试</Button>}
            </div>
          </article>)}
        </div>
      ) : !loadError ? <p className="tr-empty">{scope === "mine" ? "还没有自己的模板，上传或新建一份草稿。" : "当前没有公开的可用模板。"}</p> : null}

      {editor && <div className="tr-overlay" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && busy !== "save") setEditor(null); }}>
        <section className="tr-dialog" role="dialog" aria-modal="true" aria-labelledby="tr-editor-title">
          <header className="tr-dialog-header"><div><span className="tr-eyebrow">{admin ? "平台模板" : editor.resource ? "我的模板" : "上传模板"}</span><h3 id="tr-editor-title">{editor.resource ? "编辑模板内容" : "模板预览与补充"}</h3></div><IconButton variant="ghost" size="sm" className="tr-dialog-close" aria-label="关闭" onClick={() => setEditor(null)}><X size={18} /></IconButton></header>
          {editor.issues.length > 0 && <div className="tr-notice" role="status">{editor.issues.map((issue, index) => <p key={index}>{issue}</p>)}</div>}
          <div className="tr-form-scroll">
            <div className="tr-form-grid">
              {types.length > 1 && <label className="tr-field">资源类型<select value={editor.bundle.type} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, type: event.target.value as TemplateResourceType } })}>{types.map(type => <option key={type} value={type}>{TYPE_LABEL[type]}</option>)}</select></label>}
              <label className="tr-field">名称<input value={editor.bundle.name} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, name: event.target.value } })} /></label>
              <label className="tr-field tr-wide">简介<textarea rows={2} value={editor.bundle.summary} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, summary: event.target.value } })} /></label>
              <label className="tr-field">标签<input value={editor.bundle.tags.join(", ")} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, tags: event.target.value.split(",").map(tag => tag.trim()).filter(Boolean) } })} placeholder="用逗号分隔" /></label>
              <label className="tr-field tr-wide">适用范围<textarea rows={2} value={editor.bundle.applicability} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, applicability: event.target.value } })} placeholder="适用于什么题材、阶段或创作任务？" /></label>
              <label className="tr-field tr-wide">模板正文<textarea className="tr-content-input" rows={10} value={editor.bundle.content} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, content: event.target.value } })} /></label>
            </div>
            <fieldset className="tr-source"><legend>来源信息</legend><div className="tr-form-grid">
              <label className="tr-field">作者<input value={editor.bundle.source.author ?? ""} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, source: { ...editor.bundle.source, author: event.target.value } } })} /></label>
              <label className="tr-field">来源链接<input type="url" value={editor.bundle.source.url ?? ""} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, source: { ...editor.bundle.source, url: event.target.value } } })} /></label>
              <label className="tr-field">许可<input value={editor.bundle.source.license ?? ""} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, source: { ...editor.bundle.source, license: event.target.value } } })} /></label>
              <label className="tr-field">上游版本<input value={editor.bundle.source.upstreamVersion ?? ""} onChange={event => setEditor({ ...editor, bundle: { ...editor.bundle, source: { ...editor.bundle.source, upstreamVersion: event.target.value } } })} /></label>
            </div></fieldset>
            <details className="tr-raw"><summary>查看保留的原始上传内容</summary><textarea readOnly rows={6} value={editor.raw || "这是新建模板，尚无原始上传文件。"} /></details>
          </div>
          {(message || editor.resource?.error) && <p className="tr-error" role="alert">{message || editor.resource?.error}</p>}
          <footer className="tr-dialog-actions"><Button size="sm" variant="secondary" onClick={() => setEditor(null)} disabled={busy === "save"}>取消</Button>
            {editor.resource?.state === "failed" && <Button size="sm" variant="secondary" onClick={() => void retryResource(editor.resource!)} disabled={busy.startsWith("retry:")}><RotateCw size={14} />重试失败阶段</Button>}
            <span />
            <Button size="sm" variant="secondary" onClick={() => void save(true)} disabled={busy === "save"}>{busy === "save" ? <Loader2 className="tr-spin" size={14} /> : null}保存草稿</Button>
            <Button size="sm" variant="primary" onClick={() => void save(false)} disabled={busy === "save"}>{busy === "save" ? <Loader2 className="tr-spin" size={14} /> : null}{admin ? "提交入库" : "保存并入库"}</Button>
          </footer>
        </section>
      </div>}

      {detail && <div className="tr-overlay" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setDetail(null); }}>
        <section className="tr-dialog" role="dialog" aria-modal="true" aria-labelledby="tr-detail-title">
          <header className="tr-dialog-header"><div><span className="tr-eyebrow">{sourceLabel(detail)} · {TYPE_LABEL[detail.type]} · {stateLabel(detailLatest ?? detail)} · {(detailLatest ?? detail).visibility === "public" ? "公开" : "私有"}</span><h3 id="tr-detail-title">{detail.name}</h3></div><IconButton variant="ghost" size="sm" className="tr-dialog-close" aria-label="关闭" onClick={() => setDetail(null)}><X size={18} /></IconButton></header>
          <div className="tr-form-scroll tr-detail-body">
            <p className="tr-summary">{detail.summary}</p><div className="tr-tags">{detail.tags?.map(tag => <span key={tag}>{tag}</span>)}</div>
            <p className="tr-detail-label">审核状态</p><p className="tr-preserve">{reviewLabel((detailLatest ?? detail).reviewStatus)}</p>
            {(detailLatest ?? detail).reviewReason && <><p className="tr-detail-label">审核原因</p><p className="tr-preserve">{(detailLatest ?? detail).reviewReason}</p></>}
            <p className="tr-detail-label">适用范围</p><p className="tr-preserve">{detail.bundle.applicability || "未填写"}</p>
            <p className="tr-detail-label">模板正文 · v{detailVersion === "" ? (detailLatest ?? detail).version : detailVersion}</p><pre className="tr-preserve">{detail.bundle.content || "暂无正文"}</pre>
            {hasLatestTemplateCandidate(detailLatest ?? detail) && (detailLatest ?? detail).currentVersion !== null && <p className="tr-detail-label">当前可用版 · v{(detailLatest ?? detail).currentVersion}</p>}
            <p className="tr-detail-label">来源</p><p className="tr-preserve">{[detail.bundle.source.author, detail.bundle.source.url, detail.bundle.source.license, detail.bundle.source.upstreamVersion].filter(Boolean).join(" · ") || "未提供来源信息"}</p>
            {detail.error && <p className="tr-error">{detail.error}</p>}
            {detail.originalText !== undefined && <details className="tr-raw"><summary>查看原始上传文件</summary><pre className="tr-preserve">{detail.originalText}</pre><Button size="sm" variant="secondary" onClick={() => downloadOriginalText(detail)}><Download size={14} />下载原始文件</Button></details>}
            {(hasLatestTemplateCandidate(detailLatest ?? detail) || templateResourceHistoryVersions(detailLatest ?? detail).length > 0) && <label className="tr-field tr-version">版本历史<select value={detailVersion} onChange={event => { const value = event.target.value; const latest = detailLatest ?? detail; if (!value) void openDetail(latest); else void openDetailVersion(latest, Number(value)); }}>
              {hasLatestTemplateCandidate(detailLatest ?? detail) && <option value="">最新候选 · v{(detailLatest ?? detail).version}</option>}
              {templateResourceHistoryVersions(detailLatest ?? detail).map(version => <option key={version} value={version}>v{version}{version === (detailLatest ?? detail).currentVersion ? " · 当前可用版" : ""}</option>)}
            </select></label>}
          </div>
          {message && <p className="tr-error" role="alert">{message}</p>}
          {admin && detailVersion !== "" && detailVersion === (detailLatest ?? detail).currentVersion && detail.state === "ready" && (detailLatest ?? detail).reviewStatus === "pending" && <div className="tr-review-box">
            <label className="tr-field">审核原因<textarea rows={2} value={reviewReason} onChange={event => setReviewReason(event.target.value)} placeholder="驳回时说明原因，作者会在模板详情中看到。" /></label>
            <div className="tr-review-actions"><Button size="sm" variant="danger" onClick={() => void reviewResource(detailLatest ?? detail, "rejected")} disabled={busy.startsWith("review:")}>驳回</Button><Button size="sm" variant="primary" onClick={() => void reviewResource(detailLatest ?? detail, "approved")} disabled={busy.startsWith("review:")}>通过</Button></div>
          </div>}
          <footer className="tr-dialog-actions">
            <Button size="sm" variant="secondary" onClick={() => void downloadBundle(detail, detailVersion === "" ? undefined : detailVersion)} disabled={busy.startsWith("export:")}><Download size={14} />导出 JSON</Button>
            <span />
            {canManage(detailLatest ?? detail) && (detailLatest ?? detail).currentVersion !== null && <Button size="sm" variant="secondary" onClick={() => void changeVisibility(detailLatest ?? detail)} disabled={busy === ("visibility:" + detail.assetId)}>{(detailLatest ?? detail).visibility === "public" ? "设为私有" : "发布"}</Button>}
            {canManage(detailLatest ?? detail) && (detailLatest ?? detail).state === "failed" && <Button size="sm" variant="secondary" onClick={() => void retryResource(detailLatest ?? detail)} disabled={busy === `retry:${detail.assetId}`}><RotateCw size={14} />重试失败阶段</Button>}
            {canManage(detailLatest ?? detail) && <Button size="sm" variant="secondary" onClick={() => beginEdit(detailLatest ?? detail)}><Pencil size={14} />编辑</Button>}
            {!admin && scope === "public" && <Button size="sm" variant="secondary" onClick={() => void forkResource(detailLatest ?? detail)} disabled={busy === `fork:${detail.assetId}`}>复制到我的模板</Button>}
            {!admin && detailVersion !== "" && detail.state === "ready" && <Button size="sm" variant="primary" onClick={() => void useResource(detail, detailVersion)} disabled={busy === `use:${detail.assetId}`}>{busy === `use:${detail.assetId}` ? <Loader2 className="tr-spin" size={14} /> : null}使用此模板</Button>}
          </footer>
        </section>
      </div>}
    </section>
  );
}
