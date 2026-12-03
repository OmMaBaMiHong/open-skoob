import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Brain, Check, ChevronDown, Image as ImageIcon, Loader2, MessageSquareText, Video } from "lucide-react";
import type { ModelChoice } from "../hooks/use-composer-data";
import "../styles/model-picker.css";
import { MODEL_CONFIG_CHANGED, MODEL_THINKING_EVENT, readThinkingChoice, writeThinkingChoice } from "../lib/model-choice";
import { OverlayPortal } from "./OverlayPortal";

export type ModelPickerVideoOption = {
  service: string;
  model?: string;
  label: string;
  selected: boolean;
  onToggle: () => void;
};

export type ModelThinkingControl = {
  value: boolean | null;
  disabled: boolean;
  onChange: (value: boolean) => void;
};

type ModelTab = "text" | "image";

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

function groupByService(list: ReadonlyArray<ModelChoice>) {
  const by = new Map<string, ModelChoice[]>();
  for (const m of list) {
    const arr = by.get(m.service);
    if (arr) arr.push(m); else by.set(m.service, [m]);
  }
  return [...by.entries()];
}

/** 小说文本与封面、插图的模型选择。 */
export function ModelPicker({
  models, selected, onChange, imageModels, selectedImage, onImageChange, disabled, allowThinkingWhileDisabled, thinkingControl, compact, onManage, fallback, notice, loading, onLoadModels, triggerClassName, videoOptions, ariaLabel = "当前模型",
}: {
  readonly models: ReadonlyArray<ModelChoice>;
  readonly selected: ModelChoice | null;
  readonly onChange: (m: ModelChoice) => void;
  readonly imageModels?: ReadonlyArray<ModelChoice>;
  readonly selectedImage?: ModelChoice | null;
  readonly onImageChange?: (m: ModelChoice | null) => void;
  readonly disabled?: boolean;
  readonly allowThinkingWhileDisabled?: boolean;
  readonly thinkingControl?: ModelThinkingControl;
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
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ModelTab>("text");
  const [floating, setFloating] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  /** 思考开关：开/关两态。 */
  const [storedThinking, setThinking] = useState<boolean | null>(() => readThinkingChoice());
  const thinking = thinkingControl ? thinkingControl.value : storedThinking;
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

  const groups = useMemo(() => groupByService(models), [models]);
  const imageGroups = useMemo(() => groupByService(imageModels ?? []), [imageModels]);

  const usable = models.length > 0;
  const thinkingAlwaysOn = (models.find(model => model.id === selected?.id && model.service === selected?.service)?.thinkingAlwaysOn
    ?? selected?.thinkingAlwaysOn) === true;
  const missing = !loading && selected && !models.some(m => m.id === selected.id && m.service === selected.service);
  const missingImage = !loading && selectedImage && !(imageModels ?? []).some(m => m.id === selectedImage.id && m.service === selectedImage.service);
  const selectedVideo = videoOptions?.find(option => option.selected);
  const showImageTab = Boolean(onImageChange) || Boolean(imageModels?.length) || Boolean(selectedImage);

  const closeMenu = () => {
    setOpen(false);
    if (floating) triggerRef.current?.focus({ preventScroll: true });
  };
  const openMenu = (targetTab: ModelTab) => {
    if (open && (!showImageTab || activeTab === targetTab)) {
      setOpen(false);
      return;
    }
    if (!open) {
      setFloating(false);
      onLoadModels?.();
      const rect = rootRef.current?.getBoundingClientRect();
      if (rect) setDrop(rect.top + rect.height / 2 > window.innerHeight / 2 ? "up" : "down");
    }
    if (showImageTab) setActiveTab(targetTab);
    setOpen(true);
  };

  const thinkingRow = (
    <div className="cp-model-thinking" role="group" aria-label={thinkingAlwaysOn ? "思考深度" : "思考模式"}>
      <span className="cp-model-thinking-label" title={thinkingAlwaysOn
        ? "当前模型始终思考：使用默认深度或最低深度；最低深度仍会产生思考和相应用量。"
        : "按所选模型的能力发送思考选择。开启通常增加耗时和用量；关闭时请求该模型支持的关闭方式。"}>
        <Brain size={15} strokeWidth={2.2} /> {thinkingAlwaysOn ? "思考深度" : "思考模式"}
      </span>
      <span className="cp-model-thinking-side">
        <button
          type="button" role="switch" disabled={thinkingControl?.disabled || (disabled && !allowThinkingWhileDisabled)} aria-checked={thinking !== false}
          className={`cp-thinking-toggle${thinking !== false ? " is-on" : ""}`}
          aria-label={thinkingAlwaysOn ? thinking !== false ? "使用最低思考深度" : "使用默认思考深度" : thinking !== false ? "关闭思考模式" : "开启思考模式"}
          title={thinkingAlwaysOn
            ? thinking !== false ? "默认思考深度；点击使用最低深度" : "最低思考深度；点击使用默认深度"
            : thinking !== false ? "已请求开启思考；点击关闭" : "已请求关闭思考；点击开启"}
          onClick={() => {
            // Preserve the user's bool; the shared server policy applies model capability.
            const next = thinking === false;
            if (thinkingControl) thinkingControl.onChange(next);
            else {
              setThinking(next);
              writeThinkingChoice(next);
            }
          }}
        >
          <span className="cp-thinking-knob" />
        </button>
      </span>
    </div>
  );

  const tooltip = showImageTab
    ? [
      `文本/Agent：${selected ? `${selected.serviceLabel} · ${selected.name}` : "未选择"}`,
      showImageTab ? `生图：${selectedImage ? `${selectedImage.serviceLabel} · ${selectedImage.name}` : "默认路由"}` : "",
    ].filter(Boolean).join(" | ")
    : [selected ? `${selected.serviceLabel} · ${selected.name}` : "选择模型", selectedVideo?.label].filter(Boolean).join(" / ");


  return (
    <div className="cp-model-wrap" ref={rootRef}>
      <button
        ref={triggerRef}
        className={`cp-model${compact ? " is-compact" : ""}${notice ? " is-unavailable" : ""}${loading ? " is-loading" : ""}${showImageTab ? " has-dual-model" : ""}${triggerClassName ? ` ${triggerClassName}` : ""}`}
        disabled={disabled && !allowThinkingWhileDisabled}
        aria-label={ariaLabel} aria-haspopup="listbox" aria-expanded={open}
        title={tooltip}
        onClick={event => {
          const target = event.target as Element | null;
          if (showImageTab && target?.closest(".cp-model-badge--image")) { openMenu("image"); return; }
          openMenu("text");
        }}
      >
        {showImageTab ? (
          <span className="cp-model-badge cp-model-badge--text" aria-label={`文本模型：${selected?.name ?? fallback ?? "未选择"}`}>
            <MessageSquareText size={11} aria-hidden="true" />
            <span className="cp-model-name">{selected?.name ?? fallback ?? "选择文本模型"}</span>
          </span>
        ) : (
          <span className="cp-model-name">{selected?.name ?? fallback ?? "选择模型"}</span>
        )}
        {showImageTab && selectedImage && (
          <span className="cp-model-badge cp-model-badge--image" aria-label={selectedImage ? `生图模型：${selectedImage.name}` : "生图模型：默认路由"}>
            <ImageIcon size={11} aria-hidden="true" />
            <span>{selectedImage ? selectedImage.name : "生图"}</span>
          </span>
        )}
        {selectedVideo && <Video size={14} className="cp-model-check" aria-label={selectedVideo.label} />}
        {notice && <span className="cp-model-unavailable">不可用</span>}
        <ChevronDown size={13} />
      </button>
      {open && (
        <OverlayPortal enabled={floating}>
          <div className={`cp-model-menu drop-${drop}${floating ? " is-floating" : ""}${showImageTab ? " is-dual" : ""}`} role="listbox" aria-label={ariaLabel} ref={menuRef}>
            {showImageTab ? (
              <div className="cp-model-dual-tabs" role="tablist" aria-label="多模态模型切换">
                <button type="button" role="tab" aria-selected={activeTab === "text"}
                  className={`cp-model-dual-tab is-text${activeTab === "text" ? " is-active" : ""}`}
                  onClick={() => setActiveTab("text")}>
                  <span><MessageSquareText size={11} aria-hidden="true" />文本</span>
                  <strong>{selected?.name ?? fallback ?? "待选择"}</strong>
                </button>
                {showImageTab && (
                  <button type="button" role="tab" aria-selected={activeTab === "image"}
                    className={`cp-model-dual-tab is-image${activeTab === "image" ? " is-active" : ""}`}
                    onClick={() => setActiveTab("image")}>
                    <span><ImageIcon size={11} aria-hidden="true" />生图</span>
                    <strong>{selectedImage ? selectedImage.name : "默认路由"}</strong>
                  </button>
                )}
                {selectedVideo && <Video size={14} className="cp-model-check" aria-label={selectedVideo.label} />}
              </div>
            ) : thinkingRow}
            <section className="cp-model-options">
              {showImageTab && activeTab === "image" ? (
                <section className="cp-model-grp" aria-label="图片生成">
                  <p className="cp-model-tab-caption">小说封面与插图</p>
                  {onImageChange && (
                    <button type="button" className={`cp-model-item${!selectedImage ? " is-on" : ""}`}
                      aria-pressed={!selectedImage} disabled={disabled}
                      onClick={() => onImageChange(null)}>
                      <ImageIcon size={15} aria-hidden="true" />
                      <span className="cp-model-item-name">跟随设置页「AI生图」默认路由</span>
                      {!selectedImage && <Check size={14} className="cp-model-check is-image" aria-hidden="true" />}
                    </button>
                  )}
                  {loading && !imageGroups.length && <p className="cp-model-empty" role="status"><Loader2 size={14} className="cp-spin" /> 正在读取生图模型…</p>}
                  {missingImage && <button type="button" role="option" aria-selected="true" disabled>{selectedImage.serviceLabel} · {selectedImage.name}（不可用）</button>}
                  {!loading && !imageGroups.length && <p className="cp-model-empty">暂无已接入生图服务，可在「模型设置 / 模型路由」配置 AI生图。</p>}
                  {imageGroups.map(([svc, list]) => (
                    <div key={svc} className="cp-model-grp">
                      <div className="cp-model-grp-h">{list[0]!.serviceLabel}</div>
                      {list.map(m => {
                        const on = m.id === selectedImage?.id && m.service === selectedImage?.service;
                        const hue = vendorHue(m.serviceLabel);
                        return (
                          <button key={`${m.service}:${m.id}`} type="button" role="option" aria-selected={on} disabled={disabled || !onImageChange}
                            className={`cp-model-item${on ? " is-on" : ""}`}
                            onClick={() => onImageChange?.(m)}>
                            <span className="cp-model-vendor" style={{
                              background: `hsl(${hue} 42% 91%)`,
                              color: `hsl(${hue} 55% 32%)`,
                            }} aria-hidden="true">{vendorMark(m.serviceLabel)}</span>
                            <span className="cp-model-item-name">{m.name}</span>
                            {on && <Check size={14} className="cp-model-check is-image" aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                  <button type="button" className="cp-model-manage" disabled={disabled || loading} onClick={() => onLoadModels ? onLoadModels(true) : window.dispatchEvent(new Event(MODEL_CONFIG_CHANGED))}>重新加载模型</button>
                </section>
              ) : <>
                {showImageTab && <>
                  <p className="cp-model-tab-caption">Agent 对话与小说写作</p>
                  {thinkingRow}
                </>}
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
                          onClick={() => { onChange(m); if (!showImageTab) closeMenu(); }}>
                          <span className="cp-model-vendor" style={{
                            background: `hsl(${hue} 42% 91%)`,
                            color: `hsl(${hue} 55% 32%)`,
                          }} aria-hidden="true">{vendorMark(m.serviceLabel)}</span>
                          <span className="cp-model-item-name">{m.name}</span>
                          {on && <svg className={`cp-model-check${showImageTab ? " is-text" : ""}`} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8.5l3.2 3L13 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                        </button>
                      );
                    })}
                  </div>
                ))}
                <button type="button" className="cp-model-manage" disabled={disabled || loading} onClick={() => onLoadModels ? onLoadModels(true) : window.dispatchEvent(new Event(MODEL_CONFIG_CHANGED))}>重新加载模型</button>
                {!showImageTab && onManage && <button type="button" className="cp-model-manage" disabled={disabled} onClick={onManage}>模型设置 ↗</button>}
              </>}
            </section>
            {showImageTab && (
              <footer className="cp-model-dual-footer">
                {onManage && <button type="button" className="cp-model-manage" disabled={disabled} onClick={onManage}>模型设置 ↗</button>}
                <button type="button" className="cp-model-dual-done" onClick={closeMenu}>完成</button>
              </footer>
            )}
          </div>
        </OverlayPortal>
      )}
    </div>
  );
}
