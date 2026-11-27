import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Brain, Check, ChevronDown, Loader2, Video } from "lucide-react";
import type { ModelChoice } from "../hooks/use-composer-data";
import "../styles/model-picker.css";
import { MODEL_CONFIG_CHANGED, MODEL_THINKING_EVENT, readThinkingChoice, writeThinkingChoice } from "../lib/model-choice";
import { OverlayPortal } from "./OverlayPortal";

export type ModelPickerVideoOption = {
  service: string;
  label: string;
  selected: boolean;
  onToggle: () => void;
};

function isMenuClipped(menu: HTMLElement) {
  const bounds = menu.getBoundingClientRect();
  for (let parent = menu.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const edge = parent.getBoundingClientRect();
    if (/(hidden|clip|auto|scroll)/u.test(style.overflowY) && (bounds.top < edge.top || bounds.bottom > edge.bottom)) return true;
    if (/(hidden|clip|auto|scroll)/u.test(style.overflowX) && (bounds.left < edge.left || bounds.right > edge.right)) return true;
  }
  return false;
}

/**
 * ModelPicker —— 使用态模型选择的统一组件。
 *
 * 创作台/剧场/六师随行的 Composer、智能体与拆书聊天的 GeneralComposer、
 * 工作台失败卡「换模型重试」共用这一个下拉；读写都走 useComposerData
 * 的同一份窗口级状态（model-choice.ts），本组件只管渲染与弹出交互。
 *
 * 菜单顶部是「思考模式」开关（2026-10-04）：用户对本次会话的显式表态，
 * 随请求透传；尚未保存窗口选择时显示默认开启，发送有效bool。
 *
 * 边界：设置页的「全局默认模型」是配置态（写数据库），不归它管。
 */
