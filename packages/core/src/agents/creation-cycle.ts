import { SkillLoader } from "../db/skill-loader.js";
import { requirePool } from "../db/pool.js";
import { currentUserId } from "../llm/credential-port.js";
import { readFileSync } from "node:fs";
import { Type } from "@earendil-works/pi-ai";
import { runChapterWritingSession } from "./chapter-writing-session.js";
import { promptContextFromInput } from "../creation-loop/prompt-library.js";
import { readBookRealmLadders } from "../realm/store.js";
import { renderRealmLadders } from "../realm/ladder.js";
import { sourceReferenceBase, sourceReferenceOrSkip } from "../creation-loop/source-reference.js";
import { generateVolumeCyclePlan } from "../creation-loop/volume-cycle-plan.js";
import { settleCreationChapter } from "./creation-settlement.js";
import { prepareChapterChangeContext, parseChapterChanges, chapterChangesProtocol, inspectChapterChangesSyntax } from "./chapter-changes.js";
import { getChapterRecapSpec, getSettlementSummarySpec, getStepSkillProtocol, renderSkill, SKILL_FILE_NAMES, SKILLS_ROOT } from "../creation-loop/skill-assembly.js";
import { ensureCreationChapterOutline } from "./creation-chapter-detail.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import { getPlatformConfig } from "../db/platform-config-store.js";

/*
 * 正文草稿温度（老板 2026-10-08：正文要好看，温度调高并可独立配置）。
 * 默认 1.0；平台配置表 writing.writer_temperature 可覆盖（0.2~2，缓存 60s）。
 * 模型侧硬约束（如 kimi-k3 只收 1）由 provider 层 clampTemperatureForModel 统一夹制。
 */
const WRITER_TEMPERATURE_KEY = "writing.writer_temperature";
let writerTemperatureCache: { value: number; at: number } | null = null;
async function writerTemperature(): Promise<number> {
  if (writerTemperatureCache && Date.now() - writerTemperatureCache.at < 60_000) return writerTemperatureCache.value;
  let value = 1.0;
  try {
    const raw = await getPlatformConfig(WRITER_TEMPERATURE_KEY);
    const parsed = raw?.trim() ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= 0.2 && parsed <= 2) value = parsed;
  } catch { /* 配置读取失败用默认 */ }
  writerTemperatureCache = { value, at: Date.now() };
  return value;
}
import { chapterDigest } from "../creation-loop/chapter-checkpoints.js";
import { loadChapterDraft, saveChapterDraft } from "../db/chapter-draft-store.js";
import { withLlmCallScope, captureLlmCallIds } from "../llm/call-log.js";
/**
 * 卷与循环 + 正文 LLM 实现，快速模式与会员仿真模式共用。
 *
 * - generateCyclePlan:仅展开当前卷的小循环、章节名称与摘要，逐批保存目录。
 *   当前章的场景细化留在 writeChapter。
 * - writeChapter:复用 Pi 原生工具循环，按作者目标与已确认章纲自主查阅、起草和修订。
 *
 * 与 creation-foundation 共用 AgentContext，领域工具沿用既有服务。
 */
import { assertWithinContextWindow, chatCompletion, estimateTextTokens, type LLMResponse } from "../llm/provider.js";
import { CONTEXT_ROLL_SHARE } from "../llm/context-overflow.js";
import { getBookPersistence } from "../state/book-persistence.js";
import { workflowUsageFromLLMUsage } from "../llm/usage-cost.js";
import type { CyclePlanPort, CyclePlanOutput } from "../creation-loop/cycle-plan-adapter.js";
import type { ChapterWritePort } from "../creation-loop/chapter-write-adapter.js";
import type { AgentContext } from "./base.js";
import { LengthNormalizerAgent } from "./length-normalizer.js";
import { ContinuityAuditor } from "./continuity.js";
import { validatePostWrite } from "./post-write-validator.js";
import { analyzeFingerprint } from "@skoob/tiangong";
import { reviewEvidenceRefs, type ReviewEvidencePort, type ReviewEvidenceReport } from "./review-evidence.js";
import { join } from "node:path";
// 书内文件走门面：底下是 PG + 对象存储。
import { bookFs, createBookFs, splitPath } from "../state/book-fs.js";
import { collectWritingStyleSources } from "../utils/writing-style-context.js";
import { ComposerAgent, composeGovernedChapter, contextBudgetFromClient, type ChapterContextRetriever, type ComposeChapterOutput } from "./composer.js";
import type { TianwangChapterRetriever } from "@skoob/engine-contracts";
import type { TianwangIndexIO } from "@skoob/engine-contracts";
import { parseAgentCards } from "./agent-sync.js";

