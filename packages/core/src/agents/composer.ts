import { tryParseModelJson } from "../utils/model-json.js";
import { readFile, readdir, mkdir } from "../state/book-fs.js";
import { dirname, join } from "node:path";
import { BaseAgent } from "./base.js";
import type { BookConfig } from "../models/book.js";
import {
  ContextPackageSchema,
  type ChapterTrace,
  type ContextPackage,
  type RuleStack,
} from "../models/input-governance.js";
import type { PlanChapterOutput } from "./planner.js";
import {
  parseChapterSummariesMarkdown,
  retrieveMemorySelection,
} from "../utils/memory-retrieval.js";
import {
  buildGovernedRuleStack,
  buildGovernedTrace,
  isProtectedContextSource,
} from "../utils/context-assembly.js";
import { writeGovernedRuntimeArtifacts } from "../utils/runtime-writer.js";
import { estimateTextTokens, type LLMClient } from "../llm/provider.js";
import {
  availableContextInputTokens,
  deduplicateContextEntries,
  estimateContextEntryTokens,
  partitionContextEntries,
} from "@skoob/memory/context";
import type { ContextCompressionCallback } from "../models/context-compression.js";
import {
  buildSkillContextPlan,
  contextNeedPurpose,
  createSkillRegistry,
  type SkillContextPlan,
} from "../skills/index.js";
import type { TianwangRetrievalResult } from "@skoob/engine-contracts";
// 书内文件走门面：底下是 PG + 对象存储，不落本机盘。
import { bookFs } from "../state/book-fs.js";
import { collectWritingStyleSources } from "../utils/writing-style-context.js";

export type ChapterContextRetriever = (input: {
  readonly query: string;
  readonly task: string;
  readonly maxEvidence: number;
}) => Promise<TianwangRetrievalResult>;

export interface ComposeChapterInput {
  readonly book: BookConfig;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly plan: PlanChapterOutput;
  readonly contextBudget?: ContextBudget;
  readonly compressibleContextCompiler?: CompressibleContextCompiler;
  readonly outlineSectionSelector?: OutlineSectionSelector;
  readonly retriever?: ChapterContextRetriever;
  readonly onContextCompression?: ContextCompressionCallback;
  /**
   * 天衍推演证据(循环卷/角色信念/导演事件渲染块,改造 2)。
   * 编排师把它作为受保护的上下文源并入 context package,让推演产物
   * 参与上下文挑选(受 token 预算压缩,不保证全量注入)。
   */
  readonly tianyanContext?: string;
}

export interface ContextBudget {
  readonly contextWindowTokens: number;
  readonly reservedOutputTokens: number;
}

export interface CompressibleContextCompileRequest {
  readonly chapterNumber: number;
  readonly goal: string;
  readonly language: "zh" | "en";
  readonly maxInputTokens: number;
  readonly protectedEntries: ContextPackage["selectedContext"];
  readonly compressibleEntries: ContextPackage["selectedContext"];
}

export type CompressibleContextCompiler = (request: CompressibleContextCompileRequest) => Promise<string>;

export interface OutlineSectionSelectionRequest {
  readonly fileName: string;
  readonly kind: "story-frame" | "volume-map";
  readonly chapterNumber: number;
  readonly goal: string;
  readonly outlineNode: string;
  readonly language: "zh" | "en";
  readonly candidates: ReadonlyArray<{
    readonly source: string;
    readonly heading: string;
    readonly excerpt: string;
  }>;
}

export type OutlineSectionSelector = (request: OutlineSectionSelectionRequest) => Promise<ReadonlyArray<string>>;

export interface ComposeChapterOutput {
  readonly contextPackage: ContextPackage;
  readonly ruleStack: RuleStack;
  readonly trace: ChapterTrace;
  readonly contextPath: string;
  readonly ruleStackPath: string;
  readonly tracePath: string;
}

export async function composeGovernedChapter(input: ComposeChapterInput): Promise<ComposeChapterOutput> {
  const storyDir = join(input.bookDir, "story");
  const runtimeDir = join(storyDir, "runtime");
  await bookFs.mkdir(runtimeDir, { recursive: true });
  const longformSkill = createSkillRegistry().getSkill("longform-writing");
  const skillContextPlan = buildSkillContextPlan({
    skills: longformSkill ? [longformSkill] : [],
    appliesTo: "composer",
  });

  const selectedContext = await collectSelectedContext(
    storyDir,
    input.plan,
    input.book.language ?? "zh",
    input.outlineSectionSelector,
    skillContextPlan,
    input.retriever,
  );
  // 改造 2:天衍推演证据作为受保护的 context 源并入编排上下文,
  // 让 writer 消费编排师选定的上下文时也能看到推演产物。
  const initialSelected = input.tianyanContext?.trim()
    ? [
        ...selectedContext,
        {
          source: "tianyan/simulation",
          reason: "Tianyan simulation evidence (cycle plan / belief trajectories / director events) for this chapter.",
          excerpt: input.tianyanContext.trim(),
        },
      ]
    : selectedContext;
  const initialContextPackage = ContextPackageSchema.parse({
    chapter: input.chapterNumber,
    selectedContext: deduplicateContextEntries(initialSelected),
  });
  const budgeted = await applyContextBudgetIfNeeded({
    contextPackage: initialContextPackage,
    chapterNumber: input.chapterNumber,
    goal: input.plan.intent.goal,
    language: input.book.language ?? "zh",
    contextBudget: input.contextBudget,
    compiler: input.compressibleContextCompiler,
    onContextCompression: input.onContextCompression,
  });
  const contextPackage = budgeted.contextPackage;

  const ruleStack = buildGovernedRuleStack(input.plan, input.chapterNumber);
  const trace = buildGovernedTrace({
    chapterNumber: input.chapterNumber,
    plan: input.plan,
    contextPackage,
    composerInputs: [input.plan.runtimePath],
    notes: budgeted.notes,
    usedSkills: skillContextPlan.usedSkillIds,
    promptPacks: skillContextPlan.promptPackIds,
    contextNeeds: skillContextPlan.contextNeedIds,
    compression: budgeted.compression,
  });
  const {
    contextPath,
    ruleStackPath,
    tracePath,
  } = await writeGovernedRuntimeArtifacts({
    runtimeDir,
    chapterNumber: input.chapterNumber,
    contextPackage,
    ruleStack,
    trace,
  });

  return {
    contextPackage,
    ruleStack,
    trace,
    contextPath,
    ruleStackPath,
    tracePath,
  };
}

