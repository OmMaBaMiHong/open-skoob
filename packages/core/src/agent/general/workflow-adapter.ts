import { isStandardChapterHeading } from "../../utils/chapter-recognizer.js";
import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { z } from "zod";
import { ingestTianwangSource, type TianwangSourceWriter } from "../../tianwang/source-library/ingest.js";
import { ResourceRefSchema, SourceSpanSchema, type ResourceRef, type SourceSpan } from "./contracts.js";

export const DeconstructInputSchema = z.object({
  source: z.union([ResourceRefSchema, z.object({ kind: z.literal("source"), id: z.string().min(1), revision: z.number().int().positive() }).strict()]),
  scope: z.union([z.object({ kind: z.literal("full") }).strict(), z.object({ kind: z.literal("chapters"), chapterIds: z.array(z.string().min(1)).min(1).max(2000) }).strict()]),
  focus: z.string().max(4000).optional(),
  title: z.string().optional(),
  author: z.string().optional(),
  newAttempt: z.boolean().optional(),
}).strict();
export type DeconstructInput = z.infer<typeof DeconstructInputSchema>;
export interface GeneralSourceDocument {
  ref: DeconstructInput["source"];
  filename: string;
  originalBytes: Uint8Array;
  encoding?: string;
  sections: { chapterId: string; title: string; text: string; spans: SourceSpan[] }[];
}
export interface DeconstructionTaskRef {
  externalId: string; sourceId: string; title: string; chapterCount: number;
  status: "running" | "succeeded" | "failed" | "paused";
}
export interface GeneralDeconstructionPorts {
  /** Resolve by owner + stable ID + revision. Never search for a title first. */
  loadSource: (source: DeconstructInput["source"], options?: { newAttempt?: boolean }) => Promise<GeneralSourceDocument>;
  findExistingSource?: (source: DeconstructInput["source"], originalSha256: string, analysis?: {
    scope: DeconstructInput["scope"]; focus?: string; chapterNumbers?: number[];
  }) => Promise<string | undefined>;
  findPublicTemplates?: (originalSha256: string) => Promise<Array<{ slug: string; title: string; revision: string; href: string }>>;
  readLifecycle?: (sourceId: string) => Promise<{ deletedAt: string | null; purgeState: "deleting" | "done" | null } | null>;
  withIngestionLock?: <T>(sourceId: string, ingest: () => Promise<T>) => Promise<T>;
  withRequestLock?: <T>(key: string, execute: () => Promise<T>) => Promise<T>;
  writer: (sourceId: string) => TianwangSourceWriter;
  existing: (sourceId: string) => Promise<DeconstructionTaskRef | null>;
  resume?: (input: { sourceId: string; chapterNumbers?: number[] }) => Promise<void | boolean>;
  recordExternal: (task: { externalId: string; sourceId: string; trace: DeconstructionTrace; operation?: "resume" }) => Promise<void>;
  start: (input: { workflowId: string; sourceId: string; license: "owned" | "licensed" | "public-domain"; version: string;
    newAttempt?: boolean;
    chapterNumbers?: number[]; genres: string[]; stages: ("worldview" | "outline" | "character" | "chapter_plan" | "chapter_write")[] }) => Promise<{ title: string; chapterCount: number }>;
}
export interface DeconstructionTrace {
  source: DeconstructInput["source"]; originalSha256: string; scope: DeconstructInput["scope"];
  chapterMap: { number: number; chapterId: string; title: string; originalSpans: SourceSpan[] }[];
  focus?: string;
}
function digest(value: string | Uint8Array) { return createHash("sha256").update(value).digest("hex"); }

