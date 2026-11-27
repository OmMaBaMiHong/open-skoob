import { useEffect } from "react";
import { Link } from "react-router-dom";
import { BookOpen, ChevronDown, Clapperboard, Code2, Image, MessagesSquare, PenLine, ScrollText } from "lucide-react";
import { SegmentThumb } from "./ui/SegmentThumb";
import { useDragToScroll } from "./useDragToScroll";

export type CreationForm = "general" | "guide" | "short" | "decon" | "theater" | "film";
const FORMS = [
  { key: "general", label: "通用模式", icon: Code2 },
  { key: "guide", label: "长篇小说", icon: PenLine },
  { key: "short", label: "短篇小说", icon: ScrollText },
  { key: "decon", label: "拆书入库", icon: BookOpen },
  { key: "theater", label: "剧场演绎", icon: MessagesSquare },
  { key: "film", label: "互动影游", icon: Clapperboard },
] as const;

/**
 * 输入台功能轨道：模式在原地切换，独立工具使用链接，新增入口沿轨道延伸。
 *
 * 滑动交互（2026-10-09 老板定案，撤掉两侧箭头按钮）：触控板双指横滑走原生
 * overflow-x 滚动；鼠标按住拖动由 useDragToScroll 补齐。拖过阈值后吞掉落点的
 * click，避免拖完松手误触发芯片。
 */
export function CreateFeatureRail({ selected, onChange, disabled, presentation = "rail", showCover = true }: {
  selected: CreationForm;
  onChange: (form: CreationForm) => void;
  disabled?: boolean;
  presentation?: "rail" | "select";
  showCover?: boolean;
}) {
  const track = useDragToScroll<HTMLDivElement>(disabled);
  useEffect(() => {
    track.ref.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected, track.ref]);
  if (presentation === "select") {
    const SelectedIcon = FORMS.find(form => form.key === selected)!.icon;
    return <label className="create-mode-picker">
      <SelectedIcon size={17} aria-hidden="true" />
      <select aria-label="创作方式" value={selected} disabled={disabled}
        onChange={event => onChange(event.target.value as CreationForm)}>
        {FORMS.map(form => <option key={form.key} value={form.key}>{form.label}</option>)}
      </select><ChevronDown size={14} aria-hidden="true" />
    </label>;
  }
  return <nav className="cw-rail" aria-label="创作功能">
    <div className={`cw-track${track.dragging ? " is-dragging" : ""}`} ref={track.ref} {...track.handlers}>
      <div className="cw-forms" role="tablist" aria-label="工作形式">
        <SegmentThumb watch={selected} />
        {FORMS.map(({ key, label, icon: Icon }, index) => <button key={key} type="button" role="tab"
          className={`cw-chip${selected === key ? " is-on" : ""}`} disabled={disabled}
          aria-selected={selected === key} tabIndex={selected === key ? 0 : -1}
          onClick={() => onChange(key)} onKeyDown={event => {
            const next = event.key === "ArrowRight" ? (index + 1) % FORMS.length
              : event.key === "ArrowLeft" ? (index + FORMS.length - 1) % FORMS.length
              : event.key === "Home" ? 0 : event.key === "End" ? FORMS.length - 1 : -1;
            if (next < 0) return;
            event.preventDefault(); onChange(FORMS[next]!.key);
            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
          }}><Icon size={16} aria-hidden="true" />{label}</button>)}
      </div>
      {showCover && <Link className="cw-chip cw-tool" to="/covers"><Image size={16} aria-hidden="true" />天工封面</Link>}
    </div>
  </nav>;
}
