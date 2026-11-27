import { chapterSkillReference, parseChapterSkillReference } from "../../../engine-contracts/src/chapter-skill-reference";
import type { SkillInfo } from "./api";
import { useEffect, useState } from "react";
import { fetchJson } from "./api";

export type PromptBusiness = "writing" | "deconstruction" | "style";
export interface PromptTemplate {
  id: string; business: PromptBusiness; step: string; name: string; description: string;
  tags: string[]; enabled: boolean; isDefault: boolean;
}
export interface PromptLibrary {
  templates: PromptTemplate[];
  steps: Record<PromptBusiness, Record<string, string>>;
}
export type PromptRef = { kind: "prompt-template" | "prompt-template-once"; id: string };
export interface PromptSelection {
  ref: PromptRef; label: string; business?: PromptBusiness; step?: string;
}
export const PROMPT_SCOPE_LABEL = "当前作品（普通聊天仅本次）";
export const PROMPT_BUSINESS_LABELS: Record<PromptBusiness, string> = { writing: "创作", deconstruction: "拆书", style: "写作风格" };
export const EMPTY_PROMPT_LIBRARY: PromptLibrary = { templates: [], steps: { writing: {}, deconstruction: {}, style: { style: "写作风格" } } };

export const isPromptRef = (ref: { kind: string; id: string }): ref is PromptRef =>
  ref.kind === "prompt-template" || ref.kind === "prompt-template-once";
export const promptScopeLabel = (ref: PromptRef) => ref.kind === "prompt-template-once" ? "仅本次使用" : PROMPT_SCOPE_LABEL;
export const fetchPromptLibrary = (signal?: AbortSignal) => fetchJson<PromptLibrary>("/prompt-library", { signal });

/** Refresh on opening; the server owns availability and the private prompt text. */
/**
 * 模板/风格目录：永久缓存（/prompt-library 在 api-cache 白名单，global 键）。
 * 打开分区时缓存命中同步回放（毫秒），后台由缓存层静默刷新；无缓存时静默拉取，
 * 界面不显示转圈（老板 1005 定案：模板目录这类全局数据读起来必须是 KV 毫秒级）。
 */
export function usePromptLibrary(open: boolean) {
  const [library, setLibrary] = useState(EMPTY_PROMPT_LIBRARY);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setLoading(true); setError(null);
    void fetchPromptLibrary().then(result => {
      setLibrary(result); setLoading(false);
    }).catch(cause => {
      setLibrary(EMPTY_PROMPT_LIBRARY);
      setError(cause instanceof Error ? cause.message : "模板目录读取失败");
      setLoading(false);
    });
  }, [open]);
  return { library, loading, error };
}

export function searchPromptTemplates(library: PromptLibrary, kind: "template" | "style", query: string, business?: Exclude<PromptBusiness,"style">) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return library.templates.filter(template => template.enabled && (kind === "style" ? template.business === "style" : business ? template.business === business : template.business !== "style"))
    .filter(template => {
      const text = [template.name, template.description, template.id, ...template.tags, template.step,
        library.steps[template.business]?.[template.step], PROMPT_BUSINESS_LABELS[template.business]].join(" ").toLowerCase();
      return words.every(word => text.includes(word));
    });
}

export function promptSelection(template: PromptTemplate, once: boolean): PromptSelection {
  return { ref: { kind: once ? "prompt-template-once" : "prompt-template", id: template.id },
    label: promptDisplayLabel(template), business: template.business, step: template.step };
}

export function chapterSkillTemplate(skill: SkillInfo): PromptTemplate | null {
  if (!skill.assetId || !skill.version) return null;
  return { id: chapterSkillReference(skill.assetId, skill.version), name: skill.name,
    business: "writing", step: "chapter_write",
    description: [skill.whenToUse || skill.description, `固定版本 v${skill.version}`].filter(Boolean).join(" · "),
    tags: [], enabled: true, isDefault: false };
}

export function promptDisplayLabel(template: Pick<PromptTemplate,"business"|"step"|"name">): string {
  return template.business === "style" ? `表达风格：${template.name}` : template.business === "writing" && template.step === "chapter_write"
    ? `正文写法：${template.name}` : template.name;
}

export function describePrompt(ref: PromptRef, library: PromptLibrary): PromptSelection {
  const template = library.templates.find(item => item.id === ref.id);
  return template ? { ...promptSelection(template, ref.kind === "prompt-template-once"), ref } : parseChapterSkillReference(ref.id) ? { ref, label: "正文写法：所选 Skill", business:"writing", step:"chapter_write" } : { ref, label: ref.id };
}

export function samePromptSlot(a: Pick<PromptSelection, "business" | "step">, b: Pick<PromptSelection, "business" | "step">) {
  return !!a.business && a.business === b.business && (a.business === "style" || (!!a.step && a.step === b.step));
}

/** Explicit choices replace either scope of a slot, while preserving other capabilities. */
export function selectPrompt(previous: readonly PromptSelection[], next: PromptSelection, library: PromptLibrary): PromptSelection[] {
  return [...previous.filter(item => item.ref.id !== next.ref.id && !samePromptSlot(
    item.business ? item : describePrompt(item.ref, library), next)), next];
}

export function mergePromptRefs<T extends { kind: string; id: string }>(existing: readonly T[], selected: readonly PromptSelection[], library: PromptLibrary): Array<T | PromptRef> {
  return [...existing.filter(ref => !isPromptRef(ref) || !selected.some(item => item.ref.id === ref.id || samePromptSlot(describePrompt(ref, library), item))),
    ...selected.map(item => ({ kind: item.ref.kind, id: item.ref.id }))];
}

export function findSlashTrigger(text: string, caret: number) {
  const match = /(?:^|\n)\/([^\s/]*)$/.exec(text.slice(0, caret));
  return match ? { start: caret - match[1]!.length - 1, query: match[1]! } : null;
}

export type ComposerPromptCommand = { name: string; description: string; example: string };

export function composerCommandDraft(text: string, command: ComposerPromptCommand,
  commands: readonly ComposerPromptCommand[], options: { token?: { start: number; end: number }; detail?: string } = {}) {
  const { token, detail } = options;
  const prefix = `/${command.name} `;
  if (token && (token.start > 0 || token.end < text.length)) {
    const caret = token.start + prefix.length;
    return { text: text.slice(0, token.start) + prefix + text.slice(token.end), start: caret, end: caret };
  }
  const leading = /^\/([^\s/]+)(?: |$)/u.exec(text);
  const previous = leading && commands.find(item => item.name === leading[1]);
  const body = token ? "" : previous && leading ? text.slice(leading[0].length) : text;
  const existing = body.trim() && body !== previous?.example ? body : "";
  const request = detail && existing !== detail && !existing.endsWith(`\n\n${detail}`) ? detail : "";
  const suggested = !existing && !request;
  const next = prefix + (suggested ? command.example : [existing, request].filter(Boolean).join("\n\n"));
  return { text: next, start: suggested ? prefix.length : next.length, end: next.length };
}