/** 风格校验输出解析：容忍代码围栏/前后杂文；解析不出按通过处理（校验不拦正文）。 */
function parseStyleVerdict(raw: string): {
  passed: boolean;
  score: number;
  issues: ReadonlyArray<{ dimension: string; description: string; suggestion: string }>;
} {
  const match = /\{[\s\S]*\}/u.exec(raw);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]) as { passed?: unknown; score?: unknown; issues?: unknown };
      const issues = Array.isArray(parsed.issues) ? parsed.issues.flatMap(item => {
        const record = item as { dimension?: unknown; description?: unknown; suggestion?: unknown };
        return typeof record.description === "string" && record.description.trim()
          ? [{
              dimension: typeof record.dimension === "string" && record.dimension.trim() ? record.dimension.trim() : "整体",
              description: record.description.trim(),
              suggestion: typeof record.suggestion === "string" ? record.suggestion.trim() : "",
            }]
          : [];
      }) : [];
      const score = typeof parsed.score === "number" && Number.isFinite(parsed.score)
        ? Math.max(0, Math.min(10, parsed.score))
        : (parsed.passed === false ? 5 : 7);
      const passed = parsed.passed === true || (parsed.passed !== false && score >= 6 && issues.length === 0);
      return { passed, score, issues };
    } catch {
      // 落到下面按未裁决处理。
    }
  }
  return { passed: true, score: -1, issues: [] };
}

function writerStableInput(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([key]) => !["serviceId", "model", "modelName", "llmServiceId", "requestId", "executionGuidance"].includes(key)));
}
/** 草稿行复用的输入身份:改意见/章纲/世界观会变,换模型/重试不变(与旧检查点同口径)。 */
function writerRecoveryControls(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  if (!input.input || typeof input.input !== "object" || !input.cyclePlan || !input.worldview) return undefined;
  return { input: writerStableInput(input.input as Record<string, unknown>), cyclePlan: input.cyclePlan, worldview: input.worldview, reviewFeedback: input.reviewFeedback ?? "" };
}
import { renderAgentCardContract } from "./prompt-skills.js";
import { pacingStrategyGuidance, proseStrategyGuidance } from "./strategy-packs.js";
import { readGenreProfile } from "./rules-reader.js";
import type { PlanChapterOutput } from "./planner.js";
import { buildLengthSpec, countChapterLength, defaultChapterLength, isOutsideHardRange, splitChapterAgentCards } from "../utils/length-metrics.js";
import { safeChildPath } from "../utils/path-safety.js";
import type { ContextSource } from "../models/input-governance.js";
import { inventoryWritingRequest, prepareWritingPreflight } from "../utils/writing-preflight.js";
import { loadWritingHistory, saveWritingPreflightTrace } from "../utils/writing-style-context.js";
import {observeExecutionSpan,recordExecutionSpan} from '../utils/execution-span.js';

/** 卷与循环 + 正文的 LLM 实现。 */
export class CreationCycleAgent implements CyclePlanPort, ChapterWritePort {
  private readonly context: AgentContext;

  constructor(context: AgentContext, private readonly options: {
    readonly createRetriever?: (bookDir: string, indexIO?: TianwangIndexIO) => TianwangChapterRetriever;
    readonly reviewEvidencePort?: ReviewEvidencePort;
    readonly referenceTools?: readonly import("@earendil-works/pi-agent-core").AgentTool[];
  } = {}) {
    this.context = context;
  }

  get name(): string {
    return "CreationCycleAgent";
  }

  async generateCyclePlan(request: Parameters<CyclePlanPort["generateCyclePlan"]>[0]): Promise<{ readonly output: CyclePlanOutput; readonly usage: unknown }> {
    return generateVolumeCyclePlan(this.context, request);
  }

