import type { ChapterSummary } from "./api";
import type { CastChapter } from "../components/CastPanel";

/** 目录以已保存索引为准，正文步骤补充运行状态；未写正文的目录同样可见。 */
export function catalogChapters(index: ReadonlyArray<ChapterSummary>, steps: ReadonlyArray<{ id: string; status: string }>, currentStepId?: string | null): ReadonlyArray<CastChapter> {
  const numbers = new Set(index.map(ch => ch.number));
  const written = new Map<number, { id: string; status: string }>();
  for (const step of steps) {
    const number = Number(step.id.match(/^chapter_write-(\d+)$/)?.[1]);
    if (number > 0) { numbers.add(number); written.set(number, step); }
  }
  const meta = new Map(index.map(ch => [ch.number, ch]));
  return [...numbers].sort((a, b) => a - b).map(number => {
    const step = written.get(number);
    const chapter = meta.get(number);
    return { number, stepId: step?.id ?? `chapter_write-${number}`, title: chapter?.title ?? "", wordCount: chapter?.wordCount ?? null,
      state: step?.status === "failed" ? "failed" : step?.status === "confirmed" ? "done"
        : step?.status === "awaiting_review" || step?.status === "completed" ? "review"
        : step && step.id === currentStepId && (step.status === "running" || step.status === "pending") ? "active"
        : chapter && chapter.status !== "planned" && (chapter.wordCount ?? 0) > 0 ? "done" : "waiting" };
  });
}

export interface CreationPreview { bookId?: string; projectId?: string; workflowId?: string; stepId?: string; requestId?: string; callId?: string; updatedAt?: number; revision?: number; stage: string; label?: string; text: string; structured?: boolean; awaitingText?: boolean; draft?: boolean }
export interface OutlinePreview { text: string; done: number; total: number; phase?: string; plannedVolumes?: number; totalVolumes?: number; charactersDone?: number; charactersTotal?: number; syncedCharacters?: number }
export function outlineProgressLabel(preview: OutlinePreview): string {
  if (preview.phase === "planning") return preview.totalVolumes ? `主线骨架已保存 · 卷规划已保存 ${preview.plannedVolumes ?? 0}/${preview.totalVolumes} 卷` : "正在逐卷规划骨架，已完成批次会保留";
  const saved = `已保存 ${preview.done}/${preview.total} 个总纲分块`;
  if (preview.phase === "characters") return `${saved} · 角色档案 ${preview.charactersDone ?? 0}/${preview.charactersTotal ?? 0}`;
  if (preview.phase === "syncing") return `${saved} · 档案同步 ${preview.syncedCharacters ?? preview.charactersDone ?? 0}/${preview.charactersTotal ?? 0}`;
  if (preview.phase === "ready") return `${saved} · 角色档案齐全，等待工作流提交`;
  return saved;
}
function sameScope(previous: CreationPreview, data: Partial<CreationPreview>) {
  return previous.bookId === data.bookId && previous.projectId === data.projectId && previous.workflowId === data.workflowId;
}
function stale(previous: CreationPreview | null, data: Partial<CreationPreview>): boolean {
  if (!previous || !sameScope(previous,data)) return false;
  if (previous.requestId === data.requestId && previous.stepId === data.stepId && previous.revision !== undefined && data.revision !== undefined) return data.revision <= previous.revision;
  return (data.updatedAt ?? Infinity) < (previous.updatedAt ?? 0);
}
type PreviewEvent = Partial<CreationPreview> & {phase?: string; textOffset?: number; reloadText?: boolean};

function deltaBase(previous: CreationPreview | null, data: PreviewEvent): string {
  return previous && !previous.awaitingText && sameScope(previous, data) && previous.stepId === data.stepId
    && previous.stage === data.stage && previous.requestId === data.requestId && previous.callId === data.callId ? previous.text : "";
}

