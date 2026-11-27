import type { ReactNode } from "react";
import { Button } from "./ui/Button";
import type { GeneralQuestionAction } from "../lib/general-agent-contracts";
import "../styles/creation-intent.css";

export function CreationIntentCard({ type, status = "待确认", children, actions }: {
  type: string; status?: string; children: ReactNode; actions?: ReactNode;
}) {
  return <section className="creation-intent" aria-label={`${type}创作意图卡`}>
    <header><h2>创作意图卡</h2><span>{type} · {status}</span></header>
    <div className="creation-intent-body">{children}</div>
    {actions && <footer>{actions}</footer>}
  </section>;
}

export function CreationQuestionCard({ action, onConfirm, onModify, disabled, confirmDisabled, note, status }: {
  action: GeneralQuestionAction; onConfirm?: () => void; onModify?: () => void;
  disabled?: boolean; confirmDisabled?: boolean; note?: string; status?: string;
}) {
  const intent = action.intent;
  const novel = action.kind === "novel_creation" ? action.intent : null;
  const short = action.kind === "short_creation" ? action.intent : null;
  return <CreationIntentCard type={novel ? "长篇小说" : "短篇小说"} status={status} actions={onConfirm && <>
    <Button disabled={disabled} onClick={onModify}>继续修改</Button>
    <Button variant="primary" disabled={disabled || confirmDisabled} onClick={onConfirm}>确认并开始创作</Button>
  </>}>
    <dl>
      {novel && <><dt>作品名称</dt><dd>{novel.title}</dd></>}
      <dt>创作方向</dt><dd>{novel ? novel.genre : short!.direction}</dd>
      {novel && <><dt>创作要求</dt><dd>{novel.instruction}</dd><dt>来源</dt><dd>{novel.templateIds.length ? `已选择 ${novel.templateIds.length} 项来源或模板；沿用原绑定` : "原创"}</dd></>}
      <dt>篇幅</dt><dd>{novel ? `${novel.targetChapters} 章 · 每章约 ${novel.chapterWordCount} 字` : `${short!.chapters} 章 · 每章约 ${short!.charsPerChapter} ${short!.language === "en" ? "词" : "字"}`}</dd>
      <dt>创作方式</dt><dd>{novel ? `${novel.creationMode === "conversation" ? "对话模式" : "引导模式"} · ${novel.strategy === "simulate" ? "附世界推演" : "快速创作"}` : `一次成篇${short!.simulate ? " · 附世界推演" : ""}${short!.cover ? " · 尝试生成封面" : ""}`}</dd>
      <dt>模型</dt><dd>{intent.model.model}</dd>
    </dl>
    {note && <p className="creation-intent-note">{note}</p>}
  </CreationIntentCard>;
}