async function applyContextBudgetIfNeeded(params: {
  readonly contextPackage: ContextPackage;
  readonly chapterNumber: number;
  readonly goal: string;
  readonly language: "zh" | "en";
  readonly contextBudget?: ContextBudget;
  readonly compiler?: CompressibleContextCompiler;
  readonly onContextCompression?: ContextCompressionCallback;
}): Promise<{
  readonly contextPackage: ContextPackage;
  readonly notes: string[];
  readonly compression?: ChapterTrace["compression"];
}> {
  const budget = params.contextBudget;
  const availableInputTokens = availableContextInputTokens(budget);
  if (availableInputTokens === undefined) {
    return { contextPackage: params.contextPackage, notes: [] };
  }

  // Optional recalled hints must not create an extra paid compilation or make
  // an otherwise valid chapter request exceed its existing context budget.
  let remainingTokens = Math.max(0, availableInputTokens - estimateContextEntryTokens(
    params.contextPackage.selectedContext.filter(entry => !entry.source.startsWith("memory:")),
    estimateTextTokens,
  ));
  const selectedContext = params.contextPackage.selectedContext.filter(entry => {
    if (!entry.source.startsWith("memory:")) return true;
    const tokens = estimateContextEntryTokens([entry], estimateTextTokens);
    if (tokens > remainingTokens) return false;
    remainingTokens -= tokens;
    return true;
  });
  const contextPackage = { ...params.contextPackage, selectedContext };
  const notes = selectedContext.length < params.contextPackage.selectedContext.length
    ? ["optional-memory-omitted-for-budget"] : [];
  const partition = partitionContextEntries({
    entries: selectedContext,
    availableInputTokens,
    isProtected: entry => isProtectedContextSource(entry.source),
    estimateTokens: entries => estimateContextEntryTokens(entries, estimateTextTokens),
  });
  const { totalTokens, protectedTokens, protectedEntries, compressibleEntries } = partition;
  if (totalTokens <= partition.availableInputTokens) {
    return { contextPackage, notes };
  }

  if (protectedTokens > partition.availableInputTokens) {
    params.onContextCompression?.({
      category: "story_context",
      phase: "error",
      message: "Protected context exceeds available input budget.",
      protectedTokens,
      compressibleTokens: totalTokens - protectedTokens,
      budgetTokens: partition.availableInputTokens,
      sources: protectedEntries.map((entry) => entry.source),
    });
    throw new Error(
      `Protected context exceeds available input budget (${protectedTokens}/${partition.availableInputTokens} tokens). ` +
      "Skoob will not compress protected author intent, current focus, hard state, or active hook evidence.",
    );
  }
  if (compressibleEntries.length === 0) {
    return { contextPackage, notes: [...notes, "context-over-budget-no-compressible-entries"] };
  }
  if (!params.compiler) {
    params.onContextCompression?.({
      category: "story_context",
      phase: "error",
      message: "Context exceeds available input budget but no compiler was provided.",
      protectedTokens,
      compressibleTokens: partition.compressibleTokens,
      budgetTokens: partition.availableInputTokens,
      sources: compressibleEntries.map((entry) => entry.source),
    });
    throw new Error(
      `Context exceeds available input budget (${totalTokens}/${partition.availableInputTokens} tokens), ` +
      "but no compressible context compiler was provided.",
    );
  }

  const compileBudget = Math.max(1, partition.availableInputTokens - protectedTokens);
  const compressibleTokens = partition.compressibleTokens;
  params.onContextCompression?.({
    category: "story_context",
    phase: "start",
    protectedTokens,
    compressibleTokens,
    budgetTokens: compileBudget,
    sources: compressibleEntries.map((entry) => entry.source),
  });
  let compiled: string;
  try {
    compiled = (await params.compiler({
      chapterNumber: params.chapterNumber,
      goal: params.goal,
      language: params.language,
      maxInputTokens: compileBudget,
      protectedEntries,
      compressibleEntries,
    })).trim();
  } catch (error) {
    params.onContextCompression?.({
      category: "story_context",
      phase: "error",
      message: error instanceof Error ? error.message : String(error),
      protectedTokens,
      compressibleTokens,
      budgetTokens: compileBudget,
      sources: compressibleEntries.map((entry) => entry.source),
    });
    throw error;
  }
  if (!compiled) {
    params.onContextCompression?.({
      category: "story_context",
      phase: "error",
      message: "Compressible context compiler returned empty output.",
      protectedTokens,
      compressibleTokens,
      budgetTokens: compileBudget,
      sources: compressibleEntries.map((entry) => entry.source),
    });
    throw new Error("Compressible context compiler returned empty output.");
  }
  params.onContextCompression?.({
    category: "story_context",
    phase: "end",
    protectedTokens,
    compressibleTokens,
    budgetTokens: compileBudget,
    sources: compressibleEntries.map((entry) => entry.source),
  });

  return {
    contextPackage: ContextPackageSchema.parse({
      chapter: params.contextPackage.chapter,
      selectedContext: [
        ...protectedEntries,
        {
          source: "runtime/compiled-compressible-context",
          reason: "Semantic compilation of lower-priority context after protected context exceeded the input budget.",
          excerpt: compiled,
        },
      ],
    }),
    notes: [...notes, "compiled-compressible-context"],
    compression: {
      compiledSource: "runtime/compiled-compressible-context",
      protectedSources: protectedEntries.map((entry) => entry.source),
      compressedSources: compressibleEntries.map((entry) => entry.source),
      protectedTokens,
      compressibleTokens,
      budgetTokens: compileBudget,
    },
  };
}

