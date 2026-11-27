import { forwardRef, type KeyboardEvent, type ReactNode, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { Search, X, ArrowLeft, ChevronRight, Check, Loader2 } from "lucide-react";
import { PROMPT_SCOPE_LABEL } from "../lib/prompt-library";
import "../styles/composer-selector.css";

export interface ComposerOption {
  key: string; title: string; sub?: string; desc?: string; icon?: ReactNode; tone?: string; selected?: boolean; disabled?: boolean; apply: () => void | Promise<void>;
  action?: { label: string; onClick: () => void };
}
export interface ComposerSelectorHandle { handleKeyDown: (event: KeyboardEvent) => boolean }

/** Both composers keep the real textarea focused when a slash opens this menu. */
export const ComposerSelector = forwardRef<ComposerSelectorHandle, {
  tabs: ReadonlyArray<{ kind: string; label: string; icon?: ReactNode }>;
  tab: string; onTab: (tab: string) => void; query: string; onQuery: (query: string) => void; typed: boolean;
  options: readonly ComposerOption[]; onPick: (option: ComposerOption) => void; onClose: () => void;
  promptScope?: { once: boolean; onChange: (once: boolean) => void };
  loading?: boolean; error?: string | null; empty?: string;
  onMore?: () => void; onRetry?: () => void;
  title?: string; hint?: string; searchPlaceholder?: string; toolbar?: ReactNode; pickLabel?: string;
  onCompositionChange?: (composing: boolean) => void;
  compact?: boolean; searchable?: boolean; navigation?: boolean; onBack?: () => void;
  onHover?: (option: ComposerOption) => void; navigationOptions?: readonly ComposerOption[];
  sidebar?: ReactNode;
}>(function ComposerSelector({ tabs, tab, onTab, query, onQuery, typed, options, onPick, onClose, promptScope, loading, error, empty, onMore, onRetry,
  title = "选择能力", hint, searchPlaceholder = "搜索名称、步骤或标签…", toolbar, pickLabel = "选择", onCompositionChange,
  compact = false, searchable = true, navigation = false, onBack, onHover, navigationOptions, sidebar }, ref) {
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const keyboardScroll = useRef(false);
  const id = useId();
  const index = Math.min(active, Math.max(options.length - 1, 0));
  useEffect(() => setActive(0), [tab, query]);
  useEffect(() => {
    if (typed) return;
    if (searchable) panel.current?.querySelector<HTMLInputElement>('input[role="combobox"]')?.focus({ preventScroll: true });
    else list.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [tab, searchable, typed]);
  useEffect(() => {
    if (!keyboardScroll.current) return;
    keyboardScroll.current = false;
    const box = list.current, item = box?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!box || !item) return;
    const row = item.getBoundingClientRect(), bounds = box.getBoundingClientRect();
    if (row.top < bounds.top) box.scrollTop += row.top - bounds.top;
    else if (row.bottom > bounds.bottom) box.scrollTop += row.bottom - bounds.bottom;
  }, [index]);
  useLayoutEffect(() => {
    if (!compact || !panel.current) return;
    const el = panel.current;
    const place = () => {
      el.style.removeProperty("top"); el.style.removeProperty("bottom"); el.style.removeProperty("max-height"); el.style.removeProperty("min-height"); el.style.removeProperty("left");
      if (window.innerWidth <= 768) return;
      const anchor = el.parentElement!.getBoundingClientRect();
      const above = Math.max(0, anchor.top - 8), below = Math.max(0, window.innerHeight - anchor.bottom - 8);
      const height = Math.min(480, window.innerHeight * .65, Math.max(above, below));
      el.style.maxHeight = `${height}px`;
      if (navigation || navigationOptions) el.style.minHeight = `${Math.min(424, height)}px`;
      if (below > above) {
        el.style.top = "calc(100% + 8px)"; el.style.bottom = "auto";
      }
      const right = el.getBoundingClientRect().right;
      if (right > window.innerWidth - 16) el.style.left = `${window.innerWidth - 16 - right}px`;
    };
    place(); window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [compact, Boolean(navigationOptions), Boolean(sidebar)]);
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return false;
    if (event.key === "Escape") { event.preventDefault(); onClose(); return true; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault(); const next = (index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % Math.max(options.length, 1);
      keyboardScroll.current = true; setActive(next); if (!searchable) list.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[next]?.focus({ preventScroll: true }); return true;
    }
    if (!searchable && event.key === "Tab") { onClose(); return true; }
    if (event.key === "Enter" || (event.key === "Tab" && !event.shiftKey && options[index])) {
      event.preventDefault(); if (!loading && !error && options[index] && !options[index]!.disabled) onPick(options[index]!); return true;
    }
    return false;
  };
  useImperativeHandle(ref, () => ({ handleKeyDown }));
  /*
   * 悬浮意图（2026-10-04）：指针从「+」扫向面板的路径会掠过侧栏其他分区，
   * 零延迟切换就是老板报的「还没放到流派上，流派子界面自己蹦出来」。改为
   * 停留 320ms 才切换，移出即取消；点击永远即时，键盘路径不受影响。
   */
  const hoverTimer = useRef<number | null>(null);
  const armHover = (option: ComposerOption) => {
    // 先清再判：扫过不可切换的行（附件/禁用）也必须撤掉上一行挂着的定时器，
    // 否则指针离开后它仍会到点切换（实测踩过）。
    if (hoverTimer.current !== null) { window.clearTimeout(hoverTimer.current); hoverTimer.current = null; }
    if (option.disabled || option.key === "file" || !window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) return;
    hoverTimer.current = window.setTimeout(() => { hoverTimer.current = null; onHover?.(option); }, 320);
  };
  const cancelHover = () => {
    if (hoverTimer.current !== null) { window.clearTimeout(hoverTimer.current); hoverTimer.current = null; }
  };
  useEffect(() => cancelHover, []);
  return <div ref={panel} className={`composer-selector${compact ? " is-compact" : ""}${navigation ? " is-navigation" : ""}${navigationOptions ? " has-navigation" : ""}${sidebar ? " has-sidebar" : ""}`} role="dialog" aria-label={title}>
    <div className="composer-selector-heading">{onBack && <button type="button" className="composer-selector-close" aria-label="返回上一级" onClick={onBack}><ArrowLeft size={17} /></button>}<div><strong>{title}</strong>{hint && <p>{hint}</p>}</div>
      <button type="button" className="composer-selector-close" aria-label="关闭选择菜单" onClick={onClose}><X size={18} /></button></div>
    {tabs.length > 0 && <div className="composer-selector-tabs" role="tablist" aria-label="能力分类">
      {tabs.map(item => <button key={item.kind} type="button" role="tab" aria-selected={tab === item.kind}
        onClick={() => onTab(item.kind)}>{item.icon}{item.label}</button>)}
    </div>}
    {!typed && searchable && <label className="composer-selector-search"><Search size={17} /><input aria-label={`搜索${title}`}
      value={query} onChange={event => onQuery(event.target.value)} onKeyDown={handleKeyDown} placeholder={searchPlaceholder}
      onCompositionStart={() => onCompositionChange?.(true)} onCompositionEnd={() => onCompositionChange?.(false)}
      role="combobox" aria-expanded="true" aria-controls={id} aria-activedescendant={options[index] ? `${id}-${index}` : undefined} /></label>}
    {toolbar}
    {promptScope && <div className="composer-selector-scope"><span>{promptScope.once ? "仅本次使用" : PROMPT_SCOPE_LABEL}</span>
      <label><input type="checkbox" checked={promptScope.once} onChange={event => promptScope.onChange(event.target.checked)} />仅本次使用</label></div>}
    <div className="composer-selector-list" ref={list} id={id} role="listbox" aria-label="可选能力" onMouseLeave={cancelHover} onKeyDown={!searchable ? handleKeyDown : undefined}>
      {loading && <div className="composer-selector-state" role="status"><Loader2 size={18} className="cp-spin" /><span>正在读取{options.length ? "更新" : "目录"}，可以继续输入搜索…</span></div>}
      {error && <div className="composer-selector-state is-error" role="alert"><span>{error}</span>{onRetry && <button type="button" onClick={onRetry}>重试</button>}</div>}
      {!loading && !error && !options.length && <div className="composer-selector-state"><Search size={22} /><span>{empty ?? (query ? `没有匹配「${query}」的条目` : "暂无可选条目")}</span></div>}
      {options.map((option, position) =>
        <div className="composer-selector-row" key={option.key}>
          <button type="button" role="option" id={`${id}-${position}`} aria-selected={position === index} aria-label={`${option.title} · ${option.selected ? "已选择" : pickLabel}`}
            disabled={loading || Boolean(error) || option.disabled} className="composer-selector-option" onFocus={() => setActive(position)} onMouseEnter={() => { setActive(position); if (navigation && !loading && !error) armHover(option); }} onClick={() => onPick(option)}>
            <span className="composer-selector-icon">{option.icon ?? <ChevronRight size={16} />}</span>
            <span className="composer-selector-copy"><strong>{option.title}</strong>{option.sub && <small>{option.sub}</small>}{option.desc && <small className="composer-selector-desc" title={option.desc}>{option.desc}</small>}</span>
            <span className="composer-selector-pick">{option.selected ? <><Check size={14} />{!compact && "已选择"}</> : navigation ? <ChevronRight size={14} /> : !compact && pickLabel}</span>
          </button>
          {option.action && <button type="button" className="composer-selector-action" disabled={loading} aria-label={`${option.action.label}：${option.title}`} onClick={option.action.onClick}>{option.action.label}<ChevronRight size={14} /></button>}
        </div>)}
      {onMore && <button type="button" className="composer-selector-more" disabled={loading} onClick={onMore}>加载更多</button>}
    </div>
    {navigationOptions && <nav className="composer-selector-navigation" aria-label="添加分类" onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
      if (event.key === "ArrowRight") { event.preventDefault(); panel.current?.querySelector<HTMLInputElement>('input[role="combobox"]')?.focus({ preventScroll: true }); }
    }}><span>添加</span>{navigationOptions.map(option => <button key={option.key} type="button" disabled={option.disabled}
      aria-current={option.key === tab ? "page" : undefined} onMouseEnter={() => armHover(option)} onMouseLeave={cancelHover} onClick={option.apply}>
      {option.icon}<span>{option.title}</span>{option.key !== "file" && <ChevronRight size={14} />}
    </button>)}</nav>}
    {sidebar}
    {!compact && <div className="composer-selector-footer"><span>{options.length ? `${options.length} 项${onMore ? " · 可继续加载" : ""}` : "按需读取资料"}</span><span>↑↓ 选择 · Enter 确认 · Esc 关闭</span></div>}
  </div>;
});