export function ModelPicker({
  models, selected, onChange, disabled, allowThinkingWhileDisabled, compact, onManage, fallback, notice, loading, onLoadModels, triggerClassName, videoOptions, ariaLabel = "当前模型",
}: {
  readonly models: ReadonlyArray<ModelChoice>;
  readonly selected: ModelChoice | null;
  readonly onChange: (m: ModelChoice) => void;
  readonly disabled?: boolean;
  readonly allowThinkingWhileDisabled?: boolean;
  /** 紧凑变体：聊天工具栏、失败卡里带边框的小号按钮。 */
  readonly compact?: boolean;
  /** 菜单底部的「模型配置 →」入口（创作台有，其他场景不传）。 */
  readonly onManage?: () => void;
  /** 未选择时按钮上显示的兜底文案（项目配置里的模型名）。 */
  readonly fallback?: string;
  readonly notice?: string | null;
  readonly loading?: boolean;
  readonly onLoadModels?: (refresh?: boolean) => void;
  readonly ariaLabel?: string;
  /** 页面借用共享按钮规格，不改变模型菜单与选择状态。 */
  readonly triggerClassName?: string;
  readonly videoOptions?: readonly ModelPickerVideoOption[];
}) {

/** 厂商字标：模型行左侧的圆形小图标。取品牌词的首字母（DeepSeek→D、GLM→G、Kimi→K…）。 */
function vendorMark(serviceLabel: string): string {
  const word = serviceLabel.replace(/[^\u4e00-\u9fa5A-Za-z0-9].*$/, "").trim() || serviceLabel.trim();
  return (word.match(/[A-Za-z]/)?.[0] ?? word.slice(0, 1) ?? "?").toUpperCase();
}

/** 厂商标签的稳定色相：同一厂商永远同色（品牌感的最低成本形态）。 */
function vendorHue(serviceLabel: string): number {
  let h = 0;
  for (const ch of serviceLabel) h = (h * 31 + ch.codePointAt(0)!) % 360;
  return h;
}

  const [open, setOpen] = useState(false);
  const [floating, setFloating] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  /** 思考开关：开/关两态。 */
  const [thinking, setThinking] = useState<boolean | null>(() => readThinkingChoice());
  /** 菜单弹出方向：触发器在视口下半 → 向上弹，否则向下弹。打开时算一次。 */
  const [drop, setDrop] = useState<"up" | "down">("up");
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sync = () => setThinking(readThinkingChoice());
    window.addEventListener(MODEL_THINKING_EVENT, sync);
    return () => window.removeEventListener(MODEL_THINKING_EVENT, sync);
  }, []);

  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node) && !menuRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (menuRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true });
      setOpen(false);
    };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", esc); };
  }, [open]);

  useLayoutEffect(() => {
    const menu = menuRef.current, trigger = triggerRef.current;
    if (!open || !menu || !trigger) return;
    const place = () => {
      if (!floating) {
        if (isMenuClipped(menu)) setFloating(true);
        return;
      }
      const anchor = trigger.getBoundingClientRect();
      const gap = 8;
      const above = anchor.top - gap * 2;
      const below = window.innerHeight - anchor.bottom - gap * 2;
      const opensUp = above > below;
      const width = menu.offsetWidth;
      menu.style.left = `${Math.max(gap, Math.min(anchor.right - width, window.innerWidth - width - gap))}px`;
      menu.style.top = opensUp ? "auto" : `${anchor.bottom + gap}px`;
      menu.style.bottom = opensUp ? `${window.innerHeight - anchor.top + gap}px` : "auto";
      menu.style.maxHeight = `min(420px, ${Math.max(above, below, 0)}px)`;
    };
    place();
    if (floating) menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    const size = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    size?.observe(menu);
    size?.observe(trigger);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      size?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, floating]);

  /** 按服务分组——同名模型挂在不同服务下是两回事。 */
  const groups = useMemo(() => {
    const by = new Map<string, ModelChoice[]>();
    for (const m of models) {
      const arr = by.get(m.service);
      if (arr) arr.push(m); else by.set(m.service, [m]);
    }
    return [...by.entries()];
  }, [models]);

  const usable = models.length > 0;
  const thinkingAlwaysOn = (models.find(model => model.id === selected?.id && model.service === selected?.service)?.thinkingAlwaysOn
    ?? selected?.thinkingAlwaysOn) === true;
  const missing = !loading && selected && !models.some(m => m.id === selected.id && m.service === selected.service);
  const selectedVideo = videoOptions?.find(option => option.selected);
  return (
    <div className="cp-model-wrap" ref={rootRef}>
      <button
        ref={triggerRef}
        className={`cp-model${compact ? " is-compact" : ""}${notice ? " is-unavailable" : ""}${loading ? " is-loading" : ""}${triggerClassName ? ` ${triggerClassName}` : ""}`}
        disabled={disabled && !allowThinkingWhileDisabled}
        aria-label={ariaLabel} aria-haspopup="listbox" aria-expanded={open}
        title={[selected ? `${selected.serviceLabel} · ${selected.name}` : "选择模型", selectedVideo?.label].filter(Boolean).join(" / ")}
        onClick={() => {
          if (!open) {
            setFloating(false);
            onLoadModels?.();
            // 弹出方向：按钮在视口下半部 → 菜单向上弹（创作台输入框在底部），
            // 在上半部 → 向下弹。量按钮中心与视口中线。
            const rect = rootRef.current?.getBoundingClientRect();
            if (rect) setDrop(rect.top + rect.height / 2 > window.innerHeight / 2 ? "up" : "down");
          }
          setOpen(v => !v);
        }}
      >
        <span className="cp-model-name">{selected?.name ?? fallback ?? "选择模型"}</span>
        {selectedVideo && <Video size={14} className="cp-model-check" aria-label={selectedVideo.label} />}
        {notice && <span className="cp-model-unavailable">不可用</span>}
        <ChevronDown size={13} />
      </button>
      {open && (
        <OverlayPortal enabled={floating}>
          <div className={`cp-model-menu drop-${drop}${floating ? " is-floating" : ""}`} role="listbox" aria-label={ariaLabel} ref={menuRef}>
            {/* 思考模式开关行（WorkBuddy「Max 模式」形态）：图标+名称在左，拨杆在右，
                行底一条分隔线与模型列表隔开。两态所见即所发：没碰过拨杆=默认开。 */}
            <div className="cp-model-thinking" role="group" aria-label={thinkingAlwaysOn ? "思考深度" : "思考模式"}>
              <span className="cp-model-thinking-label" title={thinkingAlwaysOn
                ? "当前模型始终思考：使用默认深度或最低深度；最低深度仍会产生思考和相应用量。"
                : "按所选模型的能力发送思考选择。开启通常增加耗时和用量；关闭时请求该模型支持的关闭方式。"}>
                <Brain size={15} strokeWidth={2.2} /> {thinkingAlwaysOn ? "思考深度" : "思考模式"}
              </span>
              <span className="cp-model-thinking-side">
                <button
                  type="button" role="switch" disabled={disabled && !allowThinkingWhileDisabled} aria-checked={thinking !== false}
                  className={`cp-thinking-toggle${thinking !== false ? " is-on" : ""}`}
                  aria-label={thinkingAlwaysOn ? thinking !== false ? "使用最低思考深度" : "使用默认思考深度" : thinking !== false ? "关闭思考模式" : "开启思考模式"}
                  title={thinkingAlwaysOn
                    ? thinking !== false ? "默认思考深度；点击使用最低深度" : "最低思考深度；点击使用默认深度"
                    : thinking !== false ? "已请求开启思考；点击关闭" : "已请求关闭思考；点击开启"}
                  onClick={() => {
                    // Preserve the user's bool; the shared server policy applies model capability.
                    const next = thinking === false;
                    setThinking(next);
                    writeThinkingChoice(next);
                  }}
                >
                  <span className="cp-thinking-knob" />
                </button>
              </span>
            </div>
            <section className="cp-model-options">
              {Boolean(videoOptions?.length) && <section className="cp-model-grp" aria-label="视频生成">
                <header className="cp-model-grp-h">视频生成</header>
                {videoOptions?.map(videoOption => <button key={videoOption.service} type="button" className={`cp-model-item${videoOption.selected ? " is-on" : ""}`}
                  aria-pressed={videoOption.selected} disabled={disabled}
                  onClick={() => { videoOption.onToggle(); setOpen(false); if (floating) triggerRef.current?.focus({ preventScroll: true }); }}>
                  <Video size={15} aria-hidden="true" />
                  <span className="cp-model-item-name">{videoOption.label}</span>
                  {videoOption.selected && <Check size={14} className="cp-model-check" aria-hidden="true" />}
                </button>)}
              </section>}
              {notice && <p className="cp-model-notice">{notice}</p>}
              {loading && <p className="cp-model-empty" role="status"><Loader2 size={14} className="cp-spin" /> 正在读取模型…</p>}
              {missing && <button type="button" role="option" aria-selected="true" disabled>{selected.serviceLabel} · {selected.name}（不可用）</button>}
              {!usable && !loading && !notice && <p className="cp-model-empty">暂无可用模型，请重试或检查服务配置。</p>}
              {groups.map(([svc, list]) => (
                <div key={svc} className="cp-model-grp">
                  <div className="cp-model-grp-h">{list[0]!.serviceLabel}</div>
                  {list.map((m) => {
                    const on = m.id === selected?.id && m.service === selected?.service;
                    const hue = vendorHue(m.serviceLabel);
                    return (
                      <button key={`${m.service}:${m.id}`} role="option" aria-selected={on} disabled={disabled}
                        className={`cp-model-item${on ? " is-on" : ""}`}
                        onClick={() => { onChange(m); setOpen(false); if (floating) triggerRef.current?.focus({ preventScroll: true }); }}>
                        <span className="cp-model-vendor" style={{
                          background: `hsl(${hue} 42% 91%)`,
                          color: `hsl(${hue} 55% 32%)`,
                        }} aria-hidden="true">{vendorMark(m.serviceLabel)}</span>
                        <span className="cp-model-item-name">{m.name}</span>
                        {on && <svg className="cp-model-check" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8.5l3.2 3L13 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                      </button>
                    );
                  })}
                </div>
              ))}
              <button type="button" className="cp-model-manage" disabled={disabled || loading} onClick={() => onLoadModels ? onLoadModels(true) : window.dispatchEvent(new Event(MODEL_CONFIG_CHANGED))}>重新加载模型</button>
              {onManage && <button className="cp-model-manage" disabled={disabled} onClick={onManage}>模型设置 ↗</button>}
            </section>
          </div>
        </OverlayPortal>
      )}
    </div>
  );
}
