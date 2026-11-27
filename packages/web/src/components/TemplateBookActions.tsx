import { useEffect, useId, useRef, useState, type ComponentProps } from "react";
import { ArrowRight, BookOpen, GitBranch, Layers, Loader2, X } from "lucide-react";
import { BookCover } from "./BookCover";
import { Button } from "./ui/Button";
import { apiUrl } from "../lib/api-origin";
import { OverlayPortal } from "./OverlayPortal";
import "./template-book-actions.css";

const actions = [
  { id: "novel", label: "小说二创", description: "同人、续写、魔改或融合", icon: BookOpen },
  { id: "film", label: "互动影游", description: "围绕人物选择，创作可互动的故事", icon: GitBranch },
  { id: "assets", label: "查看资产", description: "查看大纲、角色与拆书成果", icon: Layers },
] as const;
export type TemplateBookAction = typeof actions[number]["id"];

export function TemplateBookActionsDialog({ portal, ...props }: ComponentProps<typeof TemplateBookActions> & { portal?: boolean }) {
  const dialog = useRef<HTMLDivElement>(null);
  const { onClose } = props;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.current?.querySelector<HTMLElement>(".ch-gate-close")?.focus();
    return () => {
      document.body.style.overflow = overflow;
      previous?.focus({ preventScroll: true });
    };
  }, []);

  return <OverlayPortal enabled={portal}>
    <div className="ch-gate" ref={dialog} role="dialog" aria-modal="true" aria-label="天王模板详情"
      onClick={onClose} onKeyDown={event => {
        if (event.key === "Escape") { event.stopPropagation(); onClose(); return; }
        if (event.key !== "Tab") return;
        const controls = dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input[type=radio]:checked:not(:disabled)");
        const first = controls?.[0], last = controls?.[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}>
      <div className="ch-gate-box ch-gate-box--actions" onClick={event => event.stopPropagation()}>
        <TemplateBookActions {...props} />
      </div>
    </div>
  </OverlayPortal>;
}

/** Web and desktop template entries share one choice and one confirmation. */
export function TemplateBookActions({ book, busy, error, onConfirm, onClose }: {
  book: { title: string; genre: string; coverUrl?: string | null; canUse?: boolean };
  busy: boolean; error?: string; onConfirm: (action: TemplateBookAction) => void; onClose: () => void;
}) {
  const group = useId();
  const [selected, select] = useState<TemplateBookAction>(book.canUse === false ? "assets" : "novel");
  return <section className="template-book-actions">
    <button className="ch-gate-close" type="button" aria-label="关闭模板选项" onClick={onClose}><X size={18} /></button>
    <header><BookCover className="template-book-actions-cover" src={book.coverUrl ? apiUrl(book.coverUrl) : undefined} title={book.title} genre={book.genre} />
      <div><strong>{book.title}</strong><small>已拆解的模板资料</small></div></header>
    <fieldset disabled={busy}><legend>用这本书创作</legend>
      {actions.map(({ id, label, description, icon: Icon }) => <label className="template-book-action" key={id}>
        <input type="radio" name={group} value={id} checked={selected === id} disabled={id !== "assets" && book.canUse === false} onChange={() => select(id)} />
        <Icon size={22} aria-hidden="true" /><span><strong>{label}</strong><small>{description}</small></span>
      </label>)}
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <footer><Button variant="primary" disabled={busy || selected !== "assets" && book.canUse === false} onClick={() => onConfirm(selected)}>
      {busy ? <Loader2 size={16} className="spin" /> : null}{selected === "assets" ? "查看拆书资产" : "进入工作台"}<ArrowRight size={16} aria-hidden="true" />
    </Button></footer>
  </section>;
}