  async writeChapter(request: Parameters<ChapterWritePort["writeChapter"]>[0]): ReturnType<ChapterWritePort["writeChapter"]> {
    const preparationStarted=performance.now();
    const prepareScope={bookId:String(request.input.bookId),chapterNumber:Number(request.input.chapterNumber)};
    // 草稿行机制(2026-10-29 老板裁决):正文是付费产物,会话一完成整篇进 PG;
    // 重试从草稿行读完整内容重写,不重开会话不重付模型费。文件检查点已退役。
    const draftKey={bookId:String(request.input.bookId),chapterNumber:Number(request.input.chapterNumber),
      generationRevision:String(request.input.chapterGenerationRevision ?? `${request.parentExecution?.workflowId ?? "wf"}:initial`)};
    const regenerated = !draftKey.generationRevision.endsWith(":initial");
    const chapterProfiles = Array.isArray(request.character.roles)
      ? request.character.roles.filter((value): value is Record<string,unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value)) : [];
    const changeContext = await observeExecutionSpan('chapter.prepare-state',prepareScope,()=>prepareChapterChangeContext({bookId:String(request.input.bookId),chapterNumber:Number(request.input.chapterNumber),goal:JSON.stringify(request.cyclePlan.active_chapter??{}),profiles:chapterProfiles}));
    const materials = changeContext.files;
    const stableInput = writerStableInput(request.input);
    const generationInput = { input: stableInput, cyclePlan: request.cyclePlan, worldview: request.worldview, character: request.character, tianyanContext: request.tianyanContext, reviewFeedback: request.reviewFeedback ?? "", materials };
    // 重试草稿:同章草稿行存在、属本世代且输入身份一致→整体复用正文(零模型调用);
    // 同世代里作者改了意见/章纲/世界观(摘要变)→作废草稿重新生成。
    const draft = await loadChapterDraft(draftKey.bookId, draftKey.chapterNumber);
    const draftInputDigest = chapterDigest(writerRecoveryControls(generationInput) ?? generationInput);
    const draftMatchesGeneration = Boolean(draft && draft.content
      && draft.generationRevision === draftKey.generationRevision
      && draft.inputDigest === draftInputDigest);
    const reusedDraftSyntax = draftMatchesGeneration && draft ? inspectChapterChangesSyntax(draft.content) : undefined;
    const repairPendingMetadata = request.retryPendingEffects === true && Boolean(reusedDraftSyntax?.errors.length);
    const canReuseWriter = draftMatchesGeneration && !repairPendingMetadata;
    const promptContext = promptContextFromInput(request.input);
    const writingSkill = await observeExecutionSpan('chapter.prepare-skill',prepareScope,()=>getStepSkillProtocol("chapter_write", undefined, promptContext));
    const skillMarkdown = renderSkill(writingSkill);
    const skillOwner = currentUserId() ?? "";
    const readSelectedSkillResource = async (path: string, cursor = 0) => {
      const ref = writingSkill.sourceSkill;
      if (!ref) return null;
      return new SkillLoader(requirePool()).readResource(skillOwner, ref.assetId, ref.version, path, cursor).catch(() => null);
    };
    const recapSpec = await observeExecutionSpan("chapter.prepare-recap", prepareScope, async () => {
      const outlinePath = SKILL_FILE_NAMES.chapter_outline;
      let resource = await readSelectedSkillResource(outlinePath);
      let outline = resource?.content ?? "";
      while (resource?.nextCursor != null) {
        resource = await readSelectedSkillResource(outlinePath, resource.nextCursor);
        outline += resource?.content ?? "";
      }
      return getChapterRecapSpec(promptContext, outline);
    });
    const language = request.input.language === "en" ? "en" : "zh";
    const feedback = request.reviewFeedback?.trim()
      ? `\n\n作者本次修改意见（本章最新要求；与旧稿、档案或默认章纲冲突时优先落实）:\n${request.reviewFeedback.trim()}`
      : "";
    const chapterWordCount = typeof request.input.chapterWordCount === "number"
      ? request.input.chapterWordCount
      : defaultChapterLength(language);

    // 治理链阶段回调(server 注入——广播真实执行师:writer→normalize→audit→settler)。
    const onGovernanceStage = typeof request.input.onGovernanceStage === "function"
      ? request.input.onGovernanceStage as (stage: string) => void
      : undefined;
    const report = this.context.onExecutionProgress;
    // 母本素材：按母本 Skill 的链接现查本章同进度的循环与相关章节卡，细纲和正文共用这一份。
    const plannedChapter = (request.cyclePlan as { active_chapter?: Record<string, unknown> }).active_chapter ?? {};
    const sourceReference = await observeExecutionSpan('chapter.prepare-source',prepareScope,()=>sourceReferenceOrSkip({
      ...sourceReferenceBase(request.input),
      stage: "chapter",
      query: [plannedChapter.title, plannedChapter.summary].filter((v): v is string => typeof v === "string" && Boolean(v.trim())).join("：")
        || `第${Number(request.input.chapterNumber)}章`,
      chapterStart: Number(request.input.chapterNumber),
      chapterEnd: Number(request.input.chapterNumber),
      signal: request.signal,
    }, (message) => report?.({ stage: "source", status: "error", message })));
    const pacingGuidance = Array.isArray(plannedChapter.scenes) && plannedChapter.scenes.length
      ? "" : pacingStrategyGuidance(typeof request.input.genreId === "string" ? request.input.genreId : undefined);
    const cyclePlan = request.cyclePlan as { active_chapter?: Record<string, unknown> };
    const activeChapter = JSON.stringify(cyclePlan.active_chapter ?? {}, null, 2);
    // 作者指令(聊天框注入的编排上下文):临时覆盖章纲/设定(如第一人称)。
    const authorInstruction = typeof request.input.authorInstruction === "string"
      && request.input.authorInstruction.trim()
      ? request.input.authorInstruction.trim()
      : "";
    const authorBlock = authorInstruction
      ? `\n\n作者指令(必须遵循,优先级高于章纲/设定中的默认写法):\n${authorInstruction}`
      : "";
    const originalIntent = typeof request.input.inspiration === "string" ? request.input.inspiration.trim() : "";
    const originalIntentBlock = originalIntent
      ? `\n\n作者原始创作要求（用于理解全书与本章目标；本次修改意见优先）：\n${originalIntent}` : "";
    const reviewIntent = `${activeChapter}${originalIntentBlock}${feedback}${authorBlock}`;
    // 题材策略包基线:言情类流派自动装填对话策略+句式模式,其余流派零开销。
    const strategyBlock = proseStrategyGuidance(
      typeof request.input.genreId === "string" ? request.input.genreId : undefined,
      language,
    );

