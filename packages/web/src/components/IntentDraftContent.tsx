import { useEffect, useState, type ReactNode } from "react";
import { AlertCircle, Loader2, Sparkles } from "lucide-react";
import { Link } from "react-router-dom";
import { previewText } from "../lib/creation-preview";
import type { AgentProgress } from "../lib/agent-progress";
import type { IntentOption } from "../lib/intent-options";
import { AgentActivity } from "./AgentActivity";
import { AgentMarkdown } from "./agent/AgentMarkdown";
import { Button } from "./ui/Button";
import { ThinkingOutput } from "./ThinkingOutput";

export type DraftPhase = "idle" | "clarifying" | "drafting" | "ready" | "creating" | "error";

/** The conversation produces the proposal; this stage presents its current state and choices. */
export function IntentDraftContent({ phase, text = "", thinking, structuredPreview = false, author = "规划师", progress,
  options = [], optionsLabel = "选择一个，继续完善方案", onChooseOption, error, supplemental, children, modeLabel,
  idleHint = "在六师随行中输入题材、主角或一句灵感，规划师会和你一起整理意图卡。",
}: {
  phase: DraftPhase; text?: string; thinking?: string; structuredPreview?: boolean; author?: string; progress?: AgentProgress;
  options?: ReadonlyArray<IntentOption>; optionsLabel?: string; onChooseOption?: (option: IntentOption) => void;
  error?: string | null; supplemental?: ReactNode; children?: ReactNode; modeLabel?: string; idleHint?: string;
}) {
  const [selectedOption, setSelectedOption] = useState(0);
  useEffect(() => setSelectedOption(0), [options]);
  const choices = options.length > 0 && onChooseOption ? <div className="idraft-delegate">
    <span className="idraft-mode-label">{optionsLabel}</span>
    <div className="idraft-mode-actions">{options.map((option, index) => <Button key={`${index}-${option.label}`}
      className="idraft-mode-option" variant={selectedOption === index ? "primary" : "secondary"}
      aria-pressed={selectedOption === index} disabled={phase === "drafting"}
      onClick={() => { setSelectedOption(index); onChooseOption(option); }}>{option.label}</Button>)}</div>
    <p role="status">{phase === "error" ? "点击选项重试，或在右侧补充你的想法。"
      : "点击即可按此选项继续，也可以在右侧自由回答；意图卡生成后仍由你确认。"}</p>
  </div> : null;
  if (phase === "clarifying" || phase === "idle" && text) return <div className="idraft-question">
    <section className="so-block"><header className="so-block-head"><Sparkles size={16} /> {author}</header><AgentMarkdown text={text} /></section>
    {supplemental}{choices}
  </div>;
  if (phase === "idle") return <div className="idraft-wait"><Sparkles size={22} /><div className="idraft-wait-t">先聊聊你想写的故事</div><div className="idraft-wait-s">{idleHint}</div></div>;
  if (phase === "drafting") {
    const preview = previewText(text, structuredPreview);
    return <div className="idraft-question">{preview ? <section className="so-block">
      <header className="so-block-head"><Loader2 size={16} className="spin" /> {author} · {modeLabel ? `正在生成${modeLabel}方案` : "正在处理你的请求"}</header>
      {progress && <AgentActivity progress={progress} busy />}<div className="so-block-body">{preview}</div>
    </section> : thinking ? <><ThinkingOutput text={thinking} />{progress && <AgentActivity progress={progress} busy />}</> : <div className="idraft-wait"><Loader2 size={22} className="spin" />
      <div className="idraft-wait-t">{modeLabel ? `${author}正在构思${modeLabel}方案` : "正在处理你的请求"}</div>
      <div className="idraft-wait-s">{author}正在读取你的要求与参考资料…</div>
      {progress && <AgentActivity progress={progress} busy />}
    </div>}{supplemental}{choices}</div>;
  }
  if (phase === "error" && !children) return <div className="idraft-question"><div className="idraft-err">
    <AlertCircle size={18} /><div><div className="idraft-err-t">本次请求未完成</div><div className="idraft-err-m">{error}</div>
      {text && <div className="so-block-body">{previewText(text, structuredPreview)}</div>}
      <Link to="/create" className="idraft-err-back">← 回去换个方向</Link>
    </div></div>{supplemental}{choices}</div>;
  return children ?? null;
}