function renderContextEntries(entries: ContextPackage["selectedContext"]): string {
  return entries.map((entry) =>
    [
      `### ${entry.source}`,
      `Reason: ${entry.reason}`,
      entry.excerpt ? entry.excerpt : "(no excerpt)",
    ].join("\n"),
  ).join("\n\n");
}

function parseSelectedSources(raw: string): string[] {
  // 统一的模型 JSON 解析（思考块、围栏、前后说明、窄修复）；解析不了按「未选」处理。
  const parsed = tryParseModelJson(raw);
  if (!parsed || typeof parsed !== "object") return [];
  const values = (parsed as { selectedSources?: unknown }).selectedSources;
  if (!Array.isArray(values)) return [];
  return values.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

export class ComposerAgent extends BaseAgent {
  get name(): string {
    return "composer";
  }

  async composeChapter(input: ComposeChapterInput): Promise<ComposeChapterOutput> {
    const contextBudget = input.contextBudget ?? contextBudgetFromClient(this.ctx.client);
    return composeGovernedChapter({
      ...input,
      contextBudget,
      compressibleContextCompiler: input.compressibleContextCompiler
        ?? (contextBudget ? (request) => this.compileCompressibleContext(request) : undefined),
      outlineSectionSelector: input.outlineSectionSelector ?? ((request) => this.selectOutlineSections(request)),
    });
  }

  async selectOutlineSections(request: OutlineSectionSelectionRequest): Promise<ReadonlyArray<string>> {
    if (request.candidates.length <= 1) {
      return request.candidates.map((candidate) => candidate.source);
    }
    const isEn = request.language === "en";
    const candidates = request.candidates.map((candidate, index) => [
      `#${index + 1} ${candidate.source}`,
      `heading: ${candidate.heading}`,
      candidate.excerpt,
    ].join("\n")).join("\n\n");
    const system = isEn
      ? [
          "You are Skoob's semantic outline-section selector.",
          "Select only the outline sections needed for the current chapter. Prefer semantic relevance over keyword overlap.",
          "Return strict JSON only: {\"selectedSources\":[\"...\"]}. Use exact source ids from the candidates. If uncertain, include the safest relevant anchors rather than inventing ids.",
        ].join("\n")
      : [
          "你是 Skoob 的语义大纲选段器。",
          "只选择当前章节真正需要的大纲段落。按语义相关性判断，不要按关键词重合机械选择。",
          "只返回严格 JSON：{\"selectedSources\":[\"...\"]}。必须使用候选里的精确 source id；不确定时选最安全的相关锚点，不要编造 id。",
        ].join("\n");
    const user = isEn
      ? [
          `File: ${request.fileName}`,
          `Chapter: ${request.chapterNumber}`,
          `Goal: ${request.goal}`,
          `Outline node: ${request.outlineNode}`,
          "",
          "Candidates:",
          candidates,
        ].join("\n")
      : [
          `文件：${request.fileName}`,
          `章节：第${request.chapterNumber}章`,
          `目标：${request.goal}`,
          `大纲节点：${request.outlineNode}`,
          "",
          "候选段落：",
          candidates,
        ].join("\n");
    const response = await this.chat([
      { role: "system", content: system },
      { role: "user", content: user },
    ], {
      temperature: 0.1,

    });
    const allowed = new Set(request.candidates.map((candidate) => candidate.source));
    return parseSelectedSources(response.content).filter((source) => allowed.has(source));
  }

  async compileCompressibleContext(request: CompressibleContextCompileRequest): Promise<string> {
    const isEn = request.language === "en";
    const protectedBlock = renderContextEntries(request.protectedEntries);
    const compressibleBlock = renderContextEntries(request.compressibleEntries);
    const system = isEn
      ? [
          "You are Skoob's semantic context compiler.",
          "Only compile the COMPRESSIBLE CONTEXT. The PROTECTED CONTEXT is binding reference material and must not be rewritten, summarized as a substitute, or weakened.",
          "Output concise Markdown with source pointers. Preserve names, unresolved promises, evidence, timing, and constraints that may affect the next chapter. Drop low-relevance noise.",
        ].join("\n")
      : [
          "你是 Skoob 的语义上下文编译器。",
          "只能编译【可压缩上下文】。【受保护上下文】是绑定参照，不得改写、不得替代总结、不得削弱。",
          "输出简洁 Markdown，保留来源指针。保留会影响下一章的人名、未兑现承诺、证据、时间点和约束，丢弃低相关噪声。",
        ].join("\n");
    const user = isEn
      ? [
          `Chapter: ${request.chapterNumber}`,
          `Goal: ${request.goal}`,
          `Target budget for compiled context: <= ${request.maxInputTokens} estimated input tokens`,
          "",
          "## Protected Context (reference only, do not compile)",
          protectedBlock || "(none)",
          "",
          "## Compressible Context (compile this)",
          compressibleBlock || "(none)",
        ].join("\n")
      : [
          `章节：第${request.chapterNumber}章`,
          `目标：${request.goal}`,
          `压缩后目标预算：不超过 ${request.maxInputTokens} 估算输入 tokens`,
          "",
          "## 受保护上下文（只作为参照，不要编译它）",
          protectedBlock || "（无）",
          "",
          "## 可压缩上下文（只编译这一部分）",
          compressibleBlock || "（无）",
        ].join("\n");

    const response = await this.chat([
      { role: "system", content: system },
      { role: "user", content: user },
    ], {
      temperature: 0.2,
    });
    return response.content.trim();
  }
}

export function contextBudgetFromClient(client: LLMClient): ContextBudget | undefined {
  const contextWindowTokens = client._piModel?.contextWindow;
  if (!Number.isFinite(contextWindowTokens) || !contextWindowTokens || contextWindowTokens <= 0) {
    return undefined;
  }
  return {
    contextWindowTokens,
    reservedOutputTokens: Math.max(0, client.defaults.maxTokens),
  };
}

async function collectSelectedContext(
  storyDir: string,
  plan: PlanChapterOutput,
  language: "zh" | "en",
  outlineSectionSelector?: OutlineSectionSelector,
  skillContextPlan?: SkillContextPlan,
  retriever?: ChapterContextRetriever,
): Promise<ContextPackage["selectedContext"]> {
    const retrievalHints = deriveRetrievalHints(plan);
    const memoBodyExcerpt = plan.memo.body.trim();
    const chapterMemoEntry = memoBodyExcerpt.length > 0
      ? [{
          source: "runtime/chapter_memo",
          reason: skillReason(
            skillContextPlan,
            "chapter-memo",
            "Carry the planner's chapter memo into governed writing.",
          ),
          excerpt: [
            `goal=${plan.memo.goal}`,
            plan.memo.isGoldenOpening ? "golden-opening=true" : undefined,
            memoBodyExcerpt,
          ].filter(Boolean).join(" | "),
        }]
      : [{
          source: "runtime/chapter_memo",
          reason: skillReason(
            skillContextPlan,
            "chapter-memo",
            "Carry the planner's chapter memo into governed writing.",
          ),
          excerpt: `goal=${plan.memo.goal}`,
        }];

    const entries = await Promise.all([
      maybeContextSource(
        storyDir,
        "current_focus.md",
        skillReason(skillContextPlan, "current-focus", "Current task focus for this chapter."),
      ),
      maybeContextSource(
        storyDir,
        "author_intent.md",
        skillReason(
          skillContextPlan,
          "author-intent",
          "User's long-term authorial intent and direction — binding, overrides model defaults.",
        ),
      ),
      maybeContextSource(
        storyDir,
        "audit_drift.md",
        "Carry forward audit drift guidance from the previous chapter without polluting hard state facts.",
      ),
      maybeContextSource(
        storyDir,
        "current_state.md",
        "Preserve hard state facts referenced by the active chapter brief or hard constraints.",
      ),
    ]);
    const outlineEntries = [
      ...await maybeOutlineSectionSources(
        storyDir,
        "outline/story_frame.md",
      skillReason(
        skillContextPlan,
        "story-frame",
        "Preserve canon constraints referenced by the active chapter brief or hard constraints.",
      ),
      plan,
      "story-frame",
      language,
      outlineSectionSelector,
    ),
      ...await maybeOutlineSectionSources(
        storyDir,
        "outline/volume_map.md",
      skillReason(
        skillContextPlan,
        "volume-map",
        "Anchor the default planning node for this chapter.",
      ),
      plan,
      "volume-map",
      language,
      outlineSectionSelector,
    ),
    ];
    const canonEntries = await Promise.all([
      maybeContextSource(
        storyDir,
        "parent_canon.md",
        "Preserve parent canon constraints for governed continuation or fanfic writing.",
      ),
      maybeContextSource(
        storyDir,
        "fanfic_canon.md",
        "Preserve extracted fanfic canon constraints for governed writing.",
      ),
    ]);
    const trailEntries = await buildRecentChapterTrailEntries(storyDir, plan.intent.chapter);

    const memorySelection = await retrieveMemorySelection({
      bookDir: dirname(storyDir),
      chapterNumber: plan.intent.chapter,
      goal: plan.intent.goal,
      outlineNode: plan.intent.outlineNode,
      mustKeep: retrievalHints,
    });
    const hookDebtEntries = await buildHookDebtEntries(
      storyDir,
      plan,
      memorySelection.activeHooks,
      language,
    );

    const summaryEntries = memorySelection.summaries.map((summary) => ({
      source: `story/chapter_summaries.md#${summary.chapter}`,
      reason: skillReason(
        skillContextPlan,
        "episodic-memory",
        "Relevant episodic memory retrieved for the current chapter goal.",
      ),
      excerpt: [summary.title, summary.events, summary.stateChanges, summary.hookActivity]
        .filter(Boolean)
        .join(" | "),
    }));
    const factEntries = memorySelection.facts.map((fact) => ({
      source: `story/current_state.md#${toFactAnchor(fact.predicate)}`,
      reason: skillReason(
        skillContextPlan,
        "episodic-memory",
        "Relevant current-state fact retrieved for the current chapter goal.",
      ),
      excerpt: `${fact.predicate} | ${fact.object}`,
    }));
    const hookEntries = memorySelection.hooks.map((hook) => ({
      source: `story/pending_hooks.md#${hook.hookId}`,
      reason: skillReason(
        skillContextPlan,
        "active-hooks",
        "Carry forward unresolved hooks that match the chapter focus.",
      ),
      excerpt: [hook.type, hook.status, hook.expectedPayoff, hook.payoffTiming, hook.notes]
        .filter(Boolean)
        .join(" | "),
    }));
    const volumeSummaryEntries = memorySelection.volumeSummaries.map((summary) => ({
      source: `story/volume_summaries.md#${summary.anchor}`,
      reason: [
        skillReason(
          skillContextPlan,
          "episodic-memory",
          "Carry forward long-span arc memory compressed from earlier volumes.",
        ),
        summary.scope === "historical"
          ? language === "en"
            ? "Historical arc summary; it describes events before this chapter."
            : "历史主线摘要，描述本章之前发生的事件。"
          : summary.chapterRange
            ? language === "en"
              ? `Planning reference only for a later or overlapping range (Chapter ${summary.chapterRange.from}-${summary.chapterRange.through}); do not treat it as a fact for this chapter.`
              : `仅作为后续或跨章规划参考（第${summary.chapterRange.from}-${summary.chapterRange.through}章），不要视为本章既成事实。`
            : language === "en"
              ? "Planning reference only with an unbounded chapter range; do not treat it as a fact for this chapter."
              : "仅作为未标明章节范围的规划参考，不要视为本章既成事实。",
      ].join(" "),
      excerpt: `${summary.heading} | ${summary.content}`,
    }));
    const derivedMemoryEntries = (memorySelection.derived ?? []).map((item) => ({
      source: `memory:${item.revisionId}`,
      reason: "Accepted derived memory hint; verify its cited evidence against story sources before treating it as canon.",
      excerpt: [
        `[derived memory; not canonical] ${item.kind} / ${item.logicalKey} / sha256=${item.contentHash}`,
        item.brief,
        ...item.evidence.map((evidence) => evidence.type === "source"
          ? `Evidence: ${evidence.sourceRef}@${evidence.revisionId} sha256=${evidence.contentHash}`
          : `Evidence: memory ${evidence.logicalKey}@${evidence.revisionId}`),
        item.evidenceNextOffset !== null ? `More evidence references available (${item.evidenceCount} total).` : "",
      ].filter(Boolean).join("\n"),
    }));
    const retrievalEntries = await buildRetrievalEntries(retriever, plan);
    const styleEntries = await collectWritingStyleSources(dirname(storyDir), language);

    return [
      ...chapterMemoEntry,
      ...entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null),
      ...outlineEntries,
      ...styleEntries,
      ...canonEntries.filter((entry): entry is NonNullable<typeof entry> => entry !== null),
      ...trailEntries,
      ...hookDebtEntries,
      ...factEntries,
      ...derivedMemoryEntries,
      ...summaryEntries,
      ...volumeSummaryEntries,
      ...hookEntries,
      ...retrievalEntries,
    ];
}

