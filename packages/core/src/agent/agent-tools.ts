import { getModeSkill } from "../creation-loop/skill-assembly.js";
import { Type, type Static } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { PipelineRunner } from "../pipeline/runner.js";
import { inferLanguage } from "../utils/language.js";
/*
 * 书内文件走门面：形状还是 fs，底下是 PG + 对象存储；不在 `books/` 下的路径
 * （报告、skoob.json、allowSystemPaths 的系统文件）照旧交给真 fs，门面直接转发。
 */
import { createBookFs } from "../state/book-fs.js";
import { isAbsolute, join, resolve } from "node:path";
import { StateManager } from "../state/manager.js";
import { assertSafeTruthFileName, createInteractionToolsFromDeps } from "../interaction/project-tools.js";
import { assertTruthFileWritable } from "../creation-loop/step-output-files.js";
import { pinSelectedNovelSources, type SelectedNovelSource } from "../creation-loop/source-template-selection.js";
import { assertSafeBookId } from "../utils/book-id.js";
import { safeChildPath } from "../utils/path-safety.js";
import { generateShortFictionCover, runShortFictionProduction } from "../pipeline/short-fiction-runner.js";
import { runInteractiveFilmCreation } from "../pipeline/script-storyboard-runner.js";
import { createTranslationProjectFromFile } from "../translation/index.js";
import { ingestMaterial } from "../materials/ingest.js";
import { retrieveMaterials } from "../materials/retrieve.js";
import { openPlayGraphFor, closePlayGraph, type PlayGraphDB } from "../play/play-db-factory.js";
import { PlayRunner, type PlayOpeningSeedResult, type PlayReplayResult, type PlayStepResult, type PlayVariantRestoreResult } from "../play/play-runner.js";
import { PlayStore } from "../play/play-store.js";
import type { AgentContext } from "../agents/base.js";
import {
  ActionPayloadSchema,
  isUsablePlayInitialScene,
  shortRunCharsPerChapterError,
  shortRunCharsPerChapterRange,
  type ActionPayload,
} from "../interaction/action-envelope.js";
import type { SkillRegistry } from "../skills/types.js";
import { GeneralAgentError } from "../db/general-agent-store.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textResult(text: string): AgentToolResult<undefined>;
function textResult<T>(text: string, details: T): AgentToolResult<T>;
function textResult<T = undefined>(text: string, details?: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details: details as T };
}

/**
 * Resolve a user-supplied relative path against the books root and guard
 * against path-traversal (../ etc.).
 */
function safeBooksPath(booksRoot: string, relativePath: string): string {
  return safeChildPath(booksRoot, relativePath);
}

function resolveToolBookId(
  toolName: string,
  paramsBookId: string | undefined,
  activeBookId: string | null,
): string {
  const resolvedBookId = paramsBookId ?? activeBookId ?? undefined;
  if (!resolvedBookId) {
    throw new Error(`${toolName} requires bookId when there is no active book.`);
  }
  const safeBookId = assertSafeBookId(resolvedBookId, `${toolName}.bookId`);
  if (paramsBookId && activeBookId && safeBookId !== activeBookId) {
    throw new Error(`${toolName}.bookId must match the active book.`);
  }
  return safeBookId;
}

/**
 * 同一本书的定点写入在进程内排队。
 *
 * 模型常在一轮里并行发好几个写入（改卷纲 + 改规则），以前第二个直接撞上书写锁，
 * 报「locked by an active Skoob write」——其实是自己跟自己抢锁。排队后依次执行。
 */
const bookWriteQueues = new Map<string, Promise<unknown>>();
function queuedByBook<T>(bookId: string, run: () => Promise<T>): Promise<T> {
  const previous = bookWriteQueues.get(bookId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  bookWriteQueues.set(bookId, next);
  void next.finally(() => { if (bookWriteQueues.get(bookId) === next) bookWriteQueues.delete(bookId); }).catch(() => undefined);
  return next;
}

function createDeterministicInteractionTools(pipeline: PipelineRunner, projectRoot: string) {
  const state = new StateManager(projectRoot);
  const tools = createInteractionToolsFromDeps(pipeline, state);
  // 第一个参数都是 bookId：按书排队，其余原样调用。
  return new Proxy(tools, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (bookId: unknown, ...rest: unknown[]) => typeof bookId === "string"
        ? queuedByBook(bookId, () => (value as (...args: unknown[]) => Promise<unknown>).call(target, bookId, ...rest))
        : (value as (...args: unknown[]) => unknown).call(target, bookId, ...rest);
    },
  });
}

/** 收尾必须 await —— 这一轮攒下的改动就在这里写出去。 */
async function closePlayDB(db: PlayGraphDB): Promise<void> {
  await closePlayGraph(db);
}

// runnerFactory 注入的测试替身没有 close 方法，可选调用兜底。
function closePlayRunner(runner: unknown): void {
  (runner as { close?: () => void }).close?.();
}

function safePlayId(value: string | undefined, fallback: string): string {
  const raw = (value?.trim() || fallback).slice(0, 80);
  if (!raw || raw === "." || raw === ".." || raw.includes("/") || raw.includes("\\") || raw.includes("\0")) {
    throw new Error(`Invalid play id: ${JSON.stringify(value)}`);
  }
  return raw;
}

const SuggestedActionParam = Type.Union([
  Type.String({ description: "A short clickable player action." }),
  Type.Object({
    label: Type.Optional(Type.String({ description: "Short clickable player action." })),
    action: Type.Optional(Type.String({ description: "Concrete action text." })),
    text: Type.Optional(Type.String({ description: "Concrete action text." })),
    title: Type.Optional(Type.String({ description: "Short action title." })),
    description: Type.Optional(Type.String({ description: "Optional action description." })),
  }, { description: "A model may describe an action as an object; Skoob will normalize it to one short action string." }),
], { description: "Suggested action as a string or small action object." });

type SuggestedActionParamType = Static<typeof SuggestedActionParam>;

function normalizeSuggestedActions(value: readonly SuggestedActionParamType[] | undefined): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    const text = typeof raw === "string"
      ? raw
      : raw.action ?? raw.label ?? raw.text ?? raw.title ?? raw.description ?? "";
    const normalized = text.replace(/\s+/g, " ").trim();
    if (normalized) out.push(normalized);
    if (out.length >= 4) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Proposed Action Tool (propose_action)
// ---------------------------------------------------------------------------

const ProposeActionParams = Type.Object({
  action: Type.Union([
    Type.Literal("create_book"),
    Type.Literal("short_run"),
    Type.Literal("play_start"),
    Type.Literal("generate_cover"),
    Type.Literal("interactive_film_create"),
    Type.Literal("translation_create"),
    Type.Literal("draft_structure"),
    Type.Literal("connect_choice"),
    Type.Literal("remove_node"),
  ], {
    description: "The production or assisted Studio workflow the user appears to want, but which needs explicit confirmation from general chat.",
  }),
  instruction: Type.String({
    description: "The exact production instruction to run after the user confirms. It must be self-contained: include title, story direction, active target, output directory, cover visual direction, or any referenced context that would otherwise be lost when switching sessions.",
  }),
  title: Type.Optional(Type.String({
    description: "Short user-facing title for the confirmation card.",
  })),
  summary: Type.Optional(Type.String({
    description: "One or two sentences explaining what will happen if the user confirms.",
  })),
  createBook: Type.Optional(Type.Object({
    title: Type.Optional(Type.String({
      description: "Provisional book title for user review. If omitted, the first titleCandidates entry is selected; the user can change it before creation.",
    })),
    genre: Type.Optional(Type.String({
      description: "Confirmed book genre/category.",
    })),
    platform: Type.Optional(Type.Union([
      Type.Literal("tomato"),
      Type.Literal("qidian"),
      Type.Literal("feilu"),
      Type.Literal("other"),
    ], { description: "Confirmed target platform, e.g. tomato for 番茄." })),
    language: Type.Optional(Type.Union([
      Type.Literal("zh"),
      Type.Literal("en"),
    ], { description: "Confirmed writing language." })),
    targetChapters: Type.Optional(Type.Number({
      description: "Confirmed total chapter count.",
    })),
    chapterWordCount: Type.Optional(Type.Number({
      description: "Confirmed per-chapter length in the book's native unit.",
    })),
    templateIds: Type.Optional(Type.Array(Type.String(), {
      description: "Confirmed template/mode skill ids: 天王模板(novel-source-*) 或 二创模式(sequel-policy/remold-policy/mixed-policy/fanfic-policy)；fresh-policy 仅用于未选择母本的纯原创.",
    })),
    inheritScope: Type.Optional(Type.Union([
      Type.Literal("full"),
      Type.Literal("style-only"),
      Type.Literal("none"),
    ], {
      description: "继承范围三档：full 全盘继承母本（文风/终局卡/角色分身/境界天梯，A/E/B/C 默认）；style-only 只借写法（世界观/大纲/角色全新，仅继承母本文风与情节设计法）；none 不借（纯原创，D 默认）。",
    })),
    strategy: Type.Optional(Type.Union([
      Type.Literal("fast"),
      Type.Literal("simulate"),
    ], {
      description: "Follow the user-selected strategy. fast follows the normal six-agent creation workflow without Tianyan simulation. simulate requires explicit selection and membership. Default to fast; never upgrade based on input richness.",
    })),
    titleCandidates: Type.Optional(Type.Array(Type.String(), {
      description: "3 个候选书名(确认卡直接是意图卡——用户三选一即确认建书,不再二次确认)。",
    })),
  }, { description: "Structured execution args for action=create_book. Put platform/length/templates here; do not leave them only in instruction text." })),
  shortRun: Type.Optional(Type.Object({
    direction: Type.Optional(Type.String({
      description: "Confirmed standalone short direction.",
    })),
    reference: Type.Optional(Type.String({
      description: "Optional confirmed reference notes or constraints.",
    })),
    storyId: Type.Optional(Type.String({
      description: "Optional confirmed output id under shorts/.",
    })),
    language: Type.Optional(Type.Union([
      Type.Literal("zh"),
      Type.Literal("en"),
    ], { description: "Output language of the short fiction. Fill the language the user asked the story to be written in; it may differ from the conversation language (e.g. a Chinese chat asking for an English short => en). When the user does not name one, it defaults to the conversation language." })),
    chapters: Type.Optional(Type.Number({
      description: "Confirmed complete short chapter count, 12-18.",
    })),
    charsPerChapter: Type.Optional(Type.Number({
      minimum: 600,
      maximum: 1200,
      description: "Confirmed per-chapter length in the story language's native unit. zh shorts only accept 900-1200 Chinese characters; en shorts only accept 600-800 English words. Values outside the selected language's range are rejected before the task starts. Do not put total story length here.",
    })),
    cover: Type.Optional(Type.Boolean({
      description: "Whether to attempt cover generation.",
    })),
  }, { description: "Structured execution args for action=short_run." })),
  playStart: Type.Optional(Type.Object({
    title: Type.Optional(Type.String({ description: "Confirmed interactive world title." })),
    premise: Type.Optional(Type.String({ description: "Confirmed playable premise." })),
    worldContract: Type.Optional(Type.String({
      description: "Confirmed durable world contract in natural language: time semantics, role autonomy, object/clue/relationship rules, taboos, or other long-lived rules the user explicitly asked for. Do not invent RPG/level systems.",
    })),
    visualContract: Type.Optional(Type.String({
      description: "Confirmed visual contract for Play illustrations in natural language. Only include user-defined visual semantics; do not invent game frames, colored tiers, UI, or stats.",
    })),
    mode: Type.Optional(Type.Union([
      Type.Literal("open"),
      Type.Literal("guided"),
    ], { description: "Confirmed play mode: open for free actions, guided for suggested choices." })),
    initialScene: Type.Optional(Type.String({
      description: "Confirmed opening scene shown to the player after confirmation. It must be pure narrative prose, not a title/setup/rules summary, not a question prompt, and not an action/options list.",
    })),
    suggestedActions: Type.Optional(Type.Array(SuggestedActionParam, {
      description: "Optional action springboards shown as separate UI chips. Do not include these in initialScene.",
    })),
  }, { description: "Structured execution args for action=play_start." })),
  generateCover: Type.Optional(Type.Object({
    title: Type.Optional(Type.String({ description: "Confirmed cover title." })),
    intro: Type.Optional(Type.String({ description: "Confirmed synopsis/hook for the cover." })),
    sellingPoints: Type.Optional(Type.String({ description: "Confirmed selling points for the cover." })),
    coverPrompt: Type.Optional(Type.String({ description: "Confirmed visual direction." })),
    outputDir: Type.Optional(Type.String({ description: "Confirmed output directory." })),
  }, { description: "Structured execution args for action=generate_cover." })),
  interactiveFilmCreate: Type.Optional(Type.Object({
    title: Type.Optional(Type.String({ description: "Confirmed interactive-film project title." })),
    sourceKind: Type.Optional(Type.String({ description: "Source type, e.g. novel excerpt, script, outline, original idea." })),
    sourceText: Type.Optional(Type.String({ description: "User-provided source text. For long sources, prefer sourcePath instead of summarizing." })),
    sourcePath: Type.Optional(Type.String({ description: "Optional project-relative source file path." })),
    requirements: Type.Optional(Type.String({ description: "Confirmed branching, variable/flag, ending, production, visual, or market requirements." })),
    targetAudience: Type.Optional(Type.String({ description: "Confirmed target audience or market." })),
    episodeCount: Type.Optional(Type.Number({ description: "Optional target episode/segment count." })),
    episodeDuration: Type.Optional(Type.String({ description: "Optional per-episode/per-segment duration." })),
    budget: Type.Optional(Type.String({ description: "Optional budget or production constraints." })),
    referenceMode: Type.Optional(Type.String({ description: "Optional reference mode, e.g. 盛世天下-style multi-ending interactive drama." })),
    projectId: Type.Optional(Type.String({ description: "Optional output id under interactive-films/." })),
    outDir: Type.Optional(Type.String({ description: "Optional project-relative output directory. Default interactive-films/." })),
  }, { description: "Structured execution args for action=interactive_film_create." })),
  translationCreate: Type.Optional(Type.Object({
    filePath: Type.Optional(Type.String({ description: "Project-relative EPUB/PDF/TXT/Markdown source file path to translate." })),
    sourceLanguage: Type.Optional(Type.String({ description: "Source language as a human-readable name, e.g. Auto detect, Japanese, English, Chinese (Simplified), 繁体中文（台湾）. Do not require ISO abbreviations." })),
    targetLanguage: Type.Optional(Type.String({ description: "Target language as a human-readable name, e.g. Chinese (Simplified), English, Japanese, Korean, Brazilian Portuguese. Do not require ISO abbreviations." })),
    title: Type.Optional(Type.String({ description: "Optional translation project title." })),
    segmentMaxChars: Type.Optional(Type.Number({ description: "Optional long-paragraph split threshold." })),
  }, { description: "Structured execution args for action=translation_create." })),
});