export function needsCreationPreviewReload(previous: CreationPreview | null, data: PreviewEvent): boolean {
  if (stale(previous, data)) return false;
  return data.reloadText === true || (data.phase === "delta" && data.textOffset !== undefined && data.textOffset > deltaBase(previous, data).length);
}

// Older chapter-writing sessions tagged extracted novel prose as structured output.
function chapterProse<T extends PreviewEvent>(data: T): T {
  return data.bookId && data.stage === "chapter_write" && data.structured ? {...data, structured: false} : data;
}

export function restoreCreationPreview(previous: CreationPreview | null, incoming: CreationPreview | null): CreationPreview | null {
  if (incoming) incoming = chapterProse(incoming);
  // A freshly opened page may receive the empty retry-start before its retained
  // snapshot. Fill only that empty, identical revision; never overwrite new text.
  if (previous && incoming && sameScope(previous,incoming) && previous.stepId===incoming.stepId && previous.requestId===incoming.requestId
    && previous.revision===incoming.revision && previous.awaitingText && incoming.awaitingText && !previous.text && incoming.text) return incoming;
  if (!incoming || stale(previous, incoming)) return previous;
  if (previous && sameScope(previous,incoming) && previous.stepId === incoming.stepId && !incoming.text && previous.text) return previous;
  return incoming;
}
export function reduceCreationPreview(previous: CreationPreview | null, data: PreviewEvent, scope?: string | {projectId:string;workflowId:string}): CreationPreview | null {
  if (typeof scope === "string" ? data.bookId !== scope : scope && (data.projectId !== scope.projectId || data.workflowId !== scope.workflowId)) return previous;
  data = chapterProse(data);
  const stage = data.stage;
  if (!stage || stale(previous, data) || needsCreationPreviewReload(previous, data)) return previous;
  const sameStep = Boolean(previous && sameScope(previous,data) && previous.stepId === data.stepId);
  if (data.phase === 'start') return {...data,stage,text:sameStep ? previous?.text ?? '' : '',structured:sameStep && previous?.text ? previous.structured : data.structured,awaitingText:true};
  if (data.phase === 'complete') return {...data,stage,text:data.text || (sameStep ? previous?.text ?? '' : '')};
  if (data.phase !== 'delta' || !data.text) return previous;
  const same = sameStep && previous?.stage === stage && previous?.requestId === data.requestId && previous?.callId === data.callId;
  const base = deltaBase(previous, data);
  return {...(same ? previous : {}),...data,stage,awaitingText:false,structured:data.structured ?? (same && !previous?.awaitingText ? previous?.structured : false),text:base.slice(0, data.textOffset) + data.text};
}
/** Only public output string values; never parse or display model reasoning events. */
export function previewText(text: string, structured?: boolean, fields?: readonly string[]): string {
  if (!structured) return text.split('<AGENTS_JSON>')[0];
  if (fields) {
    const field = /"((?:\\.|[^"\\])*)"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/gs;
    return [...text.matchAll(field)].filter(match => fields.includes(match[1]!)).map(match => {
      try { return JSON.parse(`"${match[2]}"`) as string; }
      catch { return match[2]!.replace(/\\n/g,"\n").replace(/\\"/g,'"').replace(/\\\\/g,"\\"); }
    }).filter(Boolean).join("\n\n");
  }
  const values: string[]=[];
  const token=/"((?:\\.|[^"\\])*)("|$)/gs;
  for (const match of text.matchAll(token)) {
    const tail=text.slice(match.index!+match[0].length).trimStart();
    if (match[2] === '"' && tail.startsWith(':')) continue;
    const value=match[1].replace(/\\n/g,'\n').replace(/\\"/g,'"').replace(/\\\\/g,'\\');
    if (['create_book','qidian','tomato','feilu','other','zh','en','fast','simulate'].includes(value) || /^(?:B|C|S|CH)\d+$/i.test(value)) continue;
    if (value.length>1 && /[\p{L}]/u.test(value)) values.push(value);
  }
  return values.join('\n\n');
}