async function buildRetrievalEntries(
  retriever: ChapterContextRetriever | undefined,
  plan: PlanChapterOutput,
): Promise<ContextPackage["selectedContext"]> {
  if (!retriever) return [];
  const query = [plan.intent.goal, plan.intent.outlineNode, ...plan.memo.threadRefs]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(" | ");
  if (!query) return [];
  try {
    const result = await retriever({ query, task: plan.intent.goal, maxEvidence: 8 });
    if (result.status === "stale") {
      return [{
        source: "novel-index/stale",
        reason: "Novel index evidence was stale; writing continues with existing governed context only.",
        excerpt: result.staleNodeIds.join(", "),
      }];
    }
    return result.evidence.map((evidence) => ({
      source: `novel-index/${evidence.nodeId}`,
      reason: evidence.reason,
      excerpt: evidence.text,
    }));
  } catch (error) {
    // 失败是低频瞬态（嵌入/图库抖动），写继续不受影响；留一行进轮转容器日志
    // （10m×3 自动删，不落盘不进对象存储）方便事后统计失败率。
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[composer] 本书前情自检索失败（降级继续，第${plan.memo.chapter}章）：${message}`);
    return [{
      source: "novel-index/unavailable",
      reason: "Novel index was unavailable; writing continues with existing governed context only.",
      excerpt: message,
    }];
  }
}

function skillReason(plan: SkillContextPlan | undefined, needId: string, fallback: string): string {
  return plan ? contextNeedPurpose(plan, needId, fallback) : fallback;
}

function deriveRetrievalHints(plan: PlanChapterOutput): string[] {
  return [
    plan.intent.goal,
    plan.intent.outlineNode,
    ...plan.memo.threadRefs,
  ].filter((value): value is string => Boolean(value));
}

async function buildRecentChapterTrailEntries(
  storyDir: string,
  chapterNumber: number,
): Promise<ContextPackage["selectedContext"]> {
    const content = await readFileOrDefault(join(storyDir, "chapter_summaries.md"));
    if (!content || content === "(文件尚未创建)") {
      return [];
    }

    const recentSummaries = parseChapterSummariesMarkdown(content)
      .filter((summary) => summary.chapter < chapterNumber)
      .sort((left, right) => right.chapter - left.chapter)
      .slice(0, 5);
    if (recentSummaries.length === 0) {
      return [];
    }

    const entries: ContextPackage["selectedContext"] = [];
    const recentTitles = recentSummaries
      .map((summary) => [summary.chapter, summary.title].filter(Boolean).join(": "))
      .filter(Boolean)
      .join(" | ");
    if (recentTitles) {
      entries.push({
        source: "story/chapter_summaries.md#recent_titles",
        reason: "Keep recent title history visible to avoid repetitive chapter naming.",
        excerpt: recentTitles,
      });
    }

    const moodTrail = recentSummaries
      .filter((summary) => summary.mood || summary.chapterType)
      .map((summary) => `${summary.chapter}: ${summary.mood || "(none)"} / ${summary.chapterType || "(none)"}`)
      .join(" | ");
    if (moodTrail) {
      entries.push({
        source: "story/chapter_summaries.md#recent_mood_type_trail",
        reason: "Keep recent mood and chapter-type cadence visible before writing the next chapter.",
        excerpt: moodTrail,
      });
    }

    const endingTrail = await buildRecentEndingTrail(storyDir, chapterNumber);
    if (endingTrail) {
      entries.push({
        source: "story/chapters#recent_endings",
        reason: "Show how recent chapters ended so the writer avoids structural repetition (e.g. 3 consecutive collapse endings).",
        excerpt: endingTrail,
      });
    }

    return entries;
}

async function buildRecentEndingTrail(
  storyDir: string,
  chapterNumber: number,
): Promise<string | undefined> {
    const chaptersDir = join(dirname(storyDir), "chapters");
    try {
      const files = await bookFs.readdir(chaptersDir);
      const chapterFiles = files
        .filter((file) => file.endsWith(".md"))
        .map((file) => ({ file, num: parseInt(file.slice(0, 4), 10) }))
        .filter((entry) => Number.isFinite(entry.num) && entry.num < chapterNumber)
        .sort((a, b) => b.num - a.num)
        .slice(0, 3);

      const endings: string[] = [];
      for (const entry of chapterFiles.reverse()) {
        const content = await bookFs.readFile(join(chaptersDir, entry.file), "utf-8");
        const lastLine = extractLastMeaningfulSentence(content);
        if (lastLine) {
          endings.push(`ch${entry.num}: ${lastLine}`);
        }
      }
      return endings.length >= 2 ? endings.join(" | ") : undefined;
    } catch {
      return undefined;
    }
}

function extractLastMeaningfulSentence(content: string): string | undefined {
    const lines = content.split("\n").map((line) => line.trim()).filter((line) =>
      line.length > 5 && !line.startsWith("#") && !line.startsWith("|") && !line.startsWith("==="),
    );
    const last = lines.at(-1);
    if (!last) return undefined;
    return last.length > 60 ? last.slice(0, 57) + "..." : last;
}

async function buildHookDebtEntries(
  storyDir: string,
  plan: PlanChapterOutput,
  activeHooks: ReadonlyArray<{
      readonly hookId: string;
      readonly startChapter: number;
      readonly type: string;
      readonly status: string;
      readonly lastAdvancedChapter: number;
      readonly expectedPayoff: string;
      readonly payoffTiming?: string;
      readonly notes: string;
    }>,
  language: "zh" | "en",
): Promise<ContextPackage["selectedContext"]> {
    const targetHookIds = [...new Set(plan.memo.threadRefs)];
    if (targetHookIds.length === 0) {
      return [];
    }

    const summaries = parseChapterSummariesMarkdown(
      await readFileOrDefault(join(storyDir, "chapter_summaries.md")),
    );

    return targetHookIds.flatMap((hookId) => {
      const hook = activeHooks.find((entry) => entry.hookId === hookId);
      if (!hook) {
        return [];
      }

      const seedSummary = findHookSummary(summaries, hook.hookId, hook.startChapter, "seed");
      const latestSummary = findHookSummary(summaries, hook.hookId, hook.lastAdvancedChapter, "latest");
      const role = language === "en" ? "memo-referenced debt" : "备忘引用旧债";
      const promise = hook.expectedPayoff || (language === "en" ? "(unspecified)" : "（未写明）");
      const seedBeat = seedSummary
        ? renderHookDebtBeat(seedSummary)
        : (hook.notes || promise);
      const latestBeat = latestSummary && latestSummary !== seedSummary
        ? renderHookDebtBeat(latestSummary)
        : undefined;
      const age = Math.max(0, plan.intent.chapter - Math.max(1, hook.startChapter));

      return [{
        source: `runtime/hook_debt#${hook.hookId}`,
        reason: language === "en"
          ? "Narrative debt brief with original seed text for this hook agenda target."
          : "含原始种子文本的叙事债务简报。",
        excerpt: language === "en"
          ? [
              `${hook.hookId} (${hook.type}, ${role}, open ${age} chapters)`,
              `reader promise: ${promise}`,
              `original seed (ch${hook.startChapter}): ${seedBeat}`,
              latestBeat ? `latest turn (ch${hook.lastAdvancedChapter}): ${latestBeat}` : undefined,
            ].filter(Boolean).join(" | ")
          : [
              `${hook.hookId}（${hook.type}，${role}，已开${age}章）`,
              `读者承诺：${promise}`,
              `种于第${hook.startChapter}章：${seedBeat}`,
              latestBeat ? `推进于第${hook.lastAdvancedChapter}章：${latestBeat}` : undefined,
            ].filter(Boolean).join(" | "),
      }];
    });
}