    const systemPrompt = language === "en"
      ? [
        "You are Skoob's chapter writer. Write ONE chapter of prose using the chapter-writing Skill as guidance.",
        "Consume the confirmed active_chapter outline and the worldview/characters slices. Preserve confirmed plot facts; choose scene detail and writing methods as needed.",
        "First line MUST be the chapter title in Markdown heading form: `# Chapter N Title` (use the active_chapter title; if the outline has no title, use `# Chapter N`). Never reuse a title from another chapter.",
        "Output plain Markdown chapter prose followed by the requested CHAPTER_CHANGES_JSON block in the same response. The program saves it; no save or finish tool is required. Do not run a separate audit, rewrite or length-normalization pass unless the author requests it.",
        `Skill:\n${skillMarkdown}`,
        `## Chapter recap requirements (already loaded)\n${recapSpec}\nApply these to the current chapter’s approved outline and actual events.`,
      ].join("\n\n")
      : [
        "你是 Skoob 的小说正文写手。遵循本次装配的正文 Skill 与作者要求完成本章正文，自主选择工具和编排方法。",
        "消费已确认的 active_chapter 章纲与世界/角色切片。保留已确认的情节与事实；场景细化、资料查阅和修订方法由你按需要选择。",
        "第一行必须是章节标题(markdown 标题行):`# 第N章 标题`(标题用本章章纲的 title;章纲没有 title 时写 `# 第N章`)。**严禁复用其他章的标题**。",
        "直接输出纯 Markdown 正文，并在同次响应末尾附要求的 CHAPTER_CHANGES_JSON。程序负责拆分、保存、计数和交付，无需存稿或完成工具。作者未要求时不另行审校、改稿、补写或补档。",
        `Skill：\n${skillMarkdown}`,
        `## 复盘要素（已装载）\n${recapSpec}\n直接按清单和本章确认章纲写实际复盘。`,
        ...(strategyBlock ? [strategyBlock] : []),
      ].join("\n\n");

