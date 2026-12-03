import { useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

export type DirectoryState = "done" | "active" | "review" | "waiting" | "failed";

/** Shared directory presentation; each workspace supplies its own assets and states. */
export function CreationDirectory({ title, summary, progress, className, ariaLabel, headerActions, children }: {
  title: string; summary?: ReactNode; progress?: number; className?: string; ariaLabel?: string; headerActions?: ReactNode; children: ReactNode;
}) {
  return <aside className={["cast", className].filter(Boolean).join(" ")} aria-label={ariaLabel}>
    <header className="cast-prog">
      <div className="cast-title">{title}</div>
      {headerActions}
      {summary != null && <div className="cast-meta">{summary}</div>}
      {progress !== undefined && <div className="cast-bar"><i style={{ width: `${progress}%` }} /></div>}
    </header>
    {children}
  </aside>;
}

export function CreationDirectoryItem({ title, icon, status, description, state, selected, disabled, onSelect }: {
  title: string; icon?: ReactNode; status?: ReactNode; description?: ReactNode; state: DirectoryState;
  selected?: boolean; disabled?: boolean; onSelect: () => void;
}) {
  return <button type="button" className={`cast-item is-${state}${selected ? " is-current" : ""}`}
    aria-current={selected ? "page" : undefined} disabled={disabled} onClick={onSelect}>
    <div className="cast-item-h">
      {icon != null && <span className="cast-item-ico">{icon}</span>}
      <span className="cast-item-t">{title}</span>
      {status != null && <span className={`cast-item-st is-${state}`}>{status}</span>}
    </div>
    {description != null && <div className="cast-item-d">{description}</div>}
  </button>;
}

/** Shared nested directory shell for chapters and setting categories.
 *  传 icon/description 时头部升为与步骤条目同款的卡片（「人物与设定」对齐「图谱档案」），否则保持缩进小标题。 */
export function CreationDirectorySection({ label, count, icon, description, initialOpen = true, children }: {
  label: string; count?: ReactNode; icon?: ReactNode; description?: ReactNode; initialOpen?: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(initialOpen);
  const contentId = useId();
  const card = icon != null || description != null;
  return <div className={card ? "cast-toc is-card" : "cast-toc"}>
    <button type="button" className={card ? "cast-item cast-graph" : "cast-toc-head"} aria-expanded={open} aria-controls={contentId} onClick={() => setOpen(value => !value)}>
      <div className="cast-item-h">
        {icon != null && <span className="cast-item-ico">{icon}</span>}
        <span className={card ? "cast-item-t" : undefined}>{label}</span>
        {count != null && <em>{count}</em>}
        <ChevronDown size={12} className={open ? "is-open" : ""} />
      </div>
      {description != null && <div className="cast-item-d">{description}</div>}
    </button>
    <div className="cast-toc-list" id={contentId} hidden={!open}>{open && children}</div>
  </div>;
}

/** One aligned row; unnumbered settings retain the chapter number column's width. */
export function CreationDirectoryRow({ title, status, state, selected, disabled, onSelect, tooltip, number }: {
  title: string; status?: ReactNode; state?: DirectoryState; selected?: boolean; disabled?: boolean;
  onSelect: () => void; tooltip?: string; number?: number;
}) {
  const stateClass = state ? ` is-${state}` : "";
  return <button type="button" className={`cast-toc-item${stateClass}${selected ? " is-current" : ""}`}
    aria-current={selected ? "page" : undefined} disabled={disabled} onClick={onSelect} title={tooltip}>
    <span className="cast-toc-no" aria-hidden={number === undefined ? true : undefined}>{number}</span>
    <span className="cast-toc-title">{title}</span>
    {status != null && <span className={`cast-toc-st${stateClass}`}>{status}</span>}
  </button>;
}

export function CreationDirectoryCatalog({ label, initialOpen = true, items }: {
  label: string; initialOpen?: boolean;
  items: readonly { id: string; number: number; title: string; status: string; state: DirectoryState;
    selected?: boolean; disabled?: boolean; onSelect: () => void; tooltip?: string }[];
}) {
  return <CreationDirectorySection label={label} count={items.length} initialOpen={initialOpen}>
    {items.map(item => <CreationDirectoryRow key={item.id} {...item} />)}
  </CreationDirectorySection>;
}
