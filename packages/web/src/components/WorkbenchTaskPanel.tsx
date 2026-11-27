import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

/** A task popover stays outside the resizable/scrolling panes and never replaces chat. */
export function WorkbenchTaskPanel({ open, anchor, onClose, report = false, title, children }: {
  readonly open: boolean;
  readonly anchor: HTMLElement | null;
  readonly onClose: () => void;
  readonly report?: boolean;
  readonly title?: string;
  readonly children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ top: 0, left: 0, maxHeight: 0, width: 0 });
  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const place = () => {
      const viewport = window.visualViewport;
      const height = viewport?.height ?? window.innerHeight;
      const width = viewport?.width ?? window.innerWidth;
      const offset = viewport?.offsetTop ?? 0;
      const mobile = width <= 768;
      const rect = anchor.getBoundingClientRect();
      const panelWidth = Math.min(report ? 720 : 400, width - 24);
      const maxHeight = Math.min(height * (mobile ? .8 : .6), height - 24);
      const top = mobile ? offset + height - maxHeight - 12 : Math.max(offset + 12, Math.min(rect.bottom + 8, offset + height - maxHeight - 12));
      setPosition({ top, left: Math.max(12, Math.min(rect.right - panelWidth, width - panelWidth - 12)), maxHeight, width: panelWidth });
    };
    place();
    panel.current?.focus();
    const dismiss = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose();
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault(); onClose(); anchor.focus();
      }
    };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", keyboard);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", keyboard);
    };
  }, [open, anchor, onClose, report]);

  return createPortal(<div ref={panel} id="wb-task-panel" className="wb-task-panel" role="dialog" aria-label={title ?? "创作任务"} tabIndex={-1} hidden={!open} style={position}>
    <header className="wb-task-panel-head">
      <strong>{title ?? (report ? "检测报告" : "创作任务")}</strong>
      <button type="button" aria-label="关闭任务面板" onClick={() => { onClose(); anchor?.focus(); }}><X size={18} /></button>
    </header>
    <div className="wb-task-panel-body">{children}</div>
  </div>, document.body);
}