async function maybeContextSource(
  storyDir: string,
  fileName: string,
  reason: string,
): Promise<ContextPackage["selectedContext"][number] | null> {
    const path = join(storyDir, fileName);
    let content = await readFileOrDefault(path);
    let resolvedFileName = fileName;

    if ((!content || content === "(文件尚未创建)")) {
    }

    if (!content || content === "(文件尚未创建)") return null;

    return {
      source: `story/${resolvedFileName}`,
      reason,
      excerpt: content.trim(),
    };
}

async function maybeOutlineSectionSources(
  storyDir: string,
  fileName: "outline/story_frame.md" | "outline/volume_map.md",
  reason: string,
  plan: PlanChapterOutput,
  kind: "story-frame" | "volume-map",
  language: "zh" | "en",
  outlineSectionSelector?: OutlineSectionSelector,
): Promise<ContextPackage["selectedContext"]> {
    const path = join(storyDir, fileName);
    const content = await readFileOrDefault(path);

    if (!content || content === "(文件尚未创建)") return [];

    return await selectOutlineSectionEntries({
      fileName,
      content,
      reason,
      plan,
      kind,
      language,
      outlineSectionSelector,
    });
}

async function selectOutlineSectionEntries(params: {
  readonly fileName: string;
  readonly content: string;
  readonly reason: string;
  readonly plan: PlanChapterOutput;
  readonly kind: "story-frame" | "volume-map";
  readonly language: "zh" | "en";
  readonly outlineSectionSelector?: OutlineSectionSelector;
}): Promise<ContextPackage["selectedContext"]> {
    const sections = splitMarkdownSections(params.content);
    if (sections.length === 0) {
      return [{
        source: `story/${params.fileName}#document`,
        reason: params.reason,
        excerpt: params.content.trim(),
      }];
    }

    const hints = deriveOutlineSelectionHints(params.plan);
    const selected = sections.filter((section) =>
      params.kind === "story-frame"
        ? isRelevantStoryFrameSection(section, hints)
        : isRelevantVolumeMapSection(section, hints, params.plan.intent.chapter),
    );
    const finalSections = selected.length > 0 ? selected : fallbackOutlineSections(sections, params.kind, params.plan.intent.chapter);
    const candidates = sections.map((section) => ({
      source: `story/${params.fileName}#${slugifyAnchor(section.heading)}`,
      heading: section.heading,
      excerpt: section.raw.trim(),
    }));
    if (params.outlineSectionSelector) {
      try {
        const selectedSources = await params.outlineSectionSelector({
          fileName: params.fileName,
          kind: params.kind,
          chapterNumber: params.plan.intent.chapter,
          goal: params.plan.intent.goal,
          outlineNode: params.plan.intent.outlineNode ?? "",
          language: params.language,
          candidates,
        });
        const selectedSourceSet = new Set(selectedSources);
        const llmSections = sections.filter((section) =>
          selectedSourceSet.has(`story/${params.fileName}#${slugifyAnchor(section.heading)}`),
        );
        if (llmSections.length > 0) {
          return dedupeBySource(llmSections.map((section) => ({
            source: `story/${params.fileName}#${slugifyAnchor(section.heading)}`,
            reason: params.reason,
            excerpt: section.raw.trim(),
          })));
        }
      } catch {
        // Semantic section selection is quality guidance, not a hard dependency.
        // If the provider flakes or returns malformed JSON, keep the deterministic
        // fallback so chapter production does not stall.
      }
    }
    return dedupeBySource(finalSections.map((section) => ({
      source: `story/${params.fileName}#${slugifyAnchor(section.heading)}`,
      reason: params.reason,
      excerpt: section.raw.trim(),
    })));
}

