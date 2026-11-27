import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { BookMarked, Check, ChevronRight, Loader2, MoreHorizontal, Paperclip, Plus, Search, Sparkles, UserRound, Users, Wrench, Zap } from "lucide-react";
import { IconButton } from "./ui/IconButton";
import { FlyoutCard, type FlyoutAnchor } from "./composer-flyout";
import type { ComposerOption } from "./ComposerSelector";
import { PROMPT_SCOPE_LABEL } from "../lib/prompt-library";
import "../styles/composer-selector.css";

export type ComposerMenuKind = "add" | "team" | "expert" | "cap" | "agent" | "skill" | "prompt" | "style" | "mode";
export const COMPOSER_MENU_ITEMS = [
  { kind: "team", label: "专家团", icon: <Users size={15} /> },
  { kind: "expert", label: "智能体", icon: <UserRound size={15} /> },
  { kind: "cap", label: "天王流派", icon: <BookMarked size={15} /> },
  { kind: "skill", label: "技能", icon: <Wrench size={15} /> },
  { kind: "prompt", label: "模板", icon: <BookMarked size={15} /> },
  { kind: "style", label: "风格", icon: <BookMarked size={15} /> },
] as const;

export function ComposerAddButton({ open, onClick, disabled, loading, more, count = 0, className = "" }: {
  open: boolean; onClick: () => void; disabled?: boolean; loading?: boolean; more?: boolean; count?: number; className?: string;
}) {
  return <IconButton size="sm" variant="ghost" className={`cp-add ${className}`} disabled={disabled}
    title="添加" aria-label="添加" aria-expanded={open} aria-haspopup="dialog" onClick={onClick}>
    {loading ? <Loader2 size={19} className="cp-spin" /> : more ? <MoreHorizontal size={21} /> : <Plus size={21} />}
    {count > 0 && <span className="ga-skill-count">{count}</span>}
  </IconButton>;
}

interface MenuPanel {
  options: readonly (ComposerOption & { group?: string })[];
  query?: string; onQuery?: (query: string) => void; searchPlaceholder?: string;
  onPick: (option: ComposerOption) => void; onCompositionChange?: (composing: boolean) => void;
  scope?: { once: boolean; onChange: (once: boolean) => void };
  loading?: boolean; error?: string | null; empty?: string;
  onRetry?: () => void; onMore?: () => void; members?: boolean;
}

function CapabilityPanel({ options, query = "", onQuery, searchPlaceholder = "搜索名称、步骤或标签…", onPick,
  onCompositionChange, scope, loading, error, empty, onRetry, onMore, members }: MenuPanel) {
  const list = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  useEffect(() => setActive(0), [query, options]);
  const keyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('button[role="option"]');
    if (!buttons?.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault(); const next = (active + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      setActive(next); buttons[next]?.focus({ preventScroll: true }); buttons[next]?.scrollIntoView?.({ block: "nearest" });
    } else if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.getAttribute("role") === "combobox") {
      event.preventDefault(); buttons[Math.min(active, buttons.length - 1)]?.click();
    }
  };
  const groups = new Map<string, typeof options[number][]>();
  for (const option of options) { const key = members ? option.group ?? "" : ""; const group = groups.get(key); if (group) group.push(option); else groups.set(key, [option]); }
  return <div className="cfl-panel" onKeyDown={keyDown}>
    {onQuery && <label className="cfl-search"><Search size={14} /><input role="combobox" aria-expanded aria-label={searchPlaceholder.replace(/…$/, "")} placeholder={searchPlaceholder}
      value={query} onChange={event => onQuery(event.target.value)} onCompositionStart={() => onCompositionChange?.(true)} onCompositionEnd={() => onCompositionChange?.(false)} /></label>}
    {scope && <div className="composer-selector-scope"><span>{scope.once ? "仅本次使用" : PROMPT_SCOPE_LABEL}</span>
      <label><input type="checkbox" checked={scope.once} onChange={event => scope.onChange(event.target.checked)} />仅本次使用</label></div>}
    <div className="cfl-items" ref={list} role="listbox" aria-label={members ? "成员列表" : "可选条目"}>
      {loading && !options.length && <div className="composer-selector-state" role="status"><Loader2 size={16} className="cp-spin" /><span>正在读取目录…</span></div>}
      {error && <div className="composer-selector-state is-error" role="alert"><span>{error}</span>{onRetry && <button type="button" onClick={onRetry}>重试</button>}</div>}
      {[...groups].map(([group, items]) => <div key={group}>
        {group && <div className="cfl-group">{group}</div>}
        {items.map(option => <div className="composer-selector-row" key={option.key}>
          <button type="button" role="option" aria-selected={option.selected ?? false} disabled={option.disabled}
            onFocus={event => setActive([...list.current!.querySelectorAll('button[role="option"]')].indexOf(event.currentTarget))}
            aria-label={option.action ? `${option.title} · 查看成员` : undefined} className="cfl-item" onClick={() => onPick(option)}>
            <span className="composer-selector-icon">{option.icon ?? <BookMarked size={15} />}</span>
            <span className="cfl-item-copy"><strong>{option.title}</strong>{option.sub && <small>{option.sub}</small>}{members && option.desc && <small className="composer-selector-desc">{option.desc}</small>}</span>
            {option.selected ? <Check size={14} className="cfl-chev" /> : members ? <span className="composer-selector-pick">召唤</span> : <ChevronRight size={13} className="cfl-chev" />}
          </button>
          {option.action && <button type="button" className="composer-selector-action" aria-label={`${option.action.label}：${option.title}`} onClick={option.action.onClick}>{option.action.label}</button>}
        </div>)}
      </div>)}
      {!loading && !error && !options.length && <div className="composer-selector-state">{empty ?? (query ? "没有匹配的条目" : "暂无可用资料")}</div>}
      {onMore && <button type="button" className="composer-selector-more" disabled={loading} onClick={onMore}>加载更多</button>}
    </div>
  </div>;
}