type ProposeActionParamsType = Static<typeof ProposeActionParams>;
type ProposeActionToolOptions = {
  readonly selectedTemplateIds?: ReadonlyArray<string>;
  readonly selectedNovelSources?: readonly SelectedNovelSource[];
  readonly selectedResourceTemplateIds?: ReadonlyArray<string>;
  readonly sameSession?: boolean;
};

function proposedActionSessionKind(action: ProposeActionParamsType["action"]): "book-create" | "short" | "play" | "interactive-film" | "interactive-film-authoring" | "chat" {
  if (action === "create_book") return "book-create";
  if (action === "play_start") return "play";
  if (action === "interactive_film_create") return "interactive-film";
  if (action === "translation_create") return "chat";
  if (action === "draft_structure" || action === "connect_choice" || action === "remove_node") return "interactive-film-authoring";
  return "short";
}

function proposedActionFallbackTitle(action: ProposeActionParamsType["action"], isZh: boolean): string {
  switch (action) {
    case "create_book":
      return isZh ? "创建长篇书籍" : "Create a long-form book";
    case "short_run":
      return isZh ? "生成 Skoob Short" : "Generate Skoob Short";
    case "play_start":
      return isZh ? "启动 Skoob Play" : "Start Skoob Play";
    case "generate_cover":
      return isZh ? "生成封面" : "Generate cover";
    case "interactive_film_create":
      return isZh ? "创建互动影游" : "Create interactive film";
    case "translation_create":
      return isZh ? "创建翻译项目" : "Create translation project";
    case "draft_structure":
      return isZh ? "生成故事结构" : "Draft story structure";
    case "connect_choice":
      return isZh ? "连接选项" : "Connect choice";
    case "remove_node":
      return isZh ? "删除节点" : "Remove node";
  }
}

function proposedActionFallbackSummary(_action: ProposeActionParamsType["action"], isZh: boolean): string {
  return isZh
    ? "确认后会切换到对应入口并执行这条需求。"
    : "After confirmation, Skoob will switch to the matching surface and run this request.";
}

function compactObject<T extends Record<string, unknown>>(value: T | undefined): T | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") {
      const text = raw.trim();
      if (text) out[key] = text;
      continue;
    }
    if (Array.isArray(raw)) {
      const items = raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim());
      if (items.length > 0) out[key] = items;
      continue;
    }
    if (typeof raw === "number") {
      if (Number.isFinite(raw) && raw > 0) out[key] = raw;
      continue;
    }
    if (raw !== undefined && raw !== null) {
      out[key] = raw;
    }
  }
  return Object.keys(out).length > 0 ? out as T : undefined;
}

function compactPlayStartPayload(value: ProposeActionParamsType["playStart"]): NonNullable<ActionPayload["playStart"]> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: NonNullable<ActionPayload["playStart"]> = {};
  const title = value.title?.trim();
  if (title) out.title = title;
  const premise = value.premise?.trim();
  if (premise) out.premise = premise;
  const worldContract = value.worldContract?.trim();
  if (worldContract) out.worldContract = worldContract;
  const visualContract = value.visualContract?.trim();
  if (visualContract) out.visualContract = visualContract;
  if (value.mode) out.mode = value.mode;
  const initialScene = value.initialScene?.trim();
  if (isUsablePlayInitialScene(initialScene)) out.initialScene = initialScene;
  const suggestedActions = normalizeSuggestedActions(value.suggestedActions);
  if (suggestedActions.length > 0) out.suggestedActions = suggestedActions;
  return Object.keys(out).length > 0 ? out : undefined;
}

function proposedActionPayload(
  params: ProposeActionParamsType,
  language: "zh" | "en",
): ActionPayload | undefined {
  const payload: ActionPayload = {};
  if (params.action === "create_book") {
    const createBook = compactObject(params.createBook);
    if (createBook) {
      // A proposal is still editable. Reuse an actual candidate, never the card heading.
      const title = createBook.title?.trim() || createBook.titleCandidates?.find(candidate => candidate.trim())?.trim();
      payload.createBook = { ...createBook, ...(title ? { title } : {}) };
    }
  }
  if (params.action === "short_run") {
    const shortRun = compactObject(params.shortRun);
    if (shortRun) payload.shortRun = { language, ...shortRun };
  }
  if (params.action === "play_start") {
    const playStart = compactPlayStartPayload(params.playStart);
    if (playStart) payload.playStart = playStart;
  }
  if (params.action === "generate_cover") {
    const generateCover = compactObject(params.generateCover);
    if (generateCover) payload.generateCover = generateCover;
  }
  if (params.action === "interactive_film_create") {
    const interactiveFilmCreate = compactObject(params.interactiveFilmCreate);
    if (interactiveFilmCreate) payload.interactiveFilmCreate = interactiveFilmCreate;
  }
  if (params.action === "translation_create") {
    const translationCreate = compactObject(params.translationCreate);
    if (translationCreate) payload.translationCreate = translationCreate;
  }
  return Object.keys(payload).length > 0 ? payload : undefined;
}

function validateProposedActionPayload(payload: ActionPayload | undefined): {
  readonly payload?: ActionPayload;
  readonly error?: string;
} {
  if (!payload) return {};
  const parsed = ActionPayloadSchema.safeParse(payload);
  if (parsed.success) return { payload: parsed.data };
  return { error: parsed.error.issues.map((issue) => issue.message).join("; ") };
}

function requireProposedText(value: string | undefined, label: string): void {
  if (typeof value === "string" && value.trim().length > 0) return;
  throw new GeneralAgentError("INVALID_PROPOSED_ACTION", `propose_action is missing ${label}; retry with that field in the structured payload, not only in summary or instruction.`, 400);
}

function assertExecutableProposedAction(params: ProposeActionParamsType, payload: ActionPayload | undefined): void {
  if (params.action === "create_book") {
    requireProposedText(payload?.createBook?.title, "createBook.title");
    return;
  }
  if (params.action === "play_start") {
    requireProposedText(payload?.playStart?.title, "playStart.title");
    requireProposedText(payload?.playStart?.premise, "playStart.premise");
    requireProposedText(payload?.playStart?.initialScene, "playStart.initialScene");
    return;
  }
  if (params.action === "generate_cover") {
    requireProposedText(payload?.generateCover?.title, "generateCover.title");
    return;
  }
  if (params.action === "interactive_film_create") {
    requireProposedText(payload?.interactiveFilmCreate?.title, "interactiveFilmCreate.title");
    return;
  }
  if (params.action === "translation_create") {
    requireProposedText(payload?.translationCreate?.filePath, "translationCreate.filePath");
    requireProposedText(payload?.translationCreate?.sourceLanguage, "translationCreate.sourceLanguage");
    requireProposedText(payload?.translationCreate?.targetLanguage, "translationCreate.targetLanguage");
  }
}