interface MarkdownSection {
  readonly heading: string;
  readonly raw: string;
}

function splitMarkdownSections(content: string): MarkdownSection[] {
    const sections: Array<{ heading: string; lines: string[] }> = [];
    let current: { heading: string; lines: string[] } | null = null;
    for (const line of content.split(/\r?\n/)) {
      const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (headingMatch) {
        if (current && current.lines.some((entry) => entry.trim().length > 0)) {
          sections.push(current);
        }
        current = {
          heading: headingMatch[2]!.trim(),
          lines: [line],
        };
        continue;
      }
      if (current) {
        current.lines.push(line);
      }
    }
    if (current && current.lines.some((entry) => entry.trim().length > 0)) {
      sections.push(current);
    }
    return sections
      .map((section) => ({
        heading: section.heading,
        raw: section.lines.join("\n").trim(),
      }))
      .filter((section) => section.raw.length > 0);
}

function deriveOutlineSelectionHints(plan: PlanChapterOutput): string[] {
    return [
      plan.intent.goal,
      plan.intent.outlineNode,
      plan.intent.arcContext,
      ...plan.intent.mustKeep,
      ...plan.intent.mustAvoid,
      ...plan.intent.styleEmphasis,
      plan.memo.goal,
      plan.memo.body,
      ...plan.memo.threadRefs,
    ].filter((value): value is string => Boolean(value && value.trim()));
}

