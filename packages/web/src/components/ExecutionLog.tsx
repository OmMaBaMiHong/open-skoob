/**
 * 统一执行日志条 —— 写书/拆书/仿真共用。
 *
 * 收起时只占两行：最新一行高亮 + 呼吸点，上一行淡显；点开看全流
 * （终端脚本流观感，自动滚底）。思考行点「思考 · N 秒」展开推理原文。
 * 行全部来自真实事件（见 lib/execution-log.ts），没有事件就不渲染，
 * 不编固定文案。
 */
import { useEffect, useRef, useState } from "react";
import { executionLogSummary, type ExecutionLogLine, type ExecutionLogLines } from "../lib/execution-log";
import { ChevronRight, Ellipsis, Dot, Settings, Sparkles, Zap, type LucideIcon } from "lucide-react";
import "./execution-log.css";

const KIND_GLYPH: Record<ExecutionLogLine["kind"], LucideIcon> = { activity: ChevronRight, tool: Settings, llm: Zap, log: Dot, thinking: Sparkles };

function LogRow({ line, current, expandedText, onToggleText }: {
  line: ExecutionLogLine;
  current: boolean;
  expandedText: boolean;
  onToggleText: () => void;
}) {
  const tone = line.level === "error" || line.level === "warn" ? ` is-${line.level}` : line.kind === "thinking" ? " is-think" : "";
  const Glyph = line.kind === "thinking" && line.thinkSeconds === undefined ? Ellipsis : KIND_GLYPH[line.kind];
  const label = line.kind === "thinking" && line.thinkSeconds === undefined ? "思考中" : line.label;
  return <p className={`xl-row is-current-${current}${tone}`} >
    <span className="xl-time" aria-hidden="true">{new Date(line.at).toLocaleTimeString("zh-Hans-CN", { hour12: false })}</span>
    <span className="xl-glyph" aria-hidden="true">{current ? <span className="xl-dot" /> : <Glyph size="1em" />}</span>
    <span className="xl-body">
      <span className={line.kind === "thinking" && line.thinkSeconds !== undefined ? "xl-think-toggle" : undefined}
        onClick={line.kind === "thinking" && line.thinkSeconds !== undefined ? onToggleText : undefined}
        role={line.kind === "thinking" && line.thinkSeconds !== undefined ? "button" : undefined}>
        {label}{line.kind === "thinking" && line.thinkSeconds !== undefined ? (expandedText ? " ▴" : " ▾") : ""}
      </span>
      {line.detail && <span className="xl-detail">{line.detail}</span>}
      {line.kind === "thinking" && expandedText && line.text && <span className="xl-think-text">{line.text}</span>}
    </span>
  </p>;
}

export function ExecutionLog({ lines, running = false, placeholder, defaultOpen = false, className = "" }: {
  readonly lines: ExecutionLogLines;
  readonly running?: boolean;
  /** 还没有任何日志时的占位（页面自身的栏目标题等真实信息，不是编的状态）。 */
  readonly placeholder?: string;
  readonly defaultOpen?: boolean;
  readonly className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [thinkOpen, setThinkOpen] = useState<ReadonlySet<string>>(new Set());
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const box = boxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [open, lines]);
  if (!lines.length && !placeholder) return null;
  const summary = executionLogSummary(lines);
  const toggleThink = (id: string) => setThinkOpen(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const visible = open ? lines : lines.slice(-2);
  return <section className={`xl-log${running ? " is-running" : ""}${open ? " is-open" : ""} ${className}`} aria-label="执行日志" role="log">
    <button type="button" className="xl-head" onClick={() => setOpen(value => !value)} aria-expanded={open}>
      <span className="xl-state"><span className="xl-state-dot" aria-hidden="true" />{running ? "执行流" : "执行记录"}</span>
      <span className="xl-summary" role="status">{lines.length ? summary || " " : placeholder}</span>
      <span className="xl-chev" aria-hidden="true">{open ? "▴" : "▾"}</span>
    </button>
    {(open || visible.length > 0) && <div className="xl-list" ref={boxRef}>
      {visible.map((line, index) => <LogRow key={line.id} line={line} current={index === visible.length - 1}
        expandedText={thinkOpen.has(line.id)} onToggleText={() => toggleThink(line.id)} />)}
    </div>}
  </section>;
}