/** Adapts stable conversation resources to the existing source ingestion and deconstruction runtime. */
export async function runGeneralDeconstruction(context: { ownerId: string; sessionId: string; runId: string; stepKey: string; signal?: AbortSignal },
  value: unknown, ports: GeneralDeconstructionPorts) {
  const input = DeconstructInputSchema.parse(value);
  context.signal?.throwIfAborted();
  const document = input.newAttempt ? await ports.loadSource(input.source, { newAttempt: true }) : await ports.loadSource(input.source);
  if (document.ref.kind !== input.source.kind || document.ref.id !== input.source.id || document.ref.revision !== input.source.revision) throw new Error("Source resolver returned a different resource revision");
  // 文档分段还包括前言、卷名和 Markdown 标题，它们不是独立小说章节。
  const stripMarkdown = (title: string) => title.replace(/^\s*#{1,6}\s+/u, "");
  const markdown = document.sections.filter(section => stripMarkdown(section.title) !== section.title && isStandardChapterHeading(stripMarkdown(section.title), false));
  const plain = document.sections.filter(section => isStandardChapterHeading(section.title, false));
  // Follow the dominant heading format; incidental embedded titles remain cited prose.
  const chapterHeading = (title: string) => markdown.length > plain.length
    ? stripMarkdown(title) !== title && isStandardChapterHeading(stripMarkdown(title), false)
    : isStandardChapterHeading(title, false);
  const hasChapters = document.sections.some(section => chapterHeading(section.title));
  const chapters: GeneralSourceDocument["sections"] = [];
  const aliases = new Map<string, string>();
  let preface = "";
  for (const section of document.sections) {
    if (!hasChapters || chapterHeading(section.title)) chapters.push({ ...section, spans: [...section.spans] });
    else if (chapters.length) {
      const previous = chapters[chapters.length - 1]!;
      previous.text += section.text; previous.spans.push(...section.spans);
    } else { preface += section.text; continue; }
    aliases.set(section.chapterId, chapters[chapters.length - 1]!.chapterId);
  }
  const requested = input.scope.kind === "chapters" ? new Set(input.scope.chapterIds.map(id => aliases.get(id) ?? id)) : null;
  const selected = chapters.filter(section => !requested || requested.has(section.chapterId));
  if (!selected.length || (requested && [...requested].some(id => !selected.some(section => section.chapterId === id)))) throw new Error("Requested chapter does not exist in this resource revision");
  const scope: DeconstructInput["scope"] = requested ? { kind: "chapters", chapterIds: selected.map(section => section.chapterId) } : { kind: "full" };
  const chapterNumbers = requested ? chapters.flatMap((chapter, index) => requested.has(chapter.chapterId) ? [index + 1] : []) : undefined;
  const originalSha256 = digest(document.originalBytes);
  const requestKey = digest(JSON.stringify({ ownerId: context.ownerId, originalSha256,
    ...(input.newAttempt ? { runId: context.runId, stepKey: context.stepKey } : {}) }));
  const dispatch = async () => {
    const attemptId = `general-${digest(JSON.stringify({ ownerId: context.ownerId, source: input.source, runId: context.runId, stepKey: context.stepKey })).slice(0, 40)}`;
    const knownSource = input.newAttempt ? undefined : await ports.findExistingSource?.(input.source, originalSha256, {
      scope, focus: input.focus, chapterNumbers,
    });
    let sourceId = input.newAttempt ? attemptId : knownSource ?? (input.source.kind === "source" ? input.source.id : `general-${requestKey.slice(0, 40)}`);
    const lifecycle = await ports.readLifecycle?.(sourceId);
    if (lifecycle?.purgeState) {
      sourceId = attemptId;
      const attempt = await ports.readLifecycle?.(sourceId);
      if (attempt?.purgeState) throw new Error("本次拆书任务已永久删除，请发送新消息新建任务。");
      if (attempt?.deletedAt) throw new Error("本次拆书任务已删除，请先在已删除列表恢复，或发送新消息新建任务。");
    } else if (lifecycle?.deletedAt) {
      throw new Error("该拆书记录已删除，请先在已删除列表恢复，或上传新文件新建任务。");
    }
    const externalId = `general-deconstruct-${digest(`${context.runId}:${context.stepKey}`).slice(0, 40)}`;
    const title = input.title?.trim() || basename(document.filename, extname(document.filename)).trim().slice(0, 120) || "上传小说";
    const trace: DeconstructionTrace = { source: input.source, originalSha256, scope,
      chapterMap: chapters.map((section, index) => ({ number: index + 1, chapterId: section.chapterId, title: section.title,
        originalSpans: section.spans.map(span => SourceSpanSchema.parse(span)) })), ...(input.focus ? { focus: input.focus } : {}) };
    const existing = await ports.existing(sourceId);
    if (existing) {
      if (ports.resume && (existing.status === "paused" || existing.status === "failed")) {
        await ports.recordExternal({ externalId, sourceId, trace, operation: "resume" });
        const resumed = await ports.resume({ sourceId, ...(chapterNumbers ? { chapterNumbers } : {}) });
        if (resumed === false) throw new Error("上一轮拆书尚未退出，请稍后继续");
        return { ...existing, externalId, status: "running" as const, trace, reused: true };
      }
      await ports.recordExternal({ externalId: existing.externalId, sourceId, trace });
      return { ...existing, trace, reused: true };
    }
    if (!input.newAttempt) {
      const templates = await ports.findPublicTemplates?.(trace.originalSha256).catch(() => []);
      if (templates?.length) return {
        status: "template_available" as const, templates, trace,
        summary: "同一原文件版本已有公开完整拆书，请先到天王模板查看。若仍需独立拆解，请明确选择新建任务。",
      };
    }
    // Publish the stable external identity before ingestion/dispatch so recovery can query it.
    await ports.recordExternal({ externalId, sourceId, trace });
    const writer = ports.writer(sourceId);
    // The source runtime requires consecutive chapter headings. Re-number only this
    // analysis copy, retain the immutable original and an explicit chapter/span map.
    const canonical = preface + chapters.map((section, index) => {
      let text = section.text;
      const firstLineEnd = text.indexOf("\n");
      if (firstLineEnd >= 0 && text.slice(0, firstLineEnd).trim() === section.title.trim()) text = text.slice(firstLineEnd + 1);
      // Quote chapter-looking lines inside a section so prose quotations cannot
      // create accidental source boundaries in the legacy chapter splitter.
      text = text.replace(/^(\s*(?:第[〇零一二三四五六七八九十百千万两\d]+[章集卷部篇]|Chapter\s+\d+).*)$/gimu, "> $1");
      const heading = stripMarkdown(section.title).replace(/[\r\n]/g, " ").replace(/^\s*(?:第[〇零一二三四五六七八九十百千万两\d]+[章回卷节]|Chapter\s+\d+)\s*/iu, "").trim() || "正文";
      return `第${index + 1}章 ${heading}\n${text}\n`;
    }).join("\n");
    class IngestionFailure extends Error {
      constructor(readonly code: string, readonly operation: string, cause: unknown) {
        const failure = cause as { name?: string; code?: string; $metadata?: { httpStatusCode?: number; requestId?: string } };
        // Expose actual error codes and request IDs without leaking SDK endpoint/credential text.
        super([failure?.name ?? code, failure?.code, failure?.$metadata?.httpStatusCode && `HTTP ${failure.$metadata.httpStatusCode}`,
          failure?.$metadata?.requestId && `requestId=${failure.$metadata.requestId}`].filter(Boolean).join("；"), { cause });
      }
    }
    const write = async (operation: string, action: () => Promise<unknown>) => {
      context.signal?.throwIfAborted();
      try { await action(); }
      catch (error) {
        context.signal?.throwIfAborted();
        const name = error instanceof Error ? error.name : "";
        // Lease/cancellation errors belong to the host, not the storage failure path.
        if (name === "GeneralAgentError" || (error && typeof error === "object" && "code" in error &&
          ["LEASE_LOST", "RUN_CANCELLED", "RUN_STATE_CONFLICT"].includes(String(error.code)))) throw error;
        const code = ["XMinioInvalidObjectName", "AccessDenied", "NoSuchBucket", "RequestTimeout", "ServiceUnavailable"].includes(name) ? name : "SOURCE_STORAGE_FAILED";
        throw new IngestionFailure(code, operation, error);
      }
    };
    const ingest = async () => {
      const ingested = await ingestTianwangSource({ sourceId, title, author: input.author?.trim() || "上传材料作者", originalPath: "analysis.txt",
        readOriginal: async () => Buffer.from(canonical), writer: {
          putOriginal: async () => { await write("保存原件", () => writer.putOriginal(basename(document.filename), document.originalBytes)); },
          putCanonical: async text => { await write("保存分析副本", () => writer.putCanonical(text)); },
          putAnalysisFile: async (path, text) => { await write(path.startsWith("chapters/") ? "章节入库" : "保存分析索引", () => writer.putAnalysisFile(path, text)); },
          register: async row => { await write("登记母本", () => writer.register({ ...row, originalFileName: basename(document.filename),
            originalSha256: trace.originalSha256, sourceEncoding: document.encoding ?? "utf-8" })); },
        },
      });
      await write("保存原文引用", () => writer.putAnalysisFile("general-source-trace.json", JSON.stringify(trace)));
      return ingested;
    };
    let ingested: Awaited<ReturnType<typeof ingest>>;
    try { ingested = ports.withIngestionLock ? await ports.withIngestionLock(sourceId, ingest) : await ingest(); }
    catch (error) {
      if (!(error instanceof IngestionFailure)) throw error;
      return { externalId, sourceId, title, status: "failed" as const, stage: "ingestion",
        code: error.code, message: `拆书中断于${error.operation}：${error.message}（${error.code}）。上传原件已保留，尚未启动模型拆书。修复后可继续拆书，无需重新上传。`, trace, reused: false };
    }
    context.signal?.throwIfAborted();
    const started = await ports.start({ workflowId: externalId, sourceId, license: "licensed", version: String(input.source.revision),
      ...(input.newAttempt ? { newAttempt: true } : {}),
      ...(chapterNumbers ? { chapterNumbers } : {}),
      genres: ["未分类"], stages: ["worldview", "outline", "character", "chapter_plan", "chapter_write"] });
    return { externalId, sourceId, title: started.title || title, chapterCount: ingested.chapters.length, status: "running" as const, trace, reused: false };
  };
  return ports.withRequestLock ? ports.withRequestLock(requestKey, dispatch) : dispatch();
}

export function sourceArtifactRefs(source: DeconstructInput["source"]): ResourceRef[] {
  return source.kind === "source" ? [] : [source];
}