function isRelevantStoryFrameSection(section: MarkdownSection, hints: ReadonlyArray<string>): boolean {
    const heading = normalizeForMatch(section.heading);
    const sectionText = normalizeForMatch(section.raw);
    const hardHeadingSignals = [
      "世界观",
      "底色",
      "铁律",
      "规则",
      "核心冲突",
      "终局",
      "world",
      "tonal",
      "rule",
      "core conflict",
      "endgame",
    ];
    if (hardHeadingSignals.some((signal) => heading.includes(normalizeForMatch(signal)))) {
      return true;
    }
    return matchesOutlineHints(sectionText, hints);
}

function isRelevantVolumeMapSection(
  section: MarkdownSection,
  hints: ReadonlyArray<string>,
  chapterNumber: number,
): boolean {
    const heading = normalizeForMatch(section.heading);
    if (headingMentionsChapter(heading, chapterNumber)) {
      return true;
    }
    return matchesOutlineHints(normalizeForMatch(section.raw), hints);
}

function matchesOutlineHints(sectionText: string, hints: ReadonlyArray<string>): boolean {
    for (const hint of hints) {
      const terms = extractMatchTerms(hint);
      if (terms.length === 0) continue;
      const hits = terms.filter((term) => sectionText.includes(term));
      if (hits.length >= Math.min(2, terms.length)) {
        return true;
      }
    }
    return false;
}