/** Every chat uses the same add button cascade; controllers supply data and selection contracts. */
export function ComposerCapabilityMenu({ menu, root, textarea, onSection, onClose, onFiles, section, members, showMode, menuItems, distill }: {
  menu: ComposerMenuKind; root: RefObject<HTMLElement | null>; textarea: RefObject<HTMLTextAreaElement | null>;
  onSection: (kind: ComposerMenuKind) => void; onClose: () => void; onFiles: () => void;
  section?: MenuPanel; members?: MenuPanel; showMode?: boolean;
  menuItems?: readonly ComposerMenuKind[];
  /** 蒸馏模式开关（附件旁第一排）：开启后在输入框里粘贴文字/传文件发送即蒸馏。 */
  distill?: { active: boolean; onToggle: () => void };
}) {
  const rows = useRef(new Map<string, HTMLElement>()), timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rootCard = useRef<HTMLDivElement>(null), sectionCard = useRef<HTMLDivElement>(null), memberCard = useRef<HTMLDivElement>(null);
  const cards = [rootCard, sectionCard, memberCard];
  const [plus, setPlus] = useState<FlyoutAnchor | null>(null), [anchor, setAnchor] = useState<FlyoutAnchor | null>(null);
  const cancel = () => { if (timer.current !== null) { clearTimeout(timer.current); timer.current = null; } };
  const switchTo = (kind: ComposerMenuKind) => { cancel(); onSection(kind); };
  const measure = () => {
    const button = root.current?.querySelector('button.cp-add[aria-haspopup="dialog"]');
    if (button) { const r = button.getBoundingClientRect(); setPlus({ x: r.left + r.width / 2, y: r.top }); }
    const row = rows.current.get(menu);
    if (row) { const r = row.getBoundingClientRect(); setAnchor(old => old?.x === r.right && old?.y === r.top + r.height / 2 ? old : { x: r.right, y: r.top + r.height / 2 }); }
    else setAnchor(null);
  };
  useLayoutEffect(() => { measure(); window.addEventListener("resize", measure); return () => window.removeEventListener("resize", measure); }, [menu]);
  useEffect(() => {
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (cards.some(ref => ref.current?.contains(target))) return;
      if (target instanceof Element && root.current?.contains(target.closest('button[aria-haspopup="dialog"]'))) return;
      onClose();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); onClose(); textarea.current?.focus(); } };
    document.addEventListener("mousedown", outside); document.addEventListener("keydown", escape);
    return () => { cancel(); document.removeEventListener("mousedown", outside); document.removeEventListener("keydown", escape); };
  }, [onClose]);
  const availableItems = menuItems ? COMPOSER_MENU_ITEMS.filter(item => menuItems.includes(item.kind)) : COMPOSER_MENU_ITEMS;
  const items = showMode ? [...availableItems, { kind: "mode" as const, label: "推进方式", icon: <Zap size={15} /> }] : availableItems;
  if (!plus) return null;
  return <>
    <FlyoutCard anchor={plus} side="up" width={196} label="添加菜单" testId="composer-add-menu">
      <div className="cfl-list" ref={cards[0]} onMouseLeave={cancel}>
        <button type="button" className="cfl-row" onMouseEnter={cancel} onClick={onFiles}><Paperclip size={15} /><span>附件</span></button>
        {distill && (
          <button type="button" className={`cfl-row${distill.active ? " is-active" : ""}`} onMouseEnter={cancel}
            aria-pressed={distill.active} onClick={distill.onToggle}>
            <Sparkles size={15} /><span>蒸馏{distill.active ? " · 开启中" : ""}</span>
          </button>
        )}
        {items.map(item => <button type="button" key={item.kind} ref={el => {
          if (!el) { rows.current.delete(item.kind); return; }
          rows.current.set(item.kind, el);
          if (menu === item.kind) { const r = el.getBoundingClientRect(); setAnchor(old => old?.x === r.right && old?.y === r.top + r.height / 2 ? old : { x: r.right, y: r.top + r.height / 2 }); }
        }}
          className={`cfl-row${menu === item.kind ? " is-active" : ""}`} aria-expanded={menu === item.kind}
          onMouseEnter={() => { cancel(); if (menu !== item.kind) timer.current = setTimeout(() => { timer.current = null; onSection(item.kind); }, 320); }} onClick={() => switchTo(item.kind)}>
          {item.icon}<span>{item.label}</span><ChevronRight size={13} className="cfl-chev" />
        </button>)}
      </div>
    </FlyoutCard>
    {menu !== "add" && anchor && section && <FlyoutCard anchor={anchor} side="right" width={312} label={items.find(item => item.kind === menu)?.label ?? "选择"} testId="composer-section-menu">
      <div ref={cards[1]}><CapabilityPanel {...section} /></div>
    </FlyoutCard>}
    {menu === "team" && anchor && members && <FlyoutCard anchor={{ x: anchor.x + 312, y: anchor.y }} side="right" width={312} label="专家团成员" testId="composer-members-menu">
      <div ref={cards[2]}><CapabilityPanel {...members} members /></div>
    </FlyoutCard>}
  </>;
}