    const bookDir = join(this.context.projectRoot, "books", String(request.input.bookId));
    const writingHistory = await observeExecutionSpan('chapter.prepare-history',prepareScope,()=>loadWritingHistory(bookDir, Number(request.input.chapterNumber)));
    const precedingChapter = writingHistory.find(chapter => chapter.chapter === Number(request.input.chapterNumber) - 1);
    const openingContinuity = precedingChapter ? splitChapterAgentCards(precedingChapter.content).prose.trimEnd().slice(-800) : "";
    const openingContinuityBlock = openingContinuity ? language === "en"
      ? `\n\nPrevious chapter ending (story context): carry its unresolved hook into the opening as required by this chapter’s outline.\n${openingContinuity}`
      : `\n\n上章实际结尾（前文事实）：按本章章纲承接尚未兑现的钩子。\n${openingContinuity}`
      : "";
    const sourceReferenceSources: ContextSource[] = sourceReference ? [{
      source: "母本素材",
      reason: "按母本 Skill 现查的同进度循环与相关章节：学它怎么施压、反转、兑现；人物与设定按块内写明的二创方式处理，不照搬原文。",
      excerpt: sourceReference,
    }] : [];
    let writerBudgetTokens: number | undefined;
    const preparePreflight = (sources: ReadonlyArray<ContextSource>) => {
      // 写前资料预算 = 换段线（窗口×70%）扣掉固定块（系统提示/契约/世界观/角色/章纲/预留输出）。
      // 让装配阶段就把占用率压在换段线以内，守卫线只做兜底（2026-10-05 用户裁决）。
      const writerWindowTokens = Math.round(this.context.client._piModel?.contextWindow ?? 0);
      const writerReservedTokens = this.context.client.defaults.maxTokens ?? 0;
      writerBudgetTokens = writerWindowTokens > 0
        ? Math.max(0, Math.round(writerWindowTokens * CONTEXT_ROLL_SHARE)
          - writerReservedTokens
          - estimateTextTokens(systemPrompt)
          - estimateTextTokens(agentCardContract)
          - estimateTextTokens(worldviewSlice)
          - estimateTextTokens(characterSlice)
          - estimateTextTokens(activeChapter)
          - estimateTextTokens(openingContinuityBlock)
          - estimateTextTokens(authorBlock)
          - estimateTextTokens(originalIntentBlock))
        : undefined;
      return prepareWritingPreflight({
        chapterNumber: Number(request.input.chapterNumber), language, sources, recentChapters: writingHistory,
        ...(writerBudgetTokens !== undefined ? { budgetTokens: writerBudgetTokens } : {}),
      });
    };
    const agentCardContract = chapterChangesProtocol(Number(request.input.chapterNumber), await getSettlementSummarySpec());
    // 正文 Skill 和复盘要素在 system 前缀，作品世界观在 user 前缀。
    // 变化契约含章号，跟在本章资料后，让跨章请求共用尽可能长的固定前缀。
    // 世界观 roles 里已在角色切片出现的卡不再重复发送（未出场的角色照常保留）。
    const worldviewSlice = JSON.stringify(dedupeWorldviewRoles(request.worldview, request.character));
    // 境界天梯：全书不变（放在世界观之后，命中前缀缓存）；出场角色的当前境界在角色切片的 realm 字段。
    const realmLadder = renderRealmLadders(await observeExecutionSpan('chapter.prepare-realms',prepareScope,()=>readBookRealmLadders(String(request.input.bookId))), 1500);
    const realmBlock = realmLadder ? `\n\n${realmLadder}\n${language === "en" ? "Characters' current tiers are in the Characters slice (currentRealm). No tier jumps unless this chapter's outline marks a breakthrough; a breakthrough must be earned on the page." : "出场角色的当前境界见角色切片的 currentRealm 字段。本章章纲没标突破就不许越级；标了突破要在正文里写出突破的过程与代价。"}` : "";
    const characterSlice = JSON.stringify(request.character);
    const buildWriterMessages = (preflightPrompt: string) => {
      const tianyanBlock = preflightPrompt ? `\n\n${preflightPrompt}` : "";
      const userPrompt = language === "en"
        ? `Worldview slice:\n${worldviewSlice}${realmBlock}\n\nCharacters slice:\n${characterSlice}\n\nCurrent chapter state, hooks and authoritative profile references:\n${changeContext.prompt}\n${tianyanBlock}${openingContinuityBlock}\n\nConfirmed active_chapter outline (this chapter ONLY):\n${activeChapter}\n\n${agentCardContract}\n\nWrite the chapter now.${originalIntentBlock}${feedback}${authorBlock}\n\nAppend this chapter's changes in the same response as specified above; update only observed fields, not complete cards. The program handles saving and completion.`
        : `世界观切片:\n${worldviewSlice}${realmBlock}\n\n角色切片:\n${characterSlice}\n\n本章状态、伏笔及权威档案引用:\n${changeContext.prompt}\n${tianyanBlock}${openingContinuityBlock}\n\n已确认本章章纲(仅本章,不是卷首章):\n${activeChapter}\n\n${agentCardContract}\n\n现在写正文。${originalIntentBlock}${feedback}${authorBlock}\n\n正文后在同一次响应附本章变化，只输出有依据的字段增量，不补满完整卡片。保存与完成由程序处理。`;

      return [
        { role: "system" as const, content: systemPrompt },
        { role: "user" as const, content: userPrompt },
      ];
    };
    // Reserve the fixed prompt, source reference, repeated narration and preflight wrapper.
    // A small placeholder reserves the wrapper even before the composer selects evidence.
    const fixedPreflight = preparePreflight([
      { source: "context", reason: "", excerpt: "." }, ...sourceReferenceSources,
    ]);
    const fixedInputTokens = buildWriterMessages(fixedPreflight.prompt)
      .reduce((total, message) => total + estimateTextTokens(message.content), 0);