function fallbackOutlineSections(
  sections: ReadonlyArray<MarkdownSection>,
  kind: "story-frame" | "volume-map",
  chapterNumber: number,
): ReadonlyArray<MarkdownSection> {
    if (kind === "volume-map") {
      const chapterHit = sections.find((section) =>
        headingMentionsChapter(normalizeForMatch(section.heading), chapterNumber),
      );
      if (chapterHit) return [chapterHit];
    }
    return sections.slice(0, 1);
}

function extractMatchTerms(value: string): string[] {
    const normalized = normalizeForMatch(value);
    const terms = new Set<string>();
    for (const term of normalized.match(/[a-z0-9]{3,}/g) ?? []) {
      terms.add(term);
    }
    for (const term of normalized.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
      terms.add(term);
    }
    return [...terms].filter((term) => term.length >= 2);
}

function normalizeForMatch(value: string): string {
    return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function headingMentionsChapter(normalizedHeading: string, chapterNumber: number): boolean {
    return normalizedHeading.includes(`chapter ${chapterNumber}`)
      || normalizedHeading.includes(`chapter${chapterNumber}`)
      || normalizedHeading.includes(`ch.${chapterNumber}`)
      || normalizedHeading.includes(`ch${chapterNumber}`)
      || normalizedHeading.includes(`第${chapterNumber}章`);
}

function slugifyAnchor(value: string): string {
    return value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-+|-+$/g, "")
      || "section";
}

function dedupeBySource(entries: ContextPackage["selectedContext"]): ContextPackage["selectedContext"] {
    const seen = new Set<string>();
    return entries.filter((entry) => {
      if (seen.has(entry.source)) return false;
      seen.add(entry.source);
      return true;
    });
}


function toFactAnchor(predicate: string): string {
    return predicate
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-+|-+$/g, "")
      || "fact";
}

async function readFileOrDefault(path: string): Promise<string> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return "(文件尚未创建)";
  }
}

function findHookSummary(
  summaries: ReadonlyArray<ReturnType<typeof parseChapterSummariesMarkdown>[number]>,
  hookId: string,
  chapter: number,
  mode: "seed" | "latest",
) {
  const directChapterHit = summaries.find((summary) => summary.chapter === chapter);
  const hookMentions = summaries.filter((summary) => summaryMentionsHook(summary, hookId));
  if (mode === "seed") {
    return hookMentions.find((summary) => summary.chapter === chapter)
      ?? hookMentions.at(0)
      ?? directChapterHit;
  }

  return [...hookMentions].reverse().find((summary) => summary.chapter === chapter)
    ?? hookMentions.at(-1)
    ?? directChapterHit;
}

function summaryMentionsHook(
  summary: ReturnType<typeof parseChapterSummariesMarkdown>[number],
  hookId: string,
): boolean {
  return [
    summary.title,
    summary.events,
    summary.stateChanges,
    summary.hookActivity,
  ].some((text) => text.includes(hookId));
}

function renderHookDebtBeat(
  summary: ReturnType<typeof parseChapterSummariesMarkdown>[number],
): string {
  return `ch${summary.chapter} ${summary.title} - ${summary.events || summary.hookActivity || summary.stateChanges || "(none)"}`;
}
