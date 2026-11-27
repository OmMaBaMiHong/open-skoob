import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, Network, RotateCw } from "lucide-react";
import { BookCover } from "./BookCover";
import { LiquidSurface } from "./LiquidSurface";
import { BookGraphPreview } from "./knowledge-graph/BookGraphPreview";
import { useBookGraphPreview } from "../hooks/use-book-graph-preview";
import { apiUrl } from "../lib/api-origin";
import { createResourceHref } from "../lib/create-resources";
import { uiShellHref } from "../lib/ui-shell";
import type { BookGraphPreview as Preview } from "../lib/book-graph-preview";
import type { TianwangDeconstructionStatus } from "../lib/api";
import { bookTemplateState } from "../lib/book-template-state";
import { DesktopCapabilityHeading } from "./DesktopCapabilityHeading";
import { Button } from "./ui/Button";
import { DesktopDeskArtwork } from "./DesktopDeskArtwork";
import { DesktopDeskAction, DesktopDeskActionLink, DesktopDeskBrowseLink } from "./DesktopDeskAction";

export type TemplateSection = "overview" | "plot" | "relations" | "rules";
export interface DesktopBookTemplate {
  readonly id: string; readonly slug: string; readonly graphId?: string;
  readonly title: string; readonly genre: string; readonly tags: readonly string[];
  readonly author: string; readonly coverUrl?: string | null;
  readonly ready: boolean; readonly status: TianwangDeconstructionStatus;
  readonly canUse?: boolean; readonly description?: string;
}
export function DesktopTemplateCard<T extends DesktopBookTemplate>({ templates, loading, error, onOpen, onUse, onPendingAction, useBusy, useError, onRetry }: {
  templates: readonly T[]; loading: boolean; error: string | null;
  onOpen: (book: T, section: TemplateSection, preview: Preview | null) => void;
  onUse: (book: T) => void; useBusy: string | null;
  onPendingAction: (book: T) => void;
  useError: { bookId: string; message: string; blocked: boolean } | null; onRetry: () => void;
}) {
  const { search } = useLocation();
  const [slug, setSlug] = useState(() => { try { return sessionStorage.getItem("skoob.desktop-template-preview") ?? ""; } catch { return ""; } });
  const book = templates.find(book => book.slug === slug) ?? templates[0];
  const state = book ? bookTemplateState(book) : null;
  const { preview, loading: graphLoading, error: graphError, retry } = useBookGraphPreview(book?.ready ? book : undefined);
  const graphHref = book ? uiShellHref(`/knowledge-graph?graphId=${encodeURIComponent(book.graphId ?? book.slug)}`, search) : "";
  const next = () => {
    const index = templates.findIndex(item => item.slug === book?.slug);
    const nextBook = templates[(index + 1) % templates.length];
    if (!nextBook) return;
    setSlug(nextBook.slug);
    try { sessionStorage.setItem("skoob.desktop-template-preview", nextBook.slug); } catch { /* optional preference */ }
  };
  return <LiquidSurface active={false} className="desk-capability desk-template">
    {preview && <div className="desk-template-network"><BookGraphPreview preview={preview} background /></div>}
    <DesktopCapabilityHeading artwork="template" title="天王模板" subtitle="借一副故事骨架"
      action={templates.length > 1 ? <Button variant="ghost" size="sm" className="desk-refresh" onClick={next} aria-label="换一本模板"><RotateCw size={18} />换一本</Button> : undefined} />
    {book ? <>
      <div className="desk-template-content">
        <div className="desk-template-feature"><button type="button" className="desk-template-book" onClick={() => onOpen(book, "overview", preview)} aria-label={`查看《${book.title}》模板`}>
          <span className="desk-template-cover"><BookCover src={book.coverUrl ? apiUrl(book.coverUrl) : null} title={book.title} genre={book.genre} subtitle={book.author} /></span>
          <span className="desk-template-book-copy"><strong>{book.title}</strong><span>{book.tags.slice(0, 2).join(" · ") || book.genre}</span></span>
        </button><DesktopDeskAction artwork="template" className="desk-pick" onClick={() => book.ready ? onUse(book) : onPendingAction(book)} disabled={useBusy !== null || (book.ready && (book.canUse === false || (useError?.bookId === book.id && useError.blocked)))}>{useBusy === book.id ? "正在选用…" : state!.actionLabel}</DesktopDeskAction></div>
        {book.ready && <div className="desk-template-right">
          <div className="desk-template-structure">{[{ label: "情节脉络", section: "plot" }, { label: "角色关系", section: "relations" }, { label: "世界规则", section: "rules" }].map(({ label, section }) => <Button variant="secondary" size="md" key={section} disabled={!book.ready} title={!book.ready ? "拆书完成后可查看" : undefined} onClick={() => onOpen(book, section as TemplateSection, preview)}><DesktopDeskArtwork kind={section as "plot" | "relations" | "rules"} /><span>{label}</span></Button>)}</div>
        </div>}
      </div>
      <footer className="desk-template-foot">{book.ready && <Link to={graphHref}><Network size={13} />查看本书图谱<ArrowRight size={12} /></Link>}<span className="desk-template-status" data-status={book.status}>{state!.label}</span>{preview && <span>{preview.neighborCount.toLocaleString()} 个关联节点</span>}{graphLoading && <span className="desk-graph-state" role="status">正在读取本书关系…</span>}{graphError && <button type="button" onClick={retry}>重试关系预览</button>}<DesktopDeskBrowseLink to={createResourceHref("book", search)}>全部模板</DesktopDeskBrowseLink></footer>
      {useError?.bookId === book.id && <p className="desk-preview-error" role="alert">{useError.message}</p>}
    </> : <div className="desk-preview-state" role="status"><p>{loading ? "正在读取书籍模板…" : error ? "模板暂时未能加载" : "模板库暂时没有书籍"}</p><span className="desk-preview-hint">先逛逛模板库，或直接在下面写下故事想法。</span>{error && <Button variant="secondary" size="sm" className="desk-text-action" onClick={onRetry}>重新加载</Button>}<DesktopDeskActionLink artwork="template" to={createResourceHref("book", search)}>浏览模板库</DesktopDeskActionLink></div>}
  </LiquidSurface>;
}
