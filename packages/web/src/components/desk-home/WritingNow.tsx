import { buttonClass } from "../ui/Button";
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, BookOpenText, PenLine } from "lucide-react";
import { fetchChapter, fetchLoopState, type BookSummary } from "../../lib/api";
import { apiUrl } from "../../lib/api-origin";
import { uiShellHref } from "../../lib/ui-shell";
import { CREATION_STEP_LABELS_ZH, routeForMode, type WorkflowSnapshot } from "../../types/creation-loop";
import { BookCover } from "../BookCover";
import { reducedMotion, ripple } from "./effects";

type Book = BookSummary & { readonly creationMode?: "guided" | "conversation" | "film" };
const DONE = new Set(["completed", "confirmed"]);

/** 正在写：封面 + 进度 + 最新章节正文逐字成稿。全部来自真实数据，缺了就显示空态。 */
export function WritingNow({ book, others, loading = false }: { book: Book | null; others: readonly Book[]; loading?: boolean }) {
  const { search } = useLocation();
  const [previewBookId, setPreviewBookId] = useState<string | null>(null);
  const [prose, setProse] = useState("");
  const [snapshot, setSnapshot] = useState<WorkflowSnapshot | null>(null);
  useEffect(() => {
    setProse(""); setSnapshot(null);
    if (!book || book.kind === "short" || previewBookId !== book.id) return;
    let alive = true;
    if (book.chaptersWritten > 0) fetchChapter(book.id, book.chaptersWritten).then(c => { if (alive) setProse((c.content ?? "").replace(/^#.*\n/gm, "").replace(/\s+/g, " ").trim().slice(0, 600)); }).catch(() => undefined);
    fetchLoopState(book.id).then(s => { if (alive) setSnapshot(s.snapshot); }).catch(() => undefined);
    return () => { alive = false; };
  }, [book?.id, book?.chaptersWritten, previewBookId]);

  // 正文逐字出现（真实章节里的一段），写完停 2.4 秒再从头
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (!prose) return;
    if (reducedMotion()) { setShown(prose.length); return; }
    let k = 0, timer = 0;
    const tick = () => { k = k >= prose.length ? 0 : k + 1; setShown(k); timer = window.setTimeout(tick, k >= prose.length ? 2400 : 70); };
    tick();
    return () => clearTimeout(timer);
  }, [prose]);

  if (!book) return <div className="dh-tile dh-writing is-empty"><p>{loading ? "正在读取你的作品…" : "还没有作品。在下面写一个念头，开第一本书。"}</p></div>;
  const steps = snapshot?.steps ?? [];
  const current = steps.find(s => s.id === snapshot?.currentStepId);
  const target = book.targetChapters ?? 0;
  const progress = target ? Math.min(1, book.chaptersWritten / target) : steps.length ? steps.filter(s => DONE.has(s.status)).length / steps.length : 0;
  const short = book.kind === "short";
  const href = uiShellHref(short ? `/short/${encodeURIComponent(book.id)}` : routeForMode(book.creationMode ?? "guided", book.id), search);
  const detailHref = uiShellHref(short ? `/short/${encodeURIComponent(book.id)}` : `/library/${encodeURIComponent(book.id)}`, search);
  const stepLabel = current ? CREATION_STEP_LABELS_ZH[current.type as keyof typeof CREATION_STEP_LABELS_ZH] ?? current.type : null;
  return <div className="dh-tile dh-writing">
    <Link to={href} className="dh-wcover" aria-label={`继续写《${book.title}》`}><BookCover src={book.coverUrl ? apiUrl(book.coverUrl) : null} title={book.title} genre={book.genre} /></Link>
    <div className="dh-wr">
      <p className="dh-kick"><span className="dh-pulse" />{book.chaptersWritten > 0 ? <>已写 <b>{book.chaptersWritten}</b>{target ? ` / ${target}` : ""} 章</> : stepLabel ? `${stepLabel}中` : "等你开始"}{stepLabel && book.chaptersWritten > 0 && <span className="dh-kick-step">· {stepLabel}</span>}</p>
      <h2 title={book.title}>{book.title}</h2>
      <div className="dh-progress"><i style={{ width: `${Math.max(2, progress * 100)}%` }} /></div>
      {short ? <Link className="dh-paper" to={detailHref}>查看短篇正文</Link>
        : previewBookId !== book.id ? <button type="button" className="dh-paper" onClick={() => setPreviewBookId(book.id)}>查看这本书的最新进度与正文</button>
        : <div className="dh-paper">{prose ? <>{prose.slice(Math.max(0, shown - 110), shown)}<span className="dh-cur" /></> : <span className="dh-muted">{book.chaptersWritten ? "正在读取最新一章…" : "还没有正文，从大纲开始。"}</span>}</div>}
      <div className="dh-actions">
        <Link to={href} className={buttonClass({ surface: "deskPrimary" })} onClick={e => ripple(e)}><PenLine size={14} />{short ? "查看短篇" : book.chaptersWritten ? `继续写第 ${book.chaptersWritten + 1} 章` : "继续创作"}</Link>
        <Link to={detailHref} className={buttonClass({ surface: "desk" })}><BookOpenText size={14} />作品详情</Link>
        {others.length > 0 && <Link to={uiShellHref("/library", search)} className="dh-others">还有 {others.length} 本<ArrowRight size={12} /></Link>}
      </div>
    </div>
  </div>;
}
