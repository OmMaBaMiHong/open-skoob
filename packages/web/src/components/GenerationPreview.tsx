import { previewText,type CreationPreview } from "../lib/creation-preview";

/** The public-output preview for guided novel stages. */
export function GenerationPreview({preview,label,fields,empty="正在准备本阶段产出…"}: {
  preview:CreationPreview;label?:string;fields?:readonly string[];empty?:string;
}) {
  return <section className="so-block" data-generation-preview>
    <header className="so-block-head">{preview.awaitingText && preview.text ? "新一轮正在准备，先保留已有内容" : label || preview.label || "正在生成内容"}{preview.draft && preview.text && " · 已保存草稿，步骤尚未完成"}</header>
    <div className="so-block-body" aria-live="off">{previewText(preview.text,preview.structured,fields) || empty}</div>
  </section>;
}