    // Fixed chapter authority sources are selected by the existing pure narrative selector.
    // Paid composition/planning remains available through author-requested services.
    let governedContext: ComposeChapterOutput | undefined;
    let chapterMemo: PlanChapterOutput["memo"] | undefined;
    const writerSources: ContextSource[] = request.tianyanContext?.trim()
      ? [{ source: "tianyan/simulation", reason: "已有推演资料", excerpt: request.tianyanContext }] : [];
    const preflight = preparePreflight([...writerSources, ...sourceReferenceSources]);
    const writerMessages = buildWriterMessages(preflight.prompt);
    const requestInventory = inventoryWritingRequest({ chain: "chapter.writer", messages: writerMessages, blocks: [
      { id: "writer-skill", source: writingSkill.sourcePath, role: "system", text: skillMarkdown, protection: "protected" },
      { id: "chapter-recap", source: SKILL_FILE_NAMES.chapter_outline, role: "system", text: recapSpec, protection: "protected" },
      { id: "agent-contract", source: "agent-card-contract", role: "user", text: agentCardContract, protection: "protected" },
      { id: "worldview", source: "confirmed-worldview", role: "user", text: worldviewSlice, protection: "protected" },
      { id: "characters", source: "confirmed-characters", role: "user", text: characterSlice, protection: "protected" },
      { id: "chapter-state", source: "chapter-state-hooks-profile-references", role: "user", text: changeContext.prompt, protection: "protected" },
      ...(openingContinuity ? [{ id: "previous-chapter-ending", source: "previous-chapter-prose", role: "user" as const, text: openingContinuity, protection: "protected" as const }] : []),
      { id: "chapter-outline", source: "confirmed-active-chapter", role: "user", text: activeChapter, protection: "protected" },
      ...[...writerSources, ...sourceReferenceSources].map((source, index) => ({ id: `source-${index}`, source: source.source, role: "user" as const, text: source.excerpt ?? "", protection: "unclassified" as const })),
      ...(originalIntent ? [{ id: "original-intent", source: "author", role: "user" as const, text: originalIntent, protection: "protected" as const }] : []),
      ...(authorInstruction ? [{ id: "author-instruction", source: "author", role: "user" as const, text: authorInstruction, protection: "protected" as const }] : []),
      ...(feedback ? [{ id: "review-feedback", source: "review", role: "user" as const, text: feedback, protection: "protected" as const }] : []),
    ] });
    const tracedPreflight = { ...preflight, trace: { ...preflight.trace, requestInventory } };
    await observeExecutionSpan('chapter.prepare-trace',prepareScope,()=>saveWritingPreflightTrace(bookDir, tracedPreflight, systemPrompt, writerMessages[1]!.content));
    // The model chooses the next operation; existing services supply evidence and candidates.
    // A native conversation persists drafts and tool receipts independently of final chapter commit.
    let reviewEvidence: ReviewEvidenceReport | undefined;
    let toolUsage: import("../workflow/contracts.js").WorkflowUsage = { tokens: 0, costUsd: 0 };
    const account = (usage?: import("../llm/usage-cost.js").LLMUsage) => {
      if (usage) toolUsage = mergeWorkflowUsage(toolUsage, workflowUsageFromLLMUsage(usage));
    };
    const check = async (kind: "continuity" | "style" | "expression", draft: string): Promise<unknown> => {
      request.signal.throwIfAborted();
      const genre = typeof request.input.genreId === "string" ? request.input.genreId : undefined;
      if (kind === "continuity") {
        onGovernanceStage?.("auditor");
        const auditor = new ContinuityAuditor({ ...this.context, signal: request.signal, requestId: undefined, retryProviderRequest: undefined }, { reviewEvidencePort: this.options.reviewEvidencePort });
        const audit = await auditor.auditChapter(bookDir, draft, Number(request.input.chapterNumber), genre, {
          chapterIntent: reviewIntent, chapterMemo, contextPackage: governedContext?.contextPackage,
          ruleStack: governedContext?.ruleStack, parentExecution: request.parentExecution,
        });
        account(audit.tokenUsage);
        reviewEvidence = audit.reviewEvidence;
        return { ...audit, checkedDraft: chapterDigest(draft), next: audit.parseFailed
          ? "审校没有有效结论，可调整资料后再检查，或自行核对已有正文。"
          : "结合作者要求决定修订；可 edit_draft 或 save_draft，之后按需复检。" };
      }
      if (kind === "expression") {
        const profile = (await readGenreProfile(this.context.projectRoot, genre ?? "other")).profile;
        const text = draft.replace(/^#{1,6}\s.*$/gmu, "");
        return { issues: validatePostWrite(text, profile, null, language), fingerprint: analyzeFingerprint(text),
          next: "这些是表达建议，判断是否适用于本章；不必机械消除所有指标。" };
      }
      const sources = await collectWritingStyleSources(bookDir, language);
      const guide = sources.filter(entry => entry.source === "story/style_guide.md" || entry.source === "story/style_guide.examples.md").map(entry => entry.excerpt).join("\n\n");
      if (!guide.trim()) return { available: false, message: "本书尚无母本文风指南。可按作者要求和正文 Skill 自行检查。" };
      const response = await chatCompletion(this.context.client, this.context.model, [
        { role: "system", content: '对照文风指南检查表达，不审情节，只输出 JSON：{"passed":boolean,"score":number,"issues":[{"dimension":string,"description":string,"suggestion":string}]}。意见供写作 Agent 自主修订。' },
        { role: "user", content: `文风指南：\n${guide}\n\n正文：\n${draft}` },
      ], { signal: request.signal, temperature: 0.2 });
      account(response.usage);
      const verdict = parseStyleVerdict(response.content);
      return { ...verdict, available: verdict.score >= 0, checkedDraft: chapterDigest(draft) };
    };
    onGovernanceStage?.("writer");
    report?.({ stage: "writer", status: "running", message: "正文 Agent 正在按需查阅资料并生成正文与章变化；收到的文本由程序保存。" });
    await this.context.onStageText?.({ phase: "start", stage: "chapter_write", label: "正文 Agent" });
    const previousChapter = (await getBookPersistence().listChapters(String(request.input.bookId)))
      .find(row => row.meta.number === Number(request.input.chapterNumber));
    const previousContent = previousChapter?.objectPath
      ? await getBookPersistence().readFile(String(request.input.bookId), previousChapter.objectPath) : undefined;
    const identity = { generationInput, messages: writerMessages, formalBefore: { path: previousChapter?.objectPath ?? null, content: previousContent ?? null }, parent: request.parentExecution
      ? { workflowId: request.parentExecution.workflowId, stepId: request.parentExecution.stepId } : undefined };
    recordExecutionSpan('chapter.prepare-ready',preparationStarted,prepareScope);
    // 重试:草稿行里整篇正文还在,直接复用;否则跑会话(会话内部另有 PG 侧付费草稿恢复)。
    if (canReuseWriter) report?.({ stage: "writer", status: "done", message: "已恢复本章保存的正文草稿结果。", reusedFrom: "chapter_draft" });
    let generated: { content: string; usage: import("../workflow/contracts.js").WorkflowUsage; reviewEvidence?: ReviewEvidenceReport } = canReuseWriter && draft
      ? { content: reusedDraftSyntax?.content ?? draft.content, usage: { tokens: 0, costUsd: 0 } }
      : await withLlmCallScope({ stage: "chapter.agent-writer" }, async () => {
      const result = await runChapterWritingSession({
        context: this.context, bookId: String(request.input.bookId), chapterNumber: Number(request.input.chapterNumber),
        language, targetLength: chapterWordCount, instructions: [systemPrompt,request.expertBotPrompt].filter(Boolean).join("\n\n"), materials: writerMessages[1]!.content,
        temperature: await writerTemperature(), signal: request.signal, assertActive: request.assertActive,
        ...(request.parentExecution ? { identity, attempt: request.parentExecution.attempt } : {}),
        initialDraft: previousContent ?? undefined,
        skipFormatRepair: regenerated,
        repairPendingMetadata,
        check, normalize: async (draft, targetLength = chapterWordCount) => {
          const normalized = await this.normalizeChapterLength(draft, targetLength, language, reviewIntent, request.signal);
          if (normalized.usage) toolUsage = mergeWorkflowUsage(toolUsage, normalized.usage);
          return normalized;
        },
        extraTools: [...(this.options.referenceTools ?? []), {
          name: "read_skill_resource", label: "读取 Skill 资源", replay: "safe" as const,
          description: "按需读取额外的写作 Skill 资源，使用文件名与返回的 nextCursor 分页。当前章必用的复盘要素已装载。",
          parameters: Type.Object({ path: Type.String(), cursor: Type.Optional(Type.Integer({minimum:0})) }),
          execute: async (_id: string, params: unknown): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }> => {
            const args = params as {path:string;cursor?:number};
            // 用户订阅的技能包资源永远优先：作者指定用什么就用什么。找不到（或没订阅）
            // 再兜底内置——包内 skills/ 白名单文件（SKILL_FILE_NAMES 合法文件名，防任意路径读）。
            const resource = await readSelectedSkillResource(args.path, args.cursor);
            if (resource) return { content: [{type:"text" as const,text:JSON.stringify(resource)}], details: resource };
            const safeName = Object.values(SKILL_FILE_NAMES).find(name => name === args.path.trim());
            if (safeName) {
              const text = readFileSync(join(SKILLS_ROOT, safeName), "utf8");
              const cursor = args.cursor ?? 0, maxChars = 12_000;
              const slice = text.slice(cursor, cursor + maxChars);
              const nextCursor = cursor + maxChars < text.length ? cursor + maxChars : null;
              return { content: [{type:"text" as const,text:slice}], details: { path: safeName, nextCursor, totalChars: text.length } };
            }
            const available = Object.values(SKILL_FILE_NAMES).join("、");
            return { content: [{type:"text" as const,text:`没有这个 Skill 资源；可用：${available}`}], details: null };
          },
        }, {
          name: "compose_context", label: "整理写作资料", replay: "safe",
          description: "按需调用原有编排师，检索书内记忆、规则、前文及风格资料并整理成上下文。失败可用目录与读取工具自行补充。",
          parameters: Type.Object({}),
          execute: async () => {
            return {content:[{type:"text",text:changeContext.prompt}],details:{sources:Object.keys(changeContext.files)}};
          },
        }, {
          name: "retrieve_source_reference", label: "查阅母本素材", replay: "safe",
          description: "按当前写作问题检索已绑定母本的相关章节卡、写法与循环素材；不需要时可跳过。",
          parameters: Type.Object({ query: Type.String() }),
          execute: async (_id, args) => {
            const source = await sourceReferenceOrSkip({ ...sourceReferenceBase(request.input), stage: "chapter",
              query: String((args as { query: string }).query), chapterStart: Number(request.input.chapterNumber), chapterEnd: Number(request.input.chapterNumber), signal: request.signal });
            return { content: [{ type: "text", text: source || "没有可用母本材料。可读取书内资料或继续当前创作。" }], details: { available: Boolean(source) } };
          },
        }],
      });
      return { ...result, usage: mergeWorkflowUsage(result.usage, toolUsage), ...(reviewEvidence ? { reviewEvidence } : {}) };
      });
    if (!canReuseWriter || (draft && generated.content !== draft.content)) {
      // 付费正文第一时间进草稿行(短事务):此后任何一步崩,重试都零模型费。
      await saveChapterDraft({ ...draftKey, content: generated.content, inputDigest: draftInputDigest });
    }
    // A regenerated draft can be newer than the formal text if its previous save was interrupted.
    // A later formal edit still wins when resuming that draft.
    const preserveFormal = !regenerated || (previousChapter && draft && Date.parse(previousChapter.meta.updatedAt) > draft.updatedAt.getTime());
    if (draftMatchesGeneration && preserveFormal && previousContent !== undefined && previousContent !== null
      && previousContent.trim() !== splitChapterAgentCards(generated.content).prose.trim()) {
      generated = { ...generated, content: previousContent };
    }
    const { prose, agentCards } = splitChapterAgentCards(generated.content);
    const content = prose.trim();
    const cards = agentCards.flatMap(block => {
      try { return parseAgentCards(JSON.parse(block.slice("<AGENTS_JSON>".length, -"</AGENTS_JSON>".length).trim())); }
      catch { /* Existing post-write AgentSync can recover entity cards from prose. */ return []; }
    });
    const agents = cards.length ? cards.map(card => ({ ...card })) : undefined;
    reviewEvidence = generated.reviewEvidence;
    report?.({ stage: "writer", status: "done", message: "正文已生成，程序正在保存同次响应的本章变化。" });
    const changes = parseChapterChanges(generated.content,{chapterNumber:Number(request.input.chapterNumber),profiles:chapterProfiles,hookIds:changeContext.hookIds});
    await this.context.onStageText?.({ phase: "complete", stage: "chapter_write", label: "正文已保存", text: content });
    const settlement = await settleCreationChapter({ ...this.context, signal: request.signal, requestId: undefined }, {
      bookId: String(request.input.bookId), chapterNumber: Number(request.input.chapterNumber),
      title: String((request.cyclePlan.active_chapter as { title?: string })?.title ?? `第${request.input.chapterNumber}章`),
      content, chapterIntent: activeChapter, changes,
      generationRevision: draftKey.generationRevision,
      assertActive:request.assertActive,
      profileCandidates:agents,
      recoveryAttempt:request.parentExecution?.attempt,
      repairGuidance:typeof request.input.executionGuidance==='string'?request.input.executionGuidance:undefined,
    });
    const usage = [generated.usage, settlement.usage, settlement.validationUsage]
      .reduce<import("../workflow/contracts.js").WorkflowUsage>((sum, value) => value ? mergeWorkflowUsage(sum, value) : sum, { tokens: 0, costUsd: 0 });
    return { content, agents, usage, profileChanges:settlement.profileChanges??[],profileSyncError:settlement.profileSyncError,chapterChangesWarnings:settlement.warnings,chapterRelations:changes.relations,
      ...(reviewEvidence ? { reviewEvidence, reviewEvidenceRefs: reviewEvidenceRefs(reviewEvidence, request.parentExecution) } : {}) };
  }

  /** Optional length-adjustment candidate. Adoption belongs to the chapter Agent. */
  private async normalizeChapterLength(
    content: string,
    target: number,
    language: "zh" | "en",
    chapterIntent?: string,
    signal?: AbortSignal,
  ): Promise<{ content: string; applied: boolean; usage?: import("../workflow/contracts.js").WorkflowUsage }> {
    try {
      const lengthSpec = buildLengthSpec(target, language);
      const writerCount = countChapterLength(content, lengthSpec.countingMode);
      if (!isOutsideHardRange(writerCount, lengthSpec)) {
        return { content, applied: false };
      }
      const normalizer = new LengthNormalizerAgent({
        ...this.context,
        signal,
        requestId: undefined,
        retryProviderRequest: undefined,
      });
      const normalized = await normalizer.normalizeChapter({
        chapterContent: content,
        lengthSpec,
        chapterIntent,
      });
      return { content: normalized.normalizedContent, applied: normalized.applied, ...(normalized.tokenUsage ? { usage: workflowUsageFromLLMUsage(normalized.tokenUsage) } : {}) };
    } catch (error) {
      signal?.throwIfAborted();
      throw error; // Native tool result reports the error; the saved draft is untouched.
    }
  }


}

/**
 * 世界观 roles 与角色切片去重：角色切片里已有的卡（按名字）从世界观中移除，
 * 其余全部保留——只去掉同一张卡的第二份，不丢任何角色。
 */
export function dedupeWorldviewRoles(worldview: unknown, character: unknown): unknown {
  if (!worldview || typeof worldview !== "object" || Array.isArray(worldview)) return worldview;
  const roles = (worldview as { roles?: unknown }).roles;
  const sliceRoles = character && typeof character === "object" ? (character as { roles?: unknown }).roles : undefined;
  if (!Array.isArray(roles) || !Array.isArray(sliceRoles)) return worldview;
  const inSlice = new Set(sliceRoles.map((role) => (role && typeof role === "object" ? (role as { name?: unknown }).name : undefined)).filter((name): name is string => typeof name === "string" && Boolean(name)));
  if (inSlice.size === 0) return worldview;
  const rest = roles.filter((role) => !(role && typeof role === "object" && inSlice.has(String((role as { name?: unknown }).name))));
  return { ...(worldview as Record<string, unknown>), roles: rest };
}