export function createProposeActionTool(
  language: "zh" | "en" = "zh",
  options: ProposeActionToolOptions = {},
): AgentTool<typeof ProposeActionParams> {
  return {
    name: "propose_action",
    description:
      "Ask the user to confirm a production action from general chat. " +
      "Use this before creating books, generating shorts/covers, or starting play worlds when the user has not clicked a confirmation.",
    label: "Confirm Action",
    parameters: ProposeActionParams,
    async execute(_toolCallId: string, params: ProposeActionParamsType): Promise<AgentToolResult<unknown>> {
      const targetSessionKind = proposedActionSessionKind(params.action);
      const isZh = language === "zh";
      const title = params.title?.trim() || proposedActionFallbackTitle(params.action, isZh);
      const summary = params.summary?.trim() || proposedActionFallbackSummary(params.action, isZh);
      const proposedPayload = validateProposedActionPayload(proposedActionPayload(params, language));
      if (proposedPayload.error) {
        throw new GeneralAgentError("INVALID_PROPOSED_ACTION", `Invalid proposed action payload: ${proposedPayload.error}`, 400);
      }
      let actionPayload = proposedPayload.payload;
      if (params.action === "create_book" && actionPayload?.createBook && options.selectedResourceTemplateIds !== undefined) {
        actionPayload = { ...actionPayload, createBook: { ...actionPayload.createBook,
          templateIds: [...new Set([...(actionPayload.createBook.templateIds ?? []).filter(id => !id.startsWith("template-resource:")), ...options.selectedResourceTemplateIds])],
        } };
      }
      const selected = options.selectedTemplateIds?.filter(id => id.startsWith("novel-source-")) ?? [];
      if (params.action === "create_book" && actionPayload?.createBook && selected.length) {
        actionPayload = { ...actionPayload, createBook: { ...actionPayload.createBook,
          templateIds: pinSelectedNovelSources(actionPayload.createBook.templateIds ?? [], options.selectedNovelSources ?? [], selected),
        } };
      }
      if (actionPayload) actionPayload = ActionPayloadSchema.parse(actionPayload);
      assertExecutableProposedAction(params, actionPayload);
      return textResult(
        [
          title,
          summary,
          "",
          `Instruction: ${params.instruction}`,
        ].join("\n"),
        {
          kind: "proposed_action",
          action: params.action,
          targetSessionKind,
          sameSession: options.sameSession === true,
          title,
          summary,
          instruction: params.instruction,
          ...(actionPayload ? { actionPayload } : {}),
        },
      );
    },
  };
}

/** 让确认式任务的中止信号传进生产流程（短篇、剧本、分镜等共用）。 */
function runPipelineWithAbortSignal<T>(
  pipeline: PipelineRunner,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  // PipelineRunner owns the async cancellation scope. The fallback keeps
  // lightweight embedders/test doubles source-compatible.
  const runner = pipeline as PipelineRunner & {
    runWithAbortSignal?: <R>(activeSignal: AbortSignal | undefined, activeTask: () => Promise<R>) => Promise<R>;
  };
  return runner.runWithAbortSignal
    ? runner.runWithAbortSignal(signal, task)
    : task();
}

// ---------------------------------------------------------------------------
// 3. Material Ingestion Tool (ingest_material)
// ---------------------------------------------------------------------------

const IngestMaterialParams = Type.Object({
  sourceKind: Type.Union([
    Type.Literal("url"),
    Type.Literal("file"),
  ], {
    description: "Use url for an external URL; use file for a user-uploaded file path shown in the Uploaded Files block.",
  }),
  url: Type.Optional(Type.String({
    description: "HTTP/HTTPS URL to fetch and extract. Supports HTML/text/JSON/PDF.",
  })),
  filePath: Type.Optional(Type.String({
    description: "Project-relative stored_path from the Uploaded Files block, e.g. uploads/<session>/file.pdf.",
  })),
  filename: Type.Optional(Type.String({
    description: "Original filename when known.",
  })),
  mimeType: Type.Optional(Type.String({
    description: "MIME type when known, e.g. application/pdf or text/markdown.",
  })),
  title: Type.Optional(Type.String({
    description: "Human-readable material title.",
  })),
  purpose: Type.Optional(Type.Union([
    Type.Literal("reference"),
    Type.Literal("worldbuilding"),
    Type.Literal("script"),
    Type.Literal("storyboard"),
    Type.Literal("research"),
    Type.Literal("general"),
  ], {
    description: "Why this material is being ingested. It remains reference material unless the user explicitly promotes it.",
  })),
});

type IngestMaterialParamsType = Static<typeof IngestMaterialParams>;

