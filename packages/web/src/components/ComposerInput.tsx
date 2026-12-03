import { useLayoutEffect, useRef, type ComponentProps, type ReactNode, type RefObject } from "react";
import { ArrowRight, Loader2, Paperclip, Send, Square } from "lucide-react";
import { ModelPicker } from "./ModelPicker";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton";

/** Business controllers retain drafts and request protocols; every chat uses these input controls. */
export function ComposerInput({ input, textareaRef, onSend, submitOn = "enter", busy, onAbort, sendDisabled,
  sendLabel, busyLabel, sendClassName = "", className, children, actions, toolbar, extraTools, files, model, onManageModels,
  presentation, homeToolStyle = "expanded", attachmentButton = true }: {
  input: ComponentProps<"textarea"> & { value: string };
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  onSend: () => void;
  submitOn?: "enter" | "mod-enter";
  busy?: boolean; onAbort?: () => void; sendDisabled: boolean;
  sendLabel?: string; busyLabel?: string; sendClassName?: string;
  className?: string; children?: ReactNode; actions?: ReactNode; toolbar?: ReactNode; extraTools?: ReactNode;
  files?: { onPick: (files: File[]) => void | Promise<void>; onOpen?: () => void;
    inputRef?: RefObject<HTMLInputElement | null>; accept?: string; uploading?: boolean };
  model?: ComponentProps<typeof ModelPicker> | string; onManageModels?: () => void;
  presentation?: "home"; homeToolStyle?: "compact" | "expanded";
  /** Keep the shared picker/drop/paste pathways while hiding the duplicate paperclip button. */
  attachmentButton?: boolean;
}) {
  const localTextarea = useRef<HTMLTextAreaElement>(null), localPicker = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const textarea = textareaRef ?? localTextarea, picker = files?.inputRef ?? localPicker;
  const disabled = input.disabled || input.readOnly;
  const expanded = presentation === "home" && homeToolStyle === "expanded";
  const resize = () => {
    const el = textarea.current;
    if (el) { el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight, 200) + "px"; }
  };
  useLayoutEffect(resize, [input.value]);
  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    window.addEventListener("resize", resize);
    const transition = (event: TransitionEvent) => { if (event.propertyName === "min-height") resize(); };
    el.addEventListener("transitionend", transition);
    return () => { window.removeEventListener("resize", resize); el.removeEventListener("transitionend", transition); };
  }, []);
  const send = () => { if (!busy && !sendDisabled) onSend(); };
  const openFiles = () => { files?.onOpen?.(); picker.current?.click(); };
  return <div className={`composer-input${className ? ` ${className}` : ""}`}
    onDragOver={event => { if (files && event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDrop={event => { if (files && event.dataTransfer.types.includes("Files")) { event.preventDefault(); if (!disabled) void files.onPick(Array.from(event.dataTransfer.files)); } }}>
    {children}
    <textarea {...input} ref={textarea} rows={input.rows ?? 1} className="cp-input"
      onFocus={event => { resize(); input.onFocus?.(event); }} onBlur={event => { resize(); input.onBlur?.(event); }}
      onCompositionStart={event => { composing.current = true; input.onCompositionStart?.(event); }}
      onCompositionEnd={event => { composing.current = false; input.onCompositionEnd?.(event); }}
      onPaste={event => {
        input.onPaste?.(event);
        if (!event.defaultPrevented && files && !disabled && event.clipboardData.files.length) {
          event.preventDefault(); void files.onPick(Array.from(event.clipboardData.files));
        }
      }}
      onKeyDown={event => {
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
        input.onKeyDown?.(event);
        if (event.defaultPrevented || event.key !== "Enter") return;
        const mod = event.metaKey || event.ctrlKey;
        if (submitOn === "mod-enter" ? mod : !event.shiftKey && !mod) { event.preventDefault(); send(); }
      }} />
    <div className="cp-foot">
      {(actions || files || toolbar || extraTools) && <div className="cp-actions">
        {actions}
        {files && attachmentButton && (expanded ? <Button variant="ghost" className="cp-add" disabled={disabled || files.uploading}
          title="添加文件或图片" aria-label="添加附件" onClick={openFiles}><Paperclip size={18} strokeWidth={1.5} />附件</Button>
          : <IconButton size="sm" variant="ghost" className="cp-add" disabled={disabled || files.uploading}
            title="添加文件或图片" aria-label="添加附件" onClick={openFiles}><Paperclip size={19} /></IconButton>)}
        {extraTools}
        {toolbar}
      </div>}
      <span className="cp-gap" />
      {typeof model === "object" ? <ModelPicker {...model} disabled={disabled || model.disabled} />
        : model ? <span className="cp-model is-static" title={model}>{model}</span>
        : onManageModels ? <button className="cp-model is-link" onClick={onManageModels}>配置模型 →</button> : null}
      {busy ? <button type="button" className={`cp-send is-stop ${sendClassName}`} onClick={onAbort} disabled={!onAbort}
        title={onAbort ? "停止生成" : "正在处理"} aria-label={onAbort ? "停止生成" : "正在处理"}>{onAbort ? <Square size={14} /> : <Loader2 size={14} className="cp-spin" />}{busyLabel}</button>
        : <>
          {onAbort && <button type="button" className={`cp-send is-stop ${sendClassName}`} onClick={onAbort}
            title="停止生成" aria-label="停止生成"><Square size={14} /></button>}
          <button type="button" className={`cp-send${sendLabel ? " has-label" : ""} ${sendClassName}`}
            onClick={send} disabled={sendDisabled} title={sendLabel ?? "发送"}>
            {sendLabel && <span>{sendLabel}</span>}
            {expanded ? <ArrowRight size={18} /> : (presentation !== "home" || !sendLabel) && <Send size={15} />}
          </button>
        </>}
    </div>
    {files && <input ref={picker} type="file" multiple hidden accept={files.accept}
      onChange={async event => { const el = event.currentTarget; try { await files.onPick(Array.from(el.files ?? [])); } finally { el.value = ""; } }} />}
  </div>;
}
