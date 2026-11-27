import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, Loader2, X } from "lucide-react";
import { fetchAssetPage, type AssetItem } from "../lib/api";
import { apiUrl } from "../lib/api-origin";
import { uiShellHref } from "../lib/ui-shell";
import type { BookGraphPreview as Preview } from "../lib/book-graph-preview";
import { BookCover } from "./BookCover";
import { Button } from "./ui/Button";
import { DeconstructionAssetBody } from "./DeconstructionAssetBody";
import { BookGraphPreview } from "./knowledge-graph/BookGraphPreview";
import type { DesktopBookTemplate, TemplateSection } from "./DesktopTemplateCard";
import { bookTemplateState } from "../lib/book-template-state";

const SECTIONS = [
  { key: "overview", label: "模板概览", kind: "opening" },
  { key: "plot", label: "情节脉络", kind: "outlines" },
  { key: "relations", label: "角色关系", kind: "relations" },
  { key: "rules", label: "世界规则", kind: "entity:Rule" },
] as const;

export function TemplateBookDetail({ book, section, onSection, preview, onClose, onUse, onPendingAction, useBusy }: {
  book: DesktopBookTemplate; section: TemplateSection; onSection: (section: TemplateSection) => void;
  preview: Preview | null; onClose: () => void; onUse: () => void; useBusy: boolean;
  onPendingAction: () => void;
}) {
  const { search } = useLocation();
  const current = SECTIONS.find(item => item.key === section)!;
  const bookState = bookTemplateState(book);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ key: string; items: readonly AssetItem[]; world: readonly AssetItem[]; total: number; loading: boolean; error: string | null }>({ key: "", items: [], world: [], total: 0, loading: true, error: null });
  const key = `${book.slug}:${current.kind}`;
  useEffect(() => {
    if (!book.ready) return;
    let active = true;
    setState({ key, items: [], world: [], total: 0, loading: true, error: null });
    const world = section === "rules" ? fetchAssetPage(book.slug, "opening").then(data => data.items.filter(item => ["worldview", "world"].includes(item.id)).map(item => ({ ...item, summary: undefined, fields: item.fields?.filter(field => ["硬规则", "世界设定", "时代背景", "力量体系", "世界观初稿"].includes(field.label)) }))) : Promise.resolve([]);
    void Promise.all([world, fetchAssetPage(book.slug, current.kind)])
      .then(([world, data]) => { if (active) setState({ key, items: data.items, world, total: data.total, loading: false, error: null }); })
      .catch(error => { if (active) setState({ key, items: [], world: [], total: 0, loading: false, error: error instanceof Error ? error.message : "资料暂时未能加载" }); });
    return () => { active = false; };
  }, [key, attempt, book.ready]);
  const visible = state.key === key ? state : { items: [], world: [], total: 0, loading: true, error: null };
  return <div className="desk-template-detail">
    <header className="desk-template-detail-header"><span className="desk-template-detail-cover"><BookCover src={book.coverUrl ? apiUrl(book.coverUrl) : null} title={book.title} genre={book.genre} /></span><div><span>天王模板</span><h2>{book.title}</h2><p>{book.tags.slice(0, 2).join(" · ") || book.genre}</p></div><button type="button" className="desk-template-detail-close" aria-label="关闭模板详情" onClick={onClose}><X size={20} /></button></header>
    <nav className="desk-template-detail-tabs" aria-label="本书模板资料">{SECTIONS.map(item => <button type="button" key={item.key} aria-pressed={section === item.key} disabled={!book.ready && item.key !== "overview"} onClick={() => onSection(item.key)}>{item.label}</button>)}</nav>
    <div className="desk-template-detail-body">
      {!book.ready ? <><div className="desk-template-detail-heading"><h3>书籍介绍</h3><span>{bookState.label}</span></div><p>{book.author && `${book.author} · `}{book.tags.slice(0, 2).join(" · ") || book.genre}</p><p>{book.description || "尚未完成拆书，完成后可查看本书的情节、人物关系和世界规则。"}</p><p>{bookState.progress ? "拆书正在进行，可进入流程查看进度与待处理步骤。" : bookState.failed ? "上次拆书未完成，可进入流程查看失败原因。" : "选择“去拆书”准备本书的拆解，完成后即可作为创作模板。"}</p></> : <>
      {section === "relations" && preview && <div className="desk-template-detail-graph"><BookGraphPreview preview={preview} /><p>{preview.protagonist.label} · {preview.relationCount.toLocaleString()} 条直接关系 · {preview.neighborCount.toLocaleString()} 个关联节点</p></div>}
      <div className="desk-template-detail-heading"><h3>{current.label}</h3>{!visible.loading && !visible.error && <span>{visible.total} 项</span>}</div>
      {visible.world.map(item => <details key={item.id} className="desk-template-detail-asset" open><summary>{item.name}</summary><DeconstructionAssetBody item={item} fields /></details>)}
      {visible.loading ? <p role="status"><Loader2 className="spin" size={16} />正在读取本书资料…</p> : visible.error ? <div role="alert"><p>{visible.error}</p><Button onClick={() => setAttempt(value => value + 1)}>重新加载资料</Button></div> : visible.items.length === 0 ? <p>本书暂时没有这类资料，可查看其它结构。</p> : visible.items.slice(0, 8).map((item, index) => <details key={item.id} className="desk-template-detail-asset" open={index === 0 && section !== "rules"}><summary>{item.name}{item.displayKind?.zh && item.displayKind.zh !== item.name && <span>{item.displayKind.zh}</span>}</summary><DeconstructionAssetBody item={item} fields /></details>)}
      </>}
    </div>
    <footer className="desk-template-detail-actions">{book.ready && <><Link to={uiShellHref(`/deconstruction/${encodeURIComponent(book.slug)}`, search)}>查看本书全部资料<ArrowRight size={15} /></Link><Link to={uiShellHref(`/knowledge-graph?graphId=${encodeURIComponent(book.graphId ?? book.slug)}`, search)}>完整图谱</Link></>}<Button variant="primary" disabled={useBusy || (book.ready && book.canUse === false)} onClick={book.ready ? onUse : onPendingAction}>{useBusy ? "正在选用…" : bookState.actionLabel}</Button></footer>
  </div>;
}