export function createIngestMaterialTool(projectRoot: string): AgentTool<typeof IngestMaterialParams> {
  return {
    name: "ingest_material",
    description:
      "Extract and archive a user-provided URL or uploaded file into the per-user materials store as traceable Markdown. " +
      "Supports HTML/text/JSON/Markdown/PDF. This creates reference material only; it must not mutate canon, chapters, scripts, or play state.",
    label: "Ingest Material",
    parameters: IngestMaterialParams,
    async execute(
      _toolCallId: string,
      params: IngestMaterialParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      onUpdate?.(textResult(params.sourceKind === "url"
        ? `Extracting URL: ${params.url ?? "(missing)"}`
        : `Extracting file: ${params.filePath ?? params.filename ?? "(missing)"}`));
      const asset = await ingestMaterial(projectRoot, {
        sourceKind: params.sourceKind,
        url: params.url,
        filePath: params.filePath,
        filename: params.filename,
        mimeType: params.mimeType,
        title: params.title,
        purpose: params.purpose ?? "reference",
      });
      return textResult(
        [
          `Material ingested: ${asset.markdownPath}`,
          `Kind: ${asset.kind}; chars: ${asset.charCount}; source: ${asset.source}`,
          asset.totalPages !== undefined ? `PDF pages: ${asset.totalPages}` : "",
          "",
          "Excerpt:",
          asset.excerpt,
        ].filter(Boolean).join("\n"),
        {
          kind: "material_ingested",
          asset,
        },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Material Retrieval Tool (retrieve_material)
// ---------------------------------------------------------------------------

const RetrieveMaterialParams = Type.Object({
  query: Type.String({
    description: "Natural-language query written by the agent from the user's current task, e.g. 冷库赔偿款 0607 账页 or storyboard shot requirements.",
  }),
  purpose: Type.Optional(Type.Union([
    Type.Literal("reference"),
    Type.Literal("worldbuilding"),
    Type.Literal("script"),
    Type.Literal("storyboard"),
    Type.Literal("research"),
    Type.Literal("general"),
  ], {
    description: "Optional material purpose filter.",
  })),
  limit: Type.Optional(Type.Number({
    description: "Maximum number of material snippets to return. Default 5.",
  })),
});

type RetrieveMaterialParamsType = Static<typeof RetrieveMaterialParams>;

export function createRetrieveMaterialTool(projectRoot: string): AgentTool<typeof RetrieveMaterialParams> {
  return {
    name: "retrieve_material",
    description:
      "Retrieve traceable snippets from previously ingested per-user materials reference cards. " +
      "The agent supplies the semantic query; Skoob returns evidence pointers. This must not mutate canon, chapters, scripts, or play state.",
    label: "Retrieve Material",
    parameters: RetrieveMaterialParams,
    async execute(
      _toolCallId: string,
      params: RetrieveMaterialParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      onUpdate?.(textResult(`Retrieving materials: ${params.query}`));
      const results = await retrieveMaterials(projectRoot, {
        query: params.query,
        purpose: params.purpose,
        limit: params.limit,
      });
      if (results.length === 0) {
        return textResult(
          "No matching archived materials were found. Ask the user to upload or ingest relevant material if needed.",
          {
            kind: "material_retrieval",
            query: params.query,
            purpose: params.purpose,
            results: [],
          },
        );
      }
      return textResult(
        [
          `Retrieved ${results.length} material snippet${results.length === 1 ? "" : "s"}.`,
          "",
          ...results.flatMap((result, index) => [
            `## ${index + 1}. ${result.title}`,
            `- source: ${result.source}`,
            `- path: ${result.markdownPath}:${result.charStart}-${result.charEnd}`,
            `- purpose: ${result.purpose}`,
            `- score: ${result.score.toFixed(2)}`,
            "",
            result.excerpt,
            "",
          ]),
        ].join("\n"),
        {
          kind: "material_retrieval",
          query: params.query,
          purpose: params.purpose,
          results,
        },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Standalone Short Fiction Tool
// ---------------------------------------------------------------------------

const ShortFictionRunParams = Type.Object({
  direction: Type.String({
    description: "Required short fiction direction, e.g. 女频短篇 婚姻背叛 证据反杀. Include genre, protagonist pressure, conflict, and desired payoff when known.",
  }),
  reference: Type.Optional(Type.String({
    description: "Optional user-provided reference notes or constraints. Do not paste copyrighted source text unless the user explicitly provided it.",
  })),
  storyId: Type.Optional(Type.String({
    description: "Optional output id under shorts/. Leave empty to derive from the generated title.",
  })),
  chapters: Type.Optional(Type.Number({
    description: "Target complete short chapter count, 12-18. Default 12.",
  })),
  charsPerChapter: Type.Optional(Type.Number({
    description: "Per-chapter length in the story language's native unit: 900-1200 Chinese characters (default 1000) for zh, or 600-800 English words (default 650) for en. Values outside the story language's range are rejected before the pipeline starts. Do not use total story length here.",
  })),
  cover: Type.Optional(Type.Boolean({
    description: "Whether to attempt cover image generation after synopsis and cover prompt. Default true; use false if the user only wants text assets.",
  })),
  coverBaseUrl: Type.Optional(Type.String({
    description: "Optional OpenAI-compatible Responses API base URL for cover generation.",
  })),
  coverEndpoint: Type.Optional(Type.String({
    description: "Optional exact Responses endpoint for cover generation. Overrides coverBaseUrl.",
  })),
  coverModel: Type.Optional(Type.String({
    description: "Optional image-capable Responses model. Default gpt-image-2.",
  })),
  coverSize: Type.Optional(Type.String({
    description: "Optional image size, default 1024x1360.",
  })),
  coverApiKeyEnv: Type.Optional(Type.String({
    description: "Optional env var containing the cover API key. Default SKOOB_COVER_API_KEY.",
  })),
});

type ShortFictionRunParamsType = Static<typeof ShortFictionRunParams>;

// 启动 pipeline 之前校验 charsPerChapter 是否落在最终语言的合法区间：
// 确认卡 payload 在 language 缺省时只能做 600-1200 并集校验，这里能拿到最终
// 语言（payload.language ?? 会话语言 ?? zh，与 runner 的默认一致），越界立即
// 抛出带合法范围的双语错误，不让任务开跑后才在 runner 中途失败。
function assertShortRunCharsPerChapter(
  value: number | undefined,
  language: "zh" | "en",
): void {
  if (value === undefined) return;
  const { min, max } = shortRunCharsPerChapterRange(language);
  if (Number.isInteger(value) && value >= min && value <= max) return;
  throw new Error(shortRunCharsPerChapterError(value, language));
}

export function createShortFictionRunTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  options: { readonly actionPayload?: ActionPayload; readonly language?: "zh" | "en" } = {},
): AgentTool<typeof ShortFictionRunParams> {
  return {
    name: "short_fiction_run",
    description:
      "Create a standalone short fiction project from a direction. " +
      "Runs outline -> outline review/revision -> full draft -> draft review/revision -> synopsis/selling points/cover prompt -> optional cover image. " +
      "Uses the user's direction and optional reference notes as input.",
    label: "Short Fiction",
    parameters: ShortFictionRunParams,
    async execute(
      _toolCallId: string,
      params: ShortFictionRunParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const progress = (message: string) => onUpdate?.(textResult(message));
      const shortPayload = options.actionPayload?.shortRun;
      const language = shortPayload?.language ?? options.language;
      const charsPerChapter = shortPayload?.charsPerChapter ?? params.charsPerChapter;
      assertShortRunCharsPerChapter(charsPerChapter, language ?? "zh");
      const result = await runPipelineWithAbortSignal(
        pipeline,
        _signal,
        () => runShortFictionProduction({
          projectRoot,
          direction: shortPayload?.direction ?? params.direction,
          runtimes: {
            planner: pipeline.createAgentContext("short-outline"),
            outlineReview: pipeline.createAgentContext("short-outline-review"),
            writer: pipeline.createAgentContext("short-writer"),
            draftReview: pipeline.createAgentContext("short-draft-review"),
            revise: pipeline.createAgentContext("short-revise"),
            package: pipeline.createAgentContext("short-package"),
          },
          ...((shortPayload?.reference ?? params.reference) ? { reference: { text: shortPayload?.reference ?? params.reference! } } : {}),
          storyId: shortPayload?.storyId ?? params.storyId,
          chapterCount: shortPayload?.chapters ?? params.chapters,
          charsPerChapter,
          language,
          cover: shortPayload?.cover ?? params.cover,
          coverBaseUrl: params.coverBaseUrl,
          coverEndpoint: params.coverEndpoint,
          coverModel: params.coverModel,
          coverSize: params.coverSize,
          coverApiKeyEnv: params.coverApiKeyEnv,
          signal: _signal,
          onProgress: progress,
        }),
      );

      return textResult(
        [
          `Short fiction "${result.storyId}" completed.`,
          `Final: ${result.finalMarkdownPath}`,
          `Sales package: ${result.salesPackagePath}`,
          `Cover prompt: ${result.coverPromptPath}`,
          result.coverImagePath
            ? `Cover image: ${result.coverImagePath}`
            : [
                "Cover image: not generated.",
                `Cover image reason: ${summarizeCoverGenerationError(result.coverError)}`,
                "The short fiction draft, synopsis, selling points, and cover prompt were still written successfully.",
              ].join("\n"),
        ].join("\n"),
        { kind: "short_fiction_created", ...result },
      );
    },
  };
}

function summarizeCoverGenerationError(error: string | undefined): string {
  const text = (error ?? "not generated").trim();
  if (text.includes("HTTP 503")) {
    return "cover provider returned HTTP 503; retry later or switch the Studio cover provider/model.";
  }
  if (text.includes("HTTP 502")) {
    return "cover provider returned HTTP 502; retry later or switch the Studio cover provider/model.";
  }
  if (/API key is required|api key/i.test(text)) {
    return "cover API key is missing; configure it in Studio service settings.";
  }
  return text.slice(0, 300);
}

// ---------------------------------------------------------------------------
// 3. Translation tool
// ---------------------------------------------------------------------------

const TranslationCreateParams = Type.Object({
  filePath: Type.String({
    description: "Project-relative EPUB/PDF/TXT/Markdown source file path to translate.",
  }),
  sourceLanguage: Type.String({
    description: "Source language as a human-readable name, e.g. Auto detect, Japanese, English, Chinese (Simplified), 繁体中文（台湾）. Do not require ISO abbreviations.",
  }),
  targetLanguage: Type.String({
    description: "Target language as a human-readable name, e.g. Chinese (Simplified), English, Japanese, Korean, Brazilian Portuguese. Do not require ISO abbreviations.",
  }),
  title: Type.Optional(Type.String({
    description: "Optional translation project title.",
  })),
  segmentMaxChars: Type.Optional(Type.Number({
    description: "Optional max chars per segment before splitting long paragraphs.",
  })),
});

type TranslationCreateParamsType = Static<typeof TranslationCreateParams>;

export function createTranslationCreateTool(
  projectRoot: string,
  options: { readonly actionPayload?: ActionPayload } = {},
): AgentTool<typeof TranslationCreateParams> {
  return {
    name: "translation_create",
    description:
      "Create a Skoob translation project from an EPUB/PDF/TXT/Markdown file. " +
      "This only ingests and segments the source; running the actual translation is a separate long task.",
    label: "Translation",
    parameters: TranslationCreateParams,
    async execute(_toolCallId: string, params: TranslationCreateParamsType): Promise<AgentToolResult<unknown>> {
      const payload = options.actionPayload?.translationCreate;
      const result = await createTranslationProjectFromFile(projectRoot, {
        filePath: payload?.filePath ?? params.filePath,
        sourceLanguage: payload?.sourceLanguage ?? params.sourceLanguage,
        targetLanguage: payload?.targetLanguage ?? params.targetLanguage,
        title: payload?.title ?? params.title,
        segmentMaxChars: payload?.segmentMaxChars ?? params.segmentMaxChars,
      });
      return textResult(
        [
          `Translation project "${result.manifest.title}" created.`,
          `ID: ${result.manifest.id}`,
          `Source: ${result.manifest.source.kind} ${result.manifest.sourceLanguage} -> ${result.manifest.targetLanguage}`,
          `Chapters: ${result.manifest.chapters.length}`,
          `Manifest: ${result.manifestPath}`,
        ].join("\n"),
        { kind: "translation_project_created", ...result },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Interactive film tool
// ---------------------------------------------------------------------------

const InteractiveFilmCreateParams = Type.Object({
  title: Type.String({
    description: "Required interactive-film project title.",
  }),
  instruction: Type.String({
    description: "Confirmed interactive-film creation instruction, including branching, variables/flags, endings, source, and user preferences.",
  }),
  sourceKind: Type.Optional(Type.String({
    description: "Source type, e.g. novel excerpt, script, outline, original idea.",
  })),
  sourceText: Type.Optional(Type.String({
    description: "User-provided source text. For long sources, prefer sourcePath instead of summarizing.",
  })),
  sourcePath: Type.Optional(Type.String({
    description: "Optional project-relative source file path.",
  })),
  requirements: Type.Optional(Type.String({
    description: "Confirmed branching, variable/flag, ending, production, visual, or market requirements.",
  })),
  targetAudience: Type.Optional(Type.String({
    description: "Optional confirmed target audience or market.",
  })),
  episodeCount: Type.Optional(Type.Number({
    description: "Optional target episode/segment count.",
  })),
  episodeDuration: Type.Optional(Type.String({
    description: "Optional per-episode/per-segment duration.",
  })),
  budget: Type.Optional(Type.String({
    description: "Optional budget or production constraints.",
  })),
  referenceMode: Type.Optional(Type.String({
    description: "Optional reference mode, e.g. 盛世天下-style multi-ending interactive drama.",
  })),
  projectId: Type.Optional(Type.String({
    description: "Optional output id under interactive-films/.",
  })),
  outDir: Type.Optional(Type.String({
    description: "Optional project-relative output directory. Default interactive-films/.",
  })),
});

type InteractiveFilmCreateParamsType = Static<typeof InteractiveFilmCreateParams>;

export function createInteractiveFilmCreationTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  options: { readonly actionPayload?: ActionPayload; readonly language?: "zh" | "en" } = {},
): AgentTool<typeof InteractiveFilmCreateParams> {
  return {
    name: "interactive_film_create",
    description:
      "Create an interactive film/game script package with story tree, variables/flags, endings, script, storyboard, and image prompts. " +
      "Writes human-readable Markdown files under interactive-films/.",
    label: "Interactive Film Creation",
    parameters: InteractiveFilmCreateParams,
    async execute(
      _toolCallId: string,
      params: InteractiveFilmCreateParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const progress = (message: string) => onUpdate?.(textResult(message));
      const payload = options.actionPayload?.interactiveFilmCreate;
      const result = await runPipelineWithAbortSignal(pipeline, _signal, () => runInteractiveFilmCreation({
        projectRoot,
        runtime: pipeline.createAgentContext("interactive-film-creation"),
        title: payload?.title ?? params.title,
        instruction: params.instruction,
        sourceKind: payload?.sourceKind ?? params.sourceKind,
        sourceText: payload?.sourceText ?? params.sourceText,
        sourcePath: payload?.sourcePath ?? params.sourcePath,
        requirements: payload?.requirements ?? params.requirements,
        targetAudience: payload?.targetAudience ?? params.targetAudience,
        episodeCount: payload?.episodeCount ?? params.episodeCount,
        episodeDuration: payload?.episodeDuration ?? params.episodeDuration,
        budget: payload?.budget ?? params.budget,
        referenceMode: payload?.referenceMode ?? params.referenceMode,
        language: options.language,
        projectId: payload?.projectId ?? params.projectId,
        outDir: payload?.outDir ?? params.outDir,
        onProgress: progress,
      }));

      return textResult(
        [
          `Interactive film "${result.projectId}" completed.`,
          `Spec: ${result.specPath}`,
          `Story graph: ${result.storyGraphPath}`,
          `Story tree: ${result.storyTreePath}`,
          `Flags: ${result.flagsPath}`,
          `Script: ${result.scriptPath}`,
          `Storyboard: ${result.storyboardPath}`,
          `Image prompts: ${result.imagePromptsPath}`,
          `Image assets: ${result.assetsManifestPath}`,
        ].join("\n"),
        { kind: "interactive_film_created", ...result },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Standalone Cover Tool
// ---------------------------------------------------------------------------

const GenerateCoverParams = Type.Object({
  title: Type.String({
    description: "Required book or short-fiction title. Use the real story title when regenerating an existing cover.",
  }),
  intro: Type.Optional(Type.String({
    description: "Optional synopsis or one-paragraph story hook to guide the cover.",
  })),
  sellingPoints: Type.Optional(Type.String({
    description: "Optional selling points separated by semicolons or new lines, e.g. 婚姻背叛；证据反杀；女主冷笑.",
  })),
  coverPrompt: Type.Optional(Type.String({
    description: "Optional concrete or revised visual direction. Use this when the user changes the cover prompt through chat. Keep it short and commercial; do not paste the whole story.",
  })),
  outputDir: Type.Optional(Type.String({
    description: "Optional project-relative directory for cover-prompt.md and cover.png. For an existing short or cover prompt revision, use its existing final/cover directory to overwrite that cover.",
  })),
  coverBaseUrl: Type.Optional(Type.String({
    description: "Optional image API base URL. Usually omit and use Studio cover config.",
  })),
  coverEndpoint: Type.Optional(Type.String({
    description: "Optional exact image endpoint. Overrides coverBaseUrl.",
  })),
  coverModel: Type.Optional(Type.String({
    description: "Optional image model. Usually omit and use Studio cover config.",
  })),
  coverSize: Type.Optional(Type.String({
    description: "Optional image size, default 1024x1360.",
  })),
  coverApiKeyEnv: Type.Optional(Type.String({
    description: "Optional env var containing the cover API key. Usually omit and use Studio cover config.",
  })),
});

type GenerateCoverParamsType = Static<typeof GenerateCoverParams>;

export function createGenerateCoverTool(
  projectRoot: string,
  options: { readonly actionPayload?: ActionPayload } = {},
): AgentTool<typeof GenerateCoverParams> {
  return {
    name: "generate_cover",
    description:
      "Generate only a cover image and cover prompt from a title/synopsis/visual direction. " +
      "Use this when the user asks to create/regenerate a cover or revise the cover prompt through chat, without rerunning story generation.",
    label: "Generate Cover",
    parameters: GenerateCoverParams,
    async execute(
      _toolCallId: string,
      params: GenerateCoverParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      onUpdate?.(textResult("Generating cover image..."));
      const coverPayload = options.actionPayload?.generateCover;
      const result = await generateShortFictionCover({
        projectRoot,
        title: coverPayload?.title ?? params.title,
        intro: coverPayload?.intro ?? params.intro,
        sellingPoints: coverPayload?.sellingPoints ?? params.sellingPoints,
        coverPrompt: coverPayload?.coverPrompt ?? params.coverPrompt,
        outputDir: coverPayload?.outputDir ?? params.outputDir,
        coverBaseUrl: params.coverBaseUrl,
        coverEndpoint: params.coverEndpoint,
        coverModel: params.coverModel,
        coverSize: params.coverSize,
        coverApiKeyEnv: params.coverApiKeyEnv,
        signal: _signal,
      });
      return textResult(
        [
          `Cover generated for "${result.title}".`,
          `Cover prompt: ${result.coverPromptPath}`,
          `Cover image: ${result.coverImagePath}`,
        ].join("\n"),
        { kind: "cover_generated", ...result },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Interactive Play tools
// ---------------------------------------------------------------------------

const PlayStartParams = Type.Object({
  title: Type.String({
    description: "Interactive world title. Use the user's natural direction as a short playable world title.",
  }),
  premise: Type.Optional(Type.String({
    description: "Playable premise: player role, location, pressure, and core conflict. Keep it concise.",
  })),
  worldContract: Type.Optional(Type.String({
    description: "Durable world contract in natural language. Preserve only user-defined long-lived rules: semantic time, role autonomy, object/clue/relationship systems, taboos, or setting laws. Leave empty when the user did not define rules; do not invent RPG/level systems.",
  })),
  visualContract: Type.Optional(Type.String({
    description: "Visual contract for Play illustrations. Preserve only user-defined visual rules; leave empty when unspecified. Do not invent game frames, colored tiers, UI, or stats.",
  })),
  mode: Type.Optional(Type.Union([
    Type.Literal("open"),
    Type.Literal("guided"),
  ], { description: "open = free actions; guided = emphasize suggested actions. Default open." })),
  initialScene: Type.Optional(Type.String({
    description: "Opening scene shown to the player. Write pure narrative prose for the first playable moment, not a config summary, not a question prompt, and not an action/options list.",
  })),
  suggestedActions: Type.Optional(Type.Array(SuggestedActionParam)),
});

type PlayStartParamsType = Static<typeof PlayStartParams>;

export interface PlayStartToolOptions {
  readonly actionPayload?: ActionPayload;
  readonly runnerFactory?: (input: {
    readonly projectRoot: string;
    readonly worldId: string;
    readonly runId: string;
    readonly ctx: AgentContext;
  }) => { seedOpening(input: { sceneText: string; suggestedActions?: readonly string[] }): Promise<PlayOpeningSeedResult | null> };
}

export function createPlayStartTool(
  pipeline: PipelineRunner | null,
  projectRoot: string,
  sessionId: string,
  playMode?: "open" | "guided",
  options: PlayStartToolOptions = {},
): AgentTool<typeof PlayStartParams> {
  return {
    name: "play_start",
    description:
      "Start an interactive Skoob Play world directly from chat. " +
      "Use when the user asks to play, roleplay, run an open-world interactive story, or start a Tavern-like scene.",
    label: "Start Play",
    parameters: PlayStartParams,
    async execute(
      _toolCallId: string,
      params: PlayStartParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      _signal?.throwIfAborted();
      onUpdate?.(textResult("Starting interactive world..."));
      const playPayload = options.actionPayload?.playStart;
      const store = new PlayStore(projectRoot);
      // The play world is bound 1:1 to the chat session: worldId IS the
      // sessionId. This removes any "which world?" ambiguity, so two play
      // sessions never advance each other's world.
      const worldId = safePlayId(sessionId, sessionId);
      const runId = "main";
      const title = playPayload?.title ?? params.title;
      const premise = playPayload?.premise ?? params.premise;
      const worldContract = playPayload?.worldContract ?? params.worldContract;
      const visualContract = playPayload?.visualContract ?? params.visualContract;
      const initialScene = isUsablePlayInitialScene(playPayload?.initialScene)
        ? playPayload?.initialScene
        : params.initialScene;
      const playLanguage = inferLanguage([title, premise, worldContract, visualContract, initialScene].filter(Boolean).join("\n"));
      const world = await store.createWorld({
        id: worldId,
        title: title.trim(),
        premise: premise?.trim() ?? "",
        worldContract: worldContract?.trim() ?? "",
        visualContract: visualContract?.trim() ?? "",
        mode: playMode ?? params.mode ?? "open",
        language: playLanguage,
      });
      await store.ensureRun(world.id, runId);

      const existingTranscript = await store.readTranscript(world.id, runId);
      const sceneText = (initialScene?.trim() || (world.language === "en"
        ? [`You enter "${world.title}".`, world.premise || "The scene is set. Make your first move."].join("\n")
        : [`你进入「${world.title}」。`, world.premise || "场景已经就位，等待你的第一个动作。"].join("\n"))).trim();
      if (existingTranscript.length === 0) {
        await store.writeProjection(world.id, runId, "projections/scene.md", `${sceneText}\n`);
        await store.saveCurrentState(world.id, runId, {
          turn: 0,
          worldId: world.id,
          runId,
          mode: world.mode,
          premise: world.premise,
          worldContract: world.worldContract,
          visualContract: world.visualContract,
        });
        await store.appendTranscriptTurn(world.id, runId, {
          role: "assistant",
          content: sceneText,
          timestamp: Date.now(),
        });
      }

      const suggestedActions = normalizeSuggestedActions(playPayload?.suggestedActions ?? params.suggestedActions);
      let seed: PlayOpeningSeedResult | null = null;
      let graph;
      if (existingTranscript.length === 0 && pipeline) {
        const db = await openPlayGraphFor(world.id, runId);
        try {
          const ctx = pipeline.createAgentContext("play");
          const runner = options.runnerFactory?.({
            projectRoot,
            worldId: world.id,
            runId,
            ctx,
          }) ?? new PlayRunner({
            projectRoot,
            worldId: world.id,
            runId,
            ctx,
            db,
          });
          seed = await runPipelineWithAbortSignal(
            pipeline,
            _signal,
            () => runner.seedOpening({ sceneText, suggestedActions }),
          );
          _signal?.throwIfAborted();
          graph = db.snapshot();
        } catch {
          _signal?.throwIfAborted();
          // Opening graph seed is a HUD enhancement, not a launch precondition.
          // Starting the world must stay fail-open when a model drifts.
        } finally {
          await closePlayDB(db);
        }
      }

      return textResult(
        sceneText,
        {
          kind: "play_world_started",
          worldId: world.id,
          runId,
          title: world.title,
          mode: world.mode,
          premise: world.premise,
          worldContract: world.worldContract,
          visualContract: world.visualContract,
          sceneText,
          suggestedActions,
          ...(seed ? { seedMutation: seed.mutation } : {}),
          ...(graph ? { graph } : {}),
        },
      );
    },
  };
}

const PlayStepParams = Type.Object({
  input: Type.String({
    description: "The player's next free-form action or chosen option.",
  }),
});

type PlayStepParamsType = Static<typeof PlayStepParams>;

export interface PlayStepToolOptions {
  readonly language?: "zh" | "en";
  readonly runnerFactory?: (input: {
    readonly projectRoot: string;
    readonly worldId: string;
    readonly runId: string;
    readonly ctx: AgentContext;
  }) => { step(input: string): Promise<PlayStepResult> };
}

const PlayReviseParams = Type.Object({
  action: Type.Union([
    Type.Literal("regenerate_last"),
    Type.Literal("edit_last_input"),
    Type.Literal("restore_variant"),
  ], {
    description: "How to revise the latest play turn: regenerate the same player input, edit the previous player input, or restore a saved variant.",
  }),
  input: Type.Optional(Type.String({
    description: "Replacement player input when action=edit_last_input.",
  })),
  turn: Type.Optional(Type.Number({
    description: "Turn number when restoring a saved variant.",
  })),
  variantId: Type.Optional(Type.String({
    description: "Saved variant id when action=restore_variant.",
  })),
});

type PlayReviseParamsType = Static<typeof PlayReviseParams>;

export interface PlayReviseToolOptions {
  readonly language?: "zh" | "en";
  readonly runnerFactory?: (input: {
    readonly projectRoot: string;
    readonly worldId: string;
    readonly runId: string;
    readonly ctx: AgentContext;
  }) => {
    regenerateLastTurn(input?: string): Promise<PlayReplayResult>;
    restoreVariant(input: { readonly turn: number; readonly variantId: string }): Promise<PlayVariantRestoreResult>;
  };
}

const PlayEntityUpdateParam = Type.Object({
  id: Type.Optional(Type.String({
    description: "Existing entity id to update. Use actor_player for the player persona.",
  })),
  label: Type.Optional(Type.String({
    description: "Existing entity label to update when id is unknown.",
  })),
  type: Type.Optional(Type.Union([
    Type.Literal("actor"),
    Type.Literal("location"),
    Type.Literal("item"),
    Type.Literal("evidence"),
    Type.Literal("clue"),
    Type.Literal("claim"),
    Type.Literal("proof_chain"),
    Type.Literal("organization"),
    Type.Literal("rule"),
    Type.Literal("scene"),
    Type.Literal("event"),
  ], { description: "Entity type when creating a missing entity. Usually actor for character/persona edits." })),
  summary: Type.Optional(Type.String({
    description: "Replacement or enriched entity summary, including goals/motives/persona when relevant.",
  })),
  status: Type.Optional(Type.String({
    description: "Natural-language current status. Do not invent numeric meters unless the user asked for them.",
  })),
});

type PlayEntityUpdateParamType = Static<typeof PlayEntityUpdateParam>;

const PlayContractReplacementParam = Type.Object({
  from: Type.String({
    description: "Exact old wording to replace in the existing contract.",
  }),
  to: Type.String({
    description: "New wording that should replace the old wording.",
  }),
});

type PlayContractReplacementParamType = Static<typeof PlayContractReplacementParam>;

const PlayEditParams = Type.Object({
  worldContract: Type.Optional(Type.String({
    description: "Full updated world contract after applying the user's requested rule change. Use when the user edits world rules, time semantics, item semantics, role autonomy, taboos, or costs.",
  })),
  worldContractReplacements: Type.Optional(Type.Array(PlayContractReplacementParam, {
    description: "Exact replacements for existing world-contract wording. Use when the user says to change/replace X into Y; do not append the new rule while leaving the old wording in place.",
  })),
  worldContractAppend: Type.Optional(Type.String({
    description: "A narrow new world-contract addition. Do not use this for replacements such as 'change X to Y'; use worldContractReplacements or full worldContract instead.",
  })),
  visualContract: Type.Optional(Type.String({
    description: "Full updated visual contract after applying the user's requested image/visual-rule change.",
  })),
  visualContractReplacements: Type.Optional(Type.Array(PlayContractReplacementParam, {
    description: "Exact replacements for existing visual-contract wording. Use when the user says to change/replace one visual rule into another.",
  })),
  visualContractAppend: Type.Optional(Type.String({
    description: "A narrow new visual-contract addition. Do not use this for replacements such as 'change X to Y'; use visualContractReplacements or full visualContract instead.",
  })),
  premise: Type.Optional(Type.String({
    description: "Updated world premise only when the user explicitly changes premise/backstory. Do not rewrite premise for ordinary turns.",
  })),
  playerPersona: Type.Optional(Type.String({
    description: "Updated player persona/identity/goals. This updates the reserved actor_player entity.",
  })),
  entityUpdates: Type.Optional(Type.Array(PlayEntityUpdateParam, {
    description: "Character, object, place, or rule-card updates requested by the user. Use for role goals, status, motives, taboos, or known facts.",
  })),
  note: Type.Optional(Type.String({
    description: "Short human-readable note summarizing what changed.",
  })),
});

type PlayEditParamsType = Static<typeof PlayEditParams>;

export function createPlayEditTool(
  projectRoot: string,
  sessionId: string,
  language: "zh" | "en" = "zh",
): AgentTool<typeof PlayEditParams> {
  return {
    name: "play_edit",
    description:
      "Persistently edit the active Skoob Play world card, visual contract, player persona, or entity/role cards without advancing time or narrating a turn. " +
      "Use when the user says to change world rules, visual rules, character goals/persona/status, or long-lived play contracts.",
    label: "Edit Play World",
    parameters: PlayEditParams,
    async execute(
      _toolCallId: string,
      params: PlayEditParamsType,
    ): Promise<AgentToolResult<unknown>> {
      const store = new PlayStore(projectRoot);
      const worldId = safePlayId(sessionId, sessionId);
      const runId = "main";
      const world = await store.loadWorld(worldId);
      if (!world) {
        return textResult(
          language === "en"
            ? "There is no interactive world to edit yet. Start one with play_start first."
            : "还没有可编辑的互动世界。先用 play_start 开一局。",
        );
      }
      const isZh = (world.language ?? "zh") !== "en";

      const patch: Parameters<PlayStore["updateWorld"]>[1] = {};
      const nextWorldContract = mergeContract(
        world.worldContract,
        params.worldContract,
        params.worldContractReplacements,
        params.worldContractAppend,
      );
      const nextVisualContract = mergeContract(
        world.visualContract,
        params.visualContract,
        params.visualContractReplacements,
        params.visualContractAppend,
      );
      if (nextWorldContract !== world.worldContract) patch.worldContract = nextWorldContract;
      if (nextVisualContract !== world.visualContract) patch.visualContract = nextVisualContract;
      const premise = params.premise?.trim();
      if (premise && premise !== world.premise) patch.premise = premise;
      const updatedWorld = Object.keys(patch).length > 0
        ? await store.updateWorld(worldId, patch)
        : world;

      await store.ensureRun(worldId, runId);
      const db = await openPlayGraphFor(worldId, runId);
      let updatedEntities = 0;
      try {
        const playerPersona = params.playerPersona?.trim();
        if (playerPersona) {
          const existingPlayer = db.getEntity("actor_player");
          upsertPlayEditEntity(db, {
            id: "actor_player",
            type: "actor",
            label: existingPlayer?.label ?? (isZh ? "玩家" : "Player"),
            summary: playerPersona,
            status: isZh ? "已更新" : "Updated",
          });
          updatedEntities += 1;
        }
        for (const update of params.entityUpdates ?? []) {
          if (upsertPlayEditEntity(db, update)) updatedEntities += 1;
        }
        const graph = db.snapshot();
        const currentState = await store.loadCurrentState(worldId, runId).catch(() => ({}));
        await store.saveCurrentState(worldId, runId, {
          ...(currentState && typeof currentState === "object" ? currentState as Record<string, unknown> : {}),
          worldContract: updatedWorld.worldContract,
          visualContract: updatedWorld.visualContract,
          premise: updatedWorld.premise,
          graphEditedAt: new Date().toISOString(),
        });
        return textResult(
          params.note?.trim() || (isZh ? "互动世界设定已更新。" : "Interactive world settings updated."),
          {
            kind: "play_world_updated",
            worldId,
            runId,
            world: updatedWorld,
            updatedWorldContract: nextWorldContract !== world.worldContract,
            updatedVisualContract: nextVisualContract !== world.visualContract,
            updatedPremise: Boolean(patch.premise),
            updatedEntities,
            graph,
          },
        );
      } finally {
        await closePlayDB(db);
      }
    },
  };
}

export function createPlayStepTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  sessionId: string,
  options: PlayStepToolOptions = {},
): AgentTool<typeof PlayStepParams> {
  return {
    name: "play_step",
    description:
      "Advance the current Skoob Play world by one player action. " +
      "Use after play_start when the user keeps acting in the interactive scene.",
    label: "Play Step",
    parameters: PlayStepParams,
    async execute(
      _toolCallId: string,
      params: PlayStepParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const input = params.input.trim();
      if (!input) return textResult("Play input is empty.");
      const store = new PlayStore(projectRoot);
      // The play world is bound to this chat session (worldId === sessionId).
      const worldId = safePlayId(sessionId, sessionId);
      const runId = "main";
      const world = await store.loadWorld(worldId);
      if (!world) {
        return textResult(
          options.language === "en"
            ? "There is no interactive world to advance yet. Start one with play_start first."
            : "还没有可推进的互动世界。先用 play_start 开一局。",
        );
      }
      const target = { worldId, runId, world };
      onUpdate?.(textResult(`Advancing "${target.worldId}" / "${target.runId}"...`));
      const ctx = pipeline.createAgentContext("play");
      const runner = options.runnerFactory?.({
        projectRoot,
        worldId: target.worldId,
        runId: target.runId,
        ctx,
      }) ?? new PlayRunner({
        projectRoot,
        worldId: target.worldId,
        runId: target.runId,
        ctx,
      });
      let step: Awaited<ReturnType<typeof runner.step>>;
      try {
        step = await runner.step(input);
      } catch (err) {
        // Never hand a raw tool error to the outer agent — it improvises a fake
        // "service unavailable / reload your save" message. Return a fixed, graceful
        // structured failure so the turn fails honestly and recoverably instead.
        const isZh = (target.world?.language ?? "zh") !== "en";
        return textResult(
          isZh
            ? "（系统刚才卡了一下，这一步没能展开。把你刚才想做的再说一遍，我就接着推进。）"
            : "(The system hiccuped and this step didn't resolve. Say what you just did again and I'll continue.)",
          {
            kind: "play_step_failed",
            worldId: target.worldId,
            runId: target.runId,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      } finally {
        closePlayRunner(runner);
      }

      const db = await openPlayGraphFor(target.worldId, target.runId);
      let graph;
      try {
        graph = db.snapshot();
      } finally {
        await closePlayDB(db);
      }
      const currentState = await store.loadCurrentState(target.worldId, target.runId).catch(() => null);

      return textResult(
        step.sceneText,
        {
          kind: "play_turn_advanced",
          worldId: target.worldId,
          runId: target.runId,
          title: target.world?.title,
          sceneText: step.sceneText,
          suggestedActions: step.suggestedActions,
          action: step.action,
          mutation: step.mutation,
          currentState,
          graph,
        },
      );
    },
  };
}

export function createPlayReviseTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  sessionId: string,
  options: PlayReviseToolOptions = {},
): AgentTool<typeof PlayReviseParams> {
  return {
    name: "play_revise",
    description:
      "Regenerate, edit, or restore the latest Skoob Play turn using saved turn checkpoints. " +
      "Use when the user says to redo the previous turn, try another version, swipe, or replace their last player input.",
    label: "Revise Play Turn",
    parameters: PlayReviseParams,
    async execute(
      _toolCallId: string,
      params: PlayReviseParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const store = new PlayStore(projectRoot);
      const worldId = safePlayId(sessionId, sessionId);
      const runId = "main";
      const world = await store.loadWorld(worldId);
      if (!world) {
        return textResult(
          options.language === "en"
            ? "There is no interactive world to redo yet. Start one with play_start first."
            : "还没有可重做的互动世界。先用 play_start 开一局。",
        );
      }
      const isZh = (world.language ?? "zh") !== "en";
      const ctx = pipeline.createAgentContext("play");
      const runner = options.runnerFactory?.({ projectRoot, worldId, runId, ctx }) ?? new PlayRunner({
        projectRoot,
        worldId,
        runId,
        ctx,
      });

      let replay: PlayReplayResult;
      // finally 关闭 runner 自建的 play.db 连接：句柄不关闭时 Windows 上无法删除数据库文件。
      try {
        if (params.action === "restore_variant") {
          const turn = params.turn;
          const variantId = params.variantId?.trim();
          if (typeof turn !== "number" || !Number.isFinite(turn) || !variantId) {
            return textResult(
              isZh
                ? "恢复版本需要 turn 和 variantId。"
                : "Restoring a variant requires both turn and variantId.",
            );
          }
          onUpdate?.(textResult(`Restoring play variant "${variantId}"...`));
          const restored = await runner.restoreVariant({
            turn: Math.trunc(turn),
            variantId,
          });
          return textResult(
            restored.sceneText || (isZh ? "已切换到指定互动回合版本。" : "Switched to the requested play turn variant."),
            {
              kind: "play_variant_restored",
              worldId,
              runId,
              title: world.title,
              turn: restored.turn,
              variantId: restored.variantId,
              sceneText: restored.sceneText,
            },
          );
        }

        const replacement = params.action === "edit_last_input" ? params.input?.trim() : undefined;
        if (params.action === "edit_last_input" && !replacement) {
          return textResult(
            isZh
              ? "编辑上一条玩家动作需要提供新的 input。"
              : "Editing the previous player action requires a new input.",
          );
        }
        onUpdate?.(textResult(params.action === "edit_last_input" ? "Replaying edited play turn..." : "Regenerating last play turn..."));
        try {
          replay = await runner.regenerateLastTurn(replacement);
        } catch (err) {
          return textResult(
            isZh
              ? "（上一回合暂时不能安全重做。继续输入新的动作，我会从当前状态推进。）"
              : "(The previous turn cannot be safely regenerated yet. Enter a new action and I will continue from the current state.)",
            {
              kind: "play_revise_failed",
              worldId,
              runId,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      } finally {
        closePlayRunner(runner);
      }

      const db = await openPlayGraphFor(worldId, runId);
      let graph;
      try {
        graph = db.snapshot();
      } finally {
        await closePlayDB(db);
      }
      const currentState = await store.loadCurrentState(worldId, runId).catch(() => null);

      return textResult(
        replay.sceneText,
        {
          kind: "play_turn_revised",
          worldId,
          runId,
          title: world.title,
          sceneText: replay.sceneText,
          suggestedActions: replay.suggestedActions,
          action: replay.action,
          mutation: replay.mutation,
          replayedInput: replay.replayedInput,
          previousVariantId: replay.previousVariantId,
          variantId: replay.variantId,
          currentState,
          graph,
        },
      );
    },
  };
}

function mergeContract(
  existing: string,
  replacement: string | undefined,
  replacements: PlayContractReplacementParamType[] | undefined,
  addition: string | undefined,
): string {
  const next = replacement?.trim();
  if (next) return next;
  let current = existing;
  for (const patch of replacements ?? []) {
    const from = patch.from.trim();
    const to = patch.to.trim();
    if (!from || !to || !current.includes(from)) continue;
    current = current.split(from).join(to);
  }
  const add = addition?.trim();
  if (!add) return current;
  if (current.includes(add)) return current;
  return current.trim() ? `${current.trim()}\n- ${add}` : add;
}

function upsertPlayEditEntity(db: PlayGraphDB, update: PlayEntityUpdateParamType): boolean {
  const summary = update.summary?.trim();
  const status = update.status?.trim();
  const label = update.label?.trim();
  const entityId = resolvePlayEditEntityId(db, update);
  if (!entityId && !label) return false;
  const existing = entityId ? db.getEntity(entityId) : null;
  const id = entityId || playEditEntityId(update.type ?? "actor", label!);
  db.upsertEntity({
    id,
    type: update.type ?? existing?.type ?? "actor",
    label: label || existing?.label || id,
    summary: summary ?? existing?.summary ?? "",
    status: status ?? existing?.status ?? "",
    createdEventId: existing?.createdEventId ?? "manual-edit",
    updatedEventId: "manual-edit",
  });
  return true;
}

function resolvePlayEditEntityId(db: PlayGraphDB, update: PlayEntityUpdateParamType): string | undefined {
  const id = update.id?.trim();
  if (id) return id;
  const label = update.label?.trim();
  if (!label) return undefined;
  const snapshot = db.snapshot();
  const match = snapshot.entities.find((entity) => entity.label === label || entity.id === label);
  return match?.id;
}

function playEditEntityId(type: string, label: string): string {
  const ascii = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return `${type}_${ascii || Date.now().toString(36)}`;
}

// ---------------------------------------------------------------------------
// 5. Deterministic writing tools
// ---------------------------------------------------------------------------

const WriteTruthFileParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Book ID. Omit to use the active book." })),
  fileName: Type.String({ description: "Truth file path under story/. Only non-step files: roles/major/<name>.md, roles/minor/<name>.md, current_focus.md, author_intent.md. Step outputs (outline/story_frame.md, book_rules.md, synopsis.md, outline/volume_map.md, outline/cycle_plan.md, chapters/*) are rejected — regenerate those steps instead." }),
  content: Type.String({ description: "Full replacement content for the truth file." }),
});

export function createWriteTruthFileTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof WriteTruthFileParams> {
  const tools = createDeterministicInteractionTools(pipeline, projectRoot);
  return {
    name: "write_truth_file",
    description: "Replace an auxiliary truth file (role cards, current_focus, author_intent) using deterministic project tools. Never replaces pipeline step outputs: worldview/synopsis/outline/cycle-plan/chapter files are owned by pipeline steps — regenerate the step (novel_pipeline_regenerate) so the new output replaces the old everywhere the user can see.",
    label: "Write Truth File",
    parameters: WriteTruthFileParams,
    async execute(_toolCallId, params): Promise<AgentToolResult<undefined>> {
      try {
        const bookId = resolveToolBookId("write_truth_file", params.bookId, activeBookId);
        const fileName = assertSafeTruthFileName(params.fileName);
        await assertTruthFileWritable(bookId, fileName);
        await tools.writeTruthFile(bookId, fileName, params.content);
        return textResult(`Updated "${fileName}" for "${bookId}".`);
      } catch (err: any) {
        throw new Error(`write_truth_file failed: ${err?.message ?? String(err)}`);
      }
    },
  };
}

const RenameEntityParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Book ID. Omit to use the active book." })),
  oldValue: Type.String({ description: "Current entity name." }),
  newValue: Type.String({ description: "New entity name." }),
});

export function createRenameEntityTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof RenameEntityParams> {
  const tools = createDeterministicInteractionTools(pipeline, projectRoot);
  return {
    name: "rename_entity",
    description: "Rename an entity across truth files and chapters using deterministic edit control.",
    label: "Rename Entity",
    parameters: RenameEntityParams,
    async execute(_toolCallId, params): Promise<AgentToolResult<undefined>> {
      const bookId = resolveToolBookId("rename_entity", params.bookId, activeBookId);
      const result = await tools.renameEntity(bookId, params.oldValue, params.newValue) as {
        readonly __interaction?: { readonly responseText?: string };
      };
      const summary = result.__interaction?.responseText ?? `Renamed "${params.oldValue}" to "${params.newValue}" in "${bookId}".`;
      return textResult(summary);
    },
  };
}

const PatchChapterTextParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Book ID. Omit to use the active book." })),
  chapterNumber: Type.Number({ description: "Chapter number to patch." }),
  targetText: Type.String({ description: "Exact text to replace." }),
  replacementText: Type.String({ description: "Replacement text." }),
});

export function createPatchChapterTextTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof PatchChapterTextParams> {
  const tools = createDeterministicInteractionTools(pipeline, projectRoot);
  return {
    name: "patch_chapter_text",
    description: "Apply a deterministic local text patch to a chapter and mark it for review.",
    label: "Patch Chapter",
    parameters: PatchChapterTextParams,
    async execute(_toolCallId, params): Promise<AgentToolResult<undefined>> {
      const bookId = resolveToolBookId("patch_chapter_text", params.bookId, activeBookId);
      const result = await tools.patchChapterText(
        bookId,
        params.chapterNumber,
        params.targetText,
        params.replacementText,
      ) as {
        readonly __interaction?: { readonly responseText?: string };
      };
      const summary = result.__interaction?.responseText ?? `Patched chapter ${params.chapterNumber} for "${bookId}".`;
      return textResult(summary);
    },
  };
}

const ReplaceChapterTextParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Book ID. Omit to use the active book." })),
  chapterNumber: Type.Number({ description: "Chapter number to replace." }),
  fullText: Type.String({ description: "The complete replacement chapter markdown/text supplied by the user." }),
});

export function createReplaceChapterTextTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof ReplaceChapterTextParams> {
  const tools = createDeterministicInteractionTools(pipeline, projectRoot);
  return {
    name: "replace_chapter_text",
    description:
      "Replace a whole existing chapter with user-supplied full chapter text and mark it for review. " +
      "Use only when the user provides the complete replacement chapter; model-generated rewrites go through the chapter's regenerate flow, not this tool.",
    label: "Replace Chapter",
    parameters: ReplaceChapterTextParams,
    async execute(_toolCallId, params): Promise<AgentToolResult<undefined>> {
      const bookId = resolveToolBookId("replace_chapter_text", params.bookId, activeBookId);
      const result = await tools.replaceChapterText(
        bookId,
        params.chapterNumber,
        params.fullText,
      ) as {
        readonly __interaction?: { readonly responseText?: string };
      };
      const summary = result.__interaction?.responseText ?? `Replaced chapter ${params.chapterNumber} for "${bookId}".`;
      return textResult(summary);
    },
  };
}

const ListChaptersParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Book ID. Omit to use the active book." })),
});

export function createListChaptersTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof ListChaptersParams> {
  const tools = createDeterministicInteractionTools(pipeline, projectRoot);
  return {
    name: "list_chapters",
    description:
      "列全书章节目录：每章的编号、标题、状态与实际字数。" +
      "用户提到字数太长/太短/浓缩/扩写，或要核对写作进度时，先用这个工具核实，再决定重写方案。",
    label: "Chapter List",
    parameters: ListChaptersParams,
    async execute(_toolCallId, params): Promise<AgentToolResult<undefined>> {
      const bookId = resolveToolBookId("list_chapters", params.bookId, activeBookId);
      const result = await tools.listChapters?.(bookId) as {
        readonly __interaction?: { readonly responseText?: string; readonly details?: { chapters?: ReadonlyArray<{ number: number; title: string; status: string; wordCount: number }> } };
      };
      const chapters = result.__interaction?.details?.chapters ?? [];
      const lines = chapters.map(c => `第${c.number}章《${c.title}》${c.wordCount}字 [${c.status}]`);
      return textResult(lines.length ? lines.join("\n") : (result.__interaction?.responseText ?? "这本书还没有章节。"));
    },
  };
}

const ReadChapterParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Book ID. Omit to use the active book." })),
  chapterNumber: Type.Number({ description: "Chapter number to read." }),
});

export function createReadChapterTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof ReadChapterParams> {
  const tools = createDeterministicInteractionTools(pipeline, projectRoot);
  return {
    name: "read_chapter",
    description:
      "读某一章的完整正文与实际字数。用户要求浓缩/扩写/修改某章，或要核对原文时，改写前必须先用它读原文；" +
      "改写用 replace_chapter_text 落盘。",
    label: "Read Chapter",
    parameters: ReadChapterParams,
    async execute(_toolCallId, params): Promise<AgentToolResult<undefined>> {
      const bookId = resolveToolBookId("read_chapter", params.bookId, activeBookId);
      const result = await tools.readChapter?.(bookId, params.chapterNumber) as {
        readonly __interaction?: { readonly responseText?: string; readonly details?: { title?: string; wordCount?: number; content?: string } };
      };
      const details = result.__interaction?.details;
      if (!details?.content) return textResult(result.__interaction?.responseText ?? `第 ${params.chapterNumber} 章不存在。`);
      return textResult(`第 ${params.chapterNumber} 章《${details.title ?? ""}》（${details.wordCount ?? details.content.length} 字）\n\n${details.content}`);
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Read Tool
// ---------------------------------------------------------------------------

const ReadParams = Type.Object({
  path: Type.String({ description: "File path relative to books/, or an absolute path when system path reading is enabled." }),
  offset: Type.Optional(Type.Number({
    description: "Character offset to start reading from (for paging through large files). Default 0.",
  })),
});

/** read 结果上限（审计 P1-A：工具结果零截断 → 每步重发全量文件）。≈10k tokens。 */
const READ_TOOL_MAX_CHARS = 30_000;

export interface ReadToolOptions {
  readonly allowSystemPaths?: boolean;
  /** 当前书：路径写成书内相对（story/…、chapters/…）时按它补全，不让模型猜目录层级。 */
  readonly activeBookId?: string | null;
}

function resolveReadPath(booksRoot: string, requestedPath: string, options: ReadToolOptions): string {
  if (options.allowSystemPaths && isAbsolute(requestedPath)) {
    return resolve(requestedPath);
  }
  return safeBooksPath(booksRoot, requestedPath);
}

export function createReadTool(
  projectRoot: string,
  options: ReadToolOptions = {},
): AgentTool<typeof ReadParams> {
  const booksRoot = join(projectRoot, "books");
  const bookFs = createBookFs(booksRoot);
  const description = options.allowSystemPaths
    ? "Read a file. Relative paths resolve under books/ or the active book (story/…, chapters/… work); absolute paths read from the system filesystem."
    : "Read a file of the active book. Paths like story/outline/volume_map.md or chapters/0001_….md work; <bookId>/… also works.";

  return {
    name: "read",
    description,
    label: "Read File",
    parameters: ReadParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof ReadParams>,
    ): Promise<AgentToolResult<undefined>> {
      // 路径容错：原样 → 当前书下 → 当前书 story/ 下（grep 返回的就是书内相对路径）。
      const raw = params.path.trim().replace(/^\/?books\//u, "");
      const book = options.activeBookId?.trim();
      const candidates = [...new Set([
        raw,
        ...(book && !raw.startsWith(`${book}/`) && !isAbsolute(raw) ? [`${book}/${raw}`, `${book}/story/${raw.replace(/^story\//u, "")}`] : []),
      ])];
      let lastError = "";
      const offset = Number.isFinite(params.offset) && params.offset! > 0 ? Math.floor(params.offset!) : 0;
      for (const candidate of candidates) {
        try {
          const filePath = resolveReadPath(booksRoot, candidate, options);
          const full = await bookFs.readFile(filePath, "utf-8");
          const window = full.slice(offset);
          if (window.length <= READ_TOOL_MAX_CHARS) {
            return textResult(offset > 0 ? `[从字符 ${offset} 起读取]\n${window}` : window);
          }
          const nextOffset = offset + READ_TOOL_MAX_CHARS;
          return textResult(
            `${window.slice(0, READ_TOOL_MAX_CHARS)}\n\n` +
            `[文件共 ${full.length.toLocaleString()} 字符，本次返回 ${READ_TOOL_MAX_CHARS.toLocaleString()} 字符（从字符 ${offset} 起），已截断。` +
            `需要后续内容时用 offset=${nextOffset} 再调一次 read。]`,
          );
        } catch (err: any) {
          lastError = err?.message ?? String(err);
        }
      }
      return textResult(`没有找到「${params.path}」（试过：${candidates.join("、")}）。可以先用 ls 或 grep 看实际路径。${lastError ? `\n最后一次错误：${lastError}` : ""}`);
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Grep Tool
// ---------------------------------------------------------------------------

const GrepParams = Type.Object({
  bookId: Type.String({ description: "Book ID to search within" }),
  pattern: Type.String({ description: "Search pattern (plain text or regex)" }),
});

export function createGrepTool(projectRoot: string): AgentTool<typeof GrepParams> {
  const booksRoot = join(projectRoot, "books");
  const bookFs = createBookFs(booksRoot);

  return {
    name: "grep",
    description:
      "Search for a text pattern across a book's story/ and chapters/ directories. Returns matching lines.",
    label: "Search",
    parameters: GrepParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof GrepParams>,
    ): Promise<AgentToolResult<undefined>> {
      try {
        const bookDir = safeBooksPath(booksRoot, params.bookId);
        const regex = new RegExp(params.pattern, "gi");
        const results: string[] = [];

        async function searchDir(dir: string, prefix: string) {
          let entries: string[];
          try {
            entries = await bookFs.readdir(dir);
          } catch {
            return; // directory doesn't exist
          }
          for (const entry of entries) {
            const fullPath = join(dir, entry);
            const entryStat = await bookFs.stat(fullPath);
            if (entryStat.isDirectory()) {
              await searchDir(fullPath, `${prefix}${entry}/`);
            } else if (entry.endsWith(".md") || entry.endsWith(".txt") || entry.endsWith(".json")) {
              const content = await bookFs.readFile(fullPath, "utf-8");
              const lines = content.split("\n");
              for (let i = 0; i < lines.length; i++) {
                if (regex.test(lines[i])) {
                  results.push(`${prefix}${entry}:${i + 1}: ${lines[i]}`);
                  regex.lastIndex = 0; // reset for next test
                }
              }
            }
          }
        }

        await Promise.all([
          searchDir(join(bookDir, "story"), "story/"),
          searchDir(join(bookDir, "chapters"), "chapters/"),
        ]);

        if (results.length === 0) {
          return textResult(`No matches for "${params.pattern}" in book "${params.bookId}".`);
        }

        const truncated = results.length > 100
          ? results.slice(0, 100).join("\n") + `\n\n... [${results.length - 100} more matches]`
          : results.join("\n");

        return textResult(truncated);
      } catch (err: any) {
        throw new Error(`Grep failed: ${err?.message ?? String(err)}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Ls Tool
// ---------------------------------------------------------------------------

const LsParams = Type.Object({
  bookId: Type.String({ description: "Book ID" }),
  subdir: Type.Optional(
    Type.String({ description: "Subdirectory within the book, e.g. 'story', 'chapters', 'story/runtime'" }),
  ),
});

export function createLsTool(projectRoot: string): AgentTool<typeof LsParams> {
  const booksRoot = join(projectRoot, "books");
  const bookFs = createBookFs(booksRoot);

  return {
    name: "ls",
    description: "List files in a book directory. Optionally specify a subdirectory like 'story' or 'chapters'.",
    label: "List Files",
    parameters: LsParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof LsParams>,
    ): Promise<AgentToolResult<undefined>> {
      try {
        const base = safeBooksPath(booksRoot, params.bookId);
        const target = params.subdir ? safeBooksPath(base, params.subdir) : base;

        const entries = await bookFs.readdir(target);
        const details: string[] = [];

        for (const entry of entries) {
          const fullPath = join(target, entry);
          try {
            const entryStat = await bookFs.stat(fullPath);
            const suffix = entryStat.isDirectory() ? "/" : ` (${entryStat.size} bytes)`;
            details.push(`${entry}${suffix}`);
          } catch {
            details.push(entry);
          }
        }

        if (details.length === 0) {
          return textResult(`Directory is empty: ${params.bookId}/${params.subdir ?? ""}`);
        }

        return textResult(details.join("\n"));
      } catch (err: any) {
        throw new Error(`Failed to list "${params.bookId}/${params.subdir ?? ""}": ${err?.message ?? String(err)}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// load_skill_body — two-stage skill injection: optional skills have metadata in the
// system prompt; their full domain guidance is fetched on demand via this tool.
// ---------------------------------------------------------------------------

const LoadSkillBodyParams = Type.Object({
  skill_id: Type.String({
    description: "Asset reference or id of the skill whose guidance is needed.",
  }),
});
type LoadSkillBodyParamsType = Static<typeof LoadSkillBodyParams>;

export interface LoadSkillBodyToolOptions {
  readonly registry: SkillRegistry;
  readonly selectedSkillIds?: ReadonlySet<string>;
  readonly language: "zh" | "en";
}

export function createLoadSkillBodyTool(options: LoadSkillBodyToolOptions): AgentTool<typeof LoadSkillBodyParams> {
  return {
    name: "load_skill_body",
    description:
      "Read a skill package when its guidance is needed for the current task or stage. Prefer the user's selected package over similar built-in alternatives. Do not preload all skills or resources.",
    label: "Load Skill Body",
    parameters: LoadSkillBodyParams,
    async execute(_toolCallId: string, params: LoadSkillBodyParamsType): Promise<AgentToolResult<unknown>> {
      const skillId = params.skill_id.trim();
      const skipped = () => textResult(options.language === "zh"
        ? "这份技能暂不可用，可继续处理任务。" : "This skill is unavailable. Continue with the task.", { status: "skipped" });
      if (!skillId) return skipped();
      const selectedMatches = options.registry.listSkills().filter(skill => skill.id === skillId && skill.assetId && options.selectedSkillIds?.has(`asset:${skill.assetId}`));
      if (selectedMatches.length > 1) return textResult(`同名技能有多份用户选择，请用具体资产引用读取：${selectedMatches.map(skill => `asset:${skill.assetId}`).join("、")}`);
      const reference = selectedMatches.length === 1 ? `asset:${selectedMatches[0]!.assetId}` : skillId;
      let manifest;
      try { manifest = await options.registry.loadSkill(reference); }
      catch (error) {
        if (error instanceof GeneralAgentError && ["SKILL_NOT_FOUND", "SKILL_DISABLED", "SKILL_VERSION_NOT_FOUND", "SKILL_RESOURCE_NOT_FOUND", "SKILL_INTEGRITY"].includes(error.code)) return skipped();
        throw error;
      }
      if (!manifest) {
        // Creation modes use the same package files before and after book creation.
        const instructions = getModeSkill(skillId);
        return instructions ? textResult(instructions, { skillId, instructions, source: "builtin" }) : skipped();
      }
      const body = manifest.body?.trim() ?? "";
      const guidance = body || JSON.stringify({ description: manifest.description, whenToUse: manifest.whenToUse,
        promptPacks: manifest.promptPacks, toolHints: manifest.toolHints, contextNeeds: manifest.contextNeeds });
      const isZh = options.language === "zh";
      const header = isZh
        ? `=== skill://${skillId} 领域规则 ===\n来源: ${manifest.source ?? "builtin"}\n用途: ${manifest.whenToUse ?? "（未说明）"}\n`
        : `=== skill://${skillId} Domain Guidance ===\nSource: ${manifest.source ?? "builtin"}\nWhen to use: ${manifest.whenToUse ?? "(unspecified)"}\n`;
      return textResult(`${header}\n${guidance}${manifest.resources?.length ? `\n\n资源清单（按需读取）：\n${JSON.stringify(manifest.resources)}` : ""}`, { skillId, assetId: manifest.assetId, version: manifest.version, packageHash: manifest.packageHash, instructions: guidance, resources: manifest.resources,
        selected: options.selectedSkillIds?.has(reference) ?? false,
        bodyHash: createHash("sha256").update(body).digest("hex") });
    },
  };
}
