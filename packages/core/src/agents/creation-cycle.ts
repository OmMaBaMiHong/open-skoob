import { SkillLoader } from "../db/skill-loader.js";
import { queryStrict, requirePool } from "../db/pool.js";
import { currentUserId } from "../llm/credential-port.js";
import { readFileSync } from "node:fs";
import { Type } from "@earendil-works/pi-ai";
import { recallBookMemory } from "@skoob/memory/book-recall";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { getMemoryRuntimePorts } from "../utils/memory-retrieval.js";
import { runChapterWritingSession } from "./chapter-writing-session.js";
import { promptContextFromInput } from "../creation-loop/prompt-library.js";
import { readBookRealmLadders } from "../realm/store.js";
import { renderRealmLadders } from "../realm/ladder.js";
import { sourceReferenceBase, sourceReferenceOrSkip } from "../creation-loop/source-reference.js";
import { generateVolumeCyclePlan } from "../creation-loop/volume-cycle-plan.js";
import { settleCreationChapter } from "./creation-settlement.js";
import { prepareChapterChangeContext, parseChapterChanges, chapterChangesProtocol, inspectChapterChangesSyntax } from "./chapter-changes.js";
import { getStepSkillProtocol, getSettlementSummarySpec, renderSkill, SKILL_FILE_NAMES, SKILLS_ROOT } from "../creation-loop/skill-assembly.js";
import { getAgentSync } from "../creation-loop/agent-sync-registry.js";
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
import { chatCompletion } from "../llm/provider.js";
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
import { collectWritingStyleSources } from "../utils/writing-style-context.js";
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
import { proseStrategyGuidance } from "./strategy-packs.js";
import { readGenreProfile } from "./rules-reader.js";
import { buildLengthSpec, countChapterLength, defaultChapterLength, isOutsideHardRange, splitChapterAgentCards } from "../utils/length-metrics.js";
import { inventoryWritingRequest, prepareWritingPreflight } from "../utils/writing-preflight.js";
import { saveWritingPreflightTrace } from "../utils/writing-style-context.js";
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
    const bookId = draftKey.bookId, chapterNumber = draftKey.chapterNumber;
    const activeChapter = JSON.stringify(request.cyclePlan.active_chapter ?? {});
    const stableInput = writerStableInput(request.input);
    const draft = request.draftRow !== undefined ? request.draftRow : await loadChapterDraft(bookId, chapterNumber);
    const readWorldview = () => request.readWorldview?.() ?? Promise.resolve(request.worldview ?? {});
    const readCharacters = () => request.readCharacters?.() ?? Promise.resolve(request.character ?? {});
    const readProfiles = async () => {
      const { roles } = await readCharacters();
      return Array.isArray(roles) ? roles.filter((role): role is Record<string, unknown> =>
        Boolean(role) && typeof role === "object" && !Array.isArray(role)) : [];
    };
    let profiles: ReturnType<typeof readProfiles> | undefined;
    let selectedState: ReturnType<typeof prepareChapterChangeContext> | undefined;
    const bookDir = join(this.context.projectRoot, "books", bookId);
    const readState = () => selectedState ??= (profiles ??= readProfiles()).then(profiles =>
      prepareChapterChangeContext({ bookId, bookDir, chapterNumber, goal: activeChapter, profiles }));
    // Keep the input digest used by previously saved paid drafts. Read its dependencies only
    // when checking an existing draft or committing the new result.
    const draftDigest = async () => chapterDigest({ input: stableInput, cyclePlan: request.cyclePlan,
      worldview: await readWorldview(), reviewFeedback: request.reviewFeedback ?? "" });
    const draftMatchesGeneration = Boolean(draft?.content && draft.generationRevision === draftKey.generationRevision
      && draft.inputDigest === await draftDigest());
    const reusedDraftSyntax = draftMatchesGeneration && draft ? inspectChapterChangesSyntax(draft.content) : undefined;
    const reusedDraftMissingChanges = draftMatchesGeneration && draft ? !/<CHAPTER_CHANGES_JSON>/iu.test(draft.content) : false;
    const repairPendingMetadata = request.retryPendingEffects === true
      && (Boolean(reusedDraftSyntax?.errors.length) || reusedDraftMissingChanges);
    const canReuseWriter = draftMatchesGeneration && !repairPendingMetadata;
    const promptContext = promptContextFromInput(request.input);
    let writingSkill: ReturnType<typeof getStepSkillProtocol> | undefined;
    const loadWritingSkill = () => writingSkill ??= getStepSkillProtocol("chapter_write", undefined, promptContext);
    let chapterOutlineSkill: ReturnType<typeof getStepSkillProtocol> | undefined;
    const loadChapterOutlineSkill = () => chapterOutlineSkill ??= getStepSkillProtocol("chapter_outline", undefined, promptContext);
    let summarySpecPromise: ReturnType<typeof getSettlementSummarySpec> | undefined;
    const loadSummarySpec = () => summarySpecPromise ??= getSettlementSummarySpec().catch(() => "");
    const skillOwner = currentUserId() ?? "";
    const readSelectedSkillResource = async (path: string, cursor = 0) => {
      const ref = (await loadWritingSkill()).sourceSkill;
      if (!ref) return null;
      return new SkillLoader(requirePool()).readResource(skillOwner, ref.assetId, ref.version, path, cursor).catch(() => null);
    };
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
    const sourceBinding = sourceReferenceBase(request.input);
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

    const persistence = getBookPersistence();
    const readBookFile = (path: string) => persistence.readFile(bookId, path);
    const fileCache = new Map<string, Promise<string | null>>();
    const readCachedBookFile = (path: string) => {
      let pending = fileCache.get(path);
      if (!pending) {
        pending = readBookFile(path);
        fileCache.set(path, pending);
      }
      return pending;
    };
    const readStyle = () => readCachedBookFile("story/style_guide.md");
    const readStyleExamples = () => readCachedBookFile("story/style_guide.examples.md");
    const readSourceFinale = () => readCachedBookFile("story/source_finale.md");
    let previousEnding: Promise<string> | undefined;
    const readPreviousEnding = () => previousEnding ??= (async () => {
      const [previous] = chapterNumber > 1 ? await persistence.listChapters(bookId, chapterNumber - 1) : [];
      const text = previous?.objectPath ? await readCachedBookFile(previous.objectPath) : "";
      return splitChapterAgentCards(text ?? "").prose.trimEnd().slice(-800);
    })();
    const extraCharacterCache = new Map<string, Record<string, unknown> | null>();
    const readCharactersResource = async (names?: readonly string[]) => {
      const { roles, ...rest } = await readCharacters();
      if (!Array.isArray(roles)) return JSON.stringify({ roles, ...rest });
      if (!names?.length) {
        return JSON.stringify({ roles: roles.map(role => ({ name: role?.name, uid: role?.uid })) });
      }
      const matched = roles.filter(role => names.includes(role?.name));
      const foundNames = new Set(matched.map(role => String(role?.name ?? "")));
      const missing = names.filter(name => name && !foundNames.has(name));
      const supplemented: Record<string, unknown>[] = [];
      if (missing.length) {
        const uncached = missing.filter(name => !extraCharacterCache.has(name));
        if (uncached.length) {
          const sync = getAgentSync();
          const fetched = typeof sync?.readProfilesForObservation === "function"
            ? await sync.readProfilesForObservation(bookId, uncached.map(name => ({ name })), { signal: request.signal, assertActive: request.assertActive }).catch(() => [])
            : [];
          const byName = new Map(fetched.map(item => [String(item?.name ?? ""), item as Record<string, unknown>]));
          for (const name of uncached) extraCharacterCache.set(name, byName.get(name) ?? null);
        }
        for (const name of missing) {
          const hit = extraCharacterCache.get(name);
          if (hit) supplemented.push(hit);
        }
      }
      return JSON.stringify({ roles: [...matched, ...supplemented] });
    };
    let worldviewResourceCache: Promise<string> | undefined;
    const readWorldviewResource = () => worldviewResourceCache ??= (async () => {
      const [worldview, characters, ladders] = await Promise.all([
        readWorldview(),
        readCharacters().catch(() => ({})),
        readBookRealmLadders(bookId).catch(() => null),
      ]);
      const slimWorldview = dedupeWorldviewRoles(worldview, characters);
      return [JSON.stringify(slimWorldview), renderRealmLadders(ladders, 1500)].filter(Boolean).join("\n");
    })();
    const motherSourceCache = new Map<string, Promise<string>>();
    const readMotherSource = (query: string) => {
      let pending = motherSourceCache.get(query);
      if (!pending) {
        pending = sourceReferenceOrSkip({ ...sourceBinding, stage: "chapter",
          query, chapterStart: chapterNumber, chapterEnd: chapterNumber, signal: request.signal });
        motherSourceCache.set(query, pending);
      }
      return pending;
    };
    const bookMemoryCache = new Map<string, Promise<string>>();
    const readBookMemory = (query: string) => {
      const normalized = query.trim();
      let pending = bookMemoryCache.get(normalized);
      if (!pending) {
        pending = (async () => {
          const blocks: string[] = [];
          try {
            const pool = requirePool();
            const rows = await queryStrict<{ owner_user_id: string | null }>(
              "SELECT owner_user_id FROM book WHERE slug=$1",
              [bookId],
            );
            const ownerId = rows[0]?.owner_user_id;
            if (ownerId) {
              const { memoryIndex } = getMemoryRuntimePorts();
              const recalled = await recallBookMemory(
                new AgentMemoryStore(pool),
                { ownerId, domain: "book", domainId: bookId, branchKey: "main" },
                { chapterNumber, goal: normalized || activeChapter },
                { index: memoryIndex, decisionPort: null },
              );
              if (recalled.length > 0) {
                blocks.push("## 书内派生记忆与推演沉淀\n" + recalled.map(item => `- [${item.logicalKey}] ${item.brief}`).join("\n"));
              }
            }
          } catch { /* Non-blocking fallback if PG memory store is unavailable */ }
          if (this.options.createRetriever && normalized) {
            try {
              const retriever = this.options.createRetriever(bookDir);
              const retrieved = await retriever.retrieve({ query: normalized, task: activeChapter, maxEvidence: 6, beforeChapter: chapterNumber });
              if (retrieved.status !== "stale" && retrieved.evidence.length > 0) {
                blocks.push("## 前文索引查证片段\n" + retrieved.evidence.map(ev => `- [${ev.nodeId}] ${ev.reason}: ${ev.text}`).join("\n"));
              }
            } catch { /* Non-blocking fallback when novel index is not yet built */ }
          }
          return blocks.join("\n\n") || "当前查询未命中额外长期记忆或前文索引；请结合已提供的状态与章纲继续。";
        })();
        bookMemoryCache.set(normalized, pending);
      }
      return pending;
    };
    const resources = new Map<string, (args: { names?: readonly string[]; query?: string }) => Promise<string | null>>([
      ["book/style", readStyle],
      ["book/style-examples", readStyleExamples],
      ["book/state", async () => (await readState()).prompt],
      ["book/characters", args => readCharactersResource(args.names)],
      ["book/previous", readPreviousEnding],
      ["book/worldview", readWorldviewResource],
      ["book/simulation", async () => request.tianyanContext],
      ["book/memory", args => readBookMemory(args.query ?? "")],
      ["book/source-finale", readSourceFinale],
      ["book/mother-source", args => args.query?.trim() ? readMotherSource(args.query.trim())
        : Promise.resolve("请说明需要确认的母本事实或写法，在 query 中给出具体问题。")],
    ]);
    // Preload L1 (static writing skill + book style + summary spec), L2 (compact per-chapter continuity anchors),
    // and existing chapter/worldview metadata in ONE parallel batch to eliminate pre-TTFT serial I/O waterfalls.
    const [loadedWritingSkill, loadedStyle, summarySpec, loadedPreviousEnding, loadedState, { previousChapter, previousContent }] = await Promise.all([
      loadWritingSkill(),
      readStyle().catch(() => null),
      loadSummarySpec(),
      chapterNumber > 1 ? readPreviousEnding().catch(() => "") : Promise.resolve(""),
      readState().catch(() => undefined),
      persistence.listChapters(bookId, chapterNumber).then(async rows => {
        const previousChapter = rows.find(row => row.meta.number === chapterNumber);
        if (!previousChapter?.objectPath) return { previousChapter, previousContent: undefined };
        const previousContent = await readCachedBookFile(previousChapter.objectPath);
        if (previousContent === null) throw new Error(`未能读取第${chapterNumber}章的已存正文，可重试恢复。`);
        return { previousChapter, previousContent };
      }),
      readWorldview().catch(() => ({})),
    ]);
    const writingInstruction = language === "en"
      ? "Write the current confirmed chapter in English. Start with its Markdown chapter heading. Apply the author's latest instructions and return the chapter changes after the prose."
      : "按本章确认章纲与作者最新要求创作。第一行用 Markdown 标题写本章章号和章名，同次响应在正文后附本章变化。";
    // Preserve the identity of already-paid native sessions from the previous index-only prompt.
    const previousIndexOnlySystemPrompt = [
      [
        `# ${bookId} · 小说 Skill`,
        `## 本书资料索引
按已确认的本章章纲和作者要求，沿用本书文风，直接开写。遇到影响落笔的缺项，用 read_skill_resource 读取对应条目：
- 当前写法与作者选定的表达规范：SKILL.md。
- 人物完整档案：book/characters，传 names；当前状态与伏笔：book/state。
- 书内文风：book/style；表达例证：book/style-examples；上章结尾：book/previous。
- 世界设定与境界：book/worldview；复盘细则：${SKILL_FILE_NAMES.chapter_outline}。`,
        request.tianyanContext?.trim() ? "- 本章推演：book/simulation。" : "",
        `- 母本绑定：${sourceBinding.templateIds?.join("、") || "按本书已保存的绑定"}。正史终局：book/source-finale；查证片段：book/mother-source，传 query。`,
      ].filter(Boolean).join("\n\n"),
      writingInstruction,
    ].join("\n\n");
    const renderedWritingSkill = [renderSkill(loadedWritingSkill), strategyBlock].filter(Boolean).join("\n\n");
    // L1: Keep systemPrompt strictly static-first for cross-book and cross-chapter Prompt Cache hits.
    const bookSkillIndex = [
      writingInstruction,
      renderedWritingSkill,
      `## 本书资料索引（L3 按需查阅）
核心写法、上章结尾、本章状态、近期摘要、伏笔与出场人物核心卡（人设/能力/关系/境界/经历）已直接提供。常规章节信息齐全时请**零工具调用直接落笔**；仅当确实缺少某个未给出的具体细节且影响落笔时，在同一轮中**并行**调用 read_skill_resource 一次性取齐，避免分多轮逐条查询：
- 人物完整档案：book/characters，传 names（省略时返回名册）。
- 历史章节摘要与完整状态：book/state；世界设定与境界：book/worldview。
- 长期记忆与前文检索：book/memory，传 query。
- 表达例证：book/style-examples；正史终局：book/source-finale；复盘细则：${SKILL_FILE_NAMES.chapter_outline}。
- 母本查证片段：book/mother-source，传 query。`,
      loadedStyle?.trim() ? `## 本书文风指南\n${loadedStyle.trim()}` : "",
      sourceBinding.templateIds?.length ? `母本绑定：${sourceBinding.templateIds.join("、")}。` : "",
    ].filter(Boolean).join("\n\n");
    const systemPrompt = bookSkillIndex;
    const agentCardContract = chapterChangesProtocol(chapterNumber, summarySpec || undefined);
    const preflight = prepareWritingPreflight({ chapterNumber, language });
    // L2: Place book-static context strictly before per-chapter dynamic blocks to maximize cross-chapter KV prefix caching.
    const userPrompt = [
      originalIntentBlock,
      sourceBinding.direction !== originalIntent ? sourceBinding.direction : "",
      `${language === "en" ? "Confirmed chapter plan" : "本章已确认章纲"} · ${chapterNumber}\n${activeChapter}`,
      loadedPreviousEnding ? `上章结尾（承接参考）\n${loadedPreviousEnding}` : "",
      loadedState?.leanPrompt ? `本章状态、记忆与出场人物锚点（供正文与 <CHAPTER_CHANGES_JSON> 使用）\n${loadedState.leanPrompt}` : "",
      request.tianyanContext?.trim() ? `本章推演参考\n${request.tianyanContext.trim()}` : "",
      agentCardContract,
      feedback,
      authorBlock,
      request.expertBotPrompt?.trim() || "",
    ].filter(Boolean).join("\n\n");
    const previousIndexOnlyUserPrompt = [
      `${language === "en" ? "Confirmed chapter plan" : "本章已确认章纲"} · ${chapterNumber}\n${activeChapter}`,
      originalIntentBlock, sourceBinding.direction !== originalIntent ? sourceBinding.direction : "",
      feedback, authorBlock, chapterChangesProtocol(chapterNumber),
    ].filter(Boolean).join("\n\n");
    const writerMessages = [{ role: "system" as const, content: systemPrompt }, { role: "user" as const, content: userPrompt }];
    const requestInventory = inventoryWritingRequest({ chain: "chapter.writer", messages: writerMessages, blocks: [
      { id: "writer-skill", source: "book:novel-skill-index", role: "system", text: bookSkillIndex, protection: "protected" },
      { id: "agent-contract", source: "agent-card-contract", role: "user", text: agentCardContract, protection: "protected" },
      { id: "chapter-outline", source: "confirmed-active-chapter", role: "user", text: activeChapter, protection: "protected" },
      ...(originalIntent ? [{ id: "original-intent", source: "author", role: "user", text: originalIntent, protection: "protected" as const }] : []),
      ...(authorInstruction ? [{ id: "author-instruction", source: "author", role: "user", text: authorInstruction, protection: "protected" as const }] : []),
      ...(feedback ? [{ id: "review-feedback", source: "review", role: "user", text: feedback, protection: "protected" as const }] : []),
    ] });
    const tracedPreflight = { ...preflight, trace: { ...preflight.trace, requestInventory } };
    // Debug preflight trace must not add S3/PG latency onto TTFT.
    void observeExecutionSpan('chapter.prepare-trace', prepareScope, () =>
      saveWritingPreflightTrace(bookDir, tracedPreflight, systemPrompt, writerMessages[1]!.content),
    ).catch(() => undefined);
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
          chapterIntent: reviewIntent, parentExecution: request.parentExecution,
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
    const generation = String(request.input.creationGenerationRevision ?? draftKey.generationRevision);
    const identity = { generationRevision: generation, messages: writerMessages, promptContext,
      formalBefore: { path: previousChapter?.objectPath ?? null, content: previousContent ?? null }, parent: request.parentExecution
        ? { workflowId: request.parentExecution.workflowId, stepId: request.parentExecution.stepId } : undefined };
    const legacyIdentity = async () => ({ generationRevision: identity.generationRevision,
      messages: [{ role: "system", content: previousIndexOnlySystemPrompt },
        { role: "user", content: previousIndexOnlyUserPrompt }],
      promptContext,
      formalBefore: identity.formalBefore, parent: identity.parent });
    recordExecutionSpan('chapter.prepare-ready',preparationStarted,prepareScope);
    // 重试:草稿行里整篇正文还在,直接复用;否则跑会话(会话内部另有 PG 侧付费草稿恢复)。
    if (canReuseWriter) report?.({ stage: "writer", status: "done", message: "已恢复本章保存的正文草稿结果。", reusedFrom: "chapter_draft" });
    let generated: { content: string; usage: import("../workflow/contracts.js").WorkflowUsage; reviewEvidence?: ReviewEvidenceReport } = canReuseWriter && draft
      ? { content: reusedDraftSyntax?.content ?? draft.content, usage: { tokens: 0, costUsd: 0 } }
      : await withLlmCallScope({ stage: "chapter.agent-writer" }, async () => {
      const result = await runChapterWritingSession({
        context: this.context, bookId: String(request.input.bookId), chapterNumber: Number(request.input.chapterNumber),
        language, targetLength: chapterWordCount, instructions: systemPrompt, materials: writerMessages[1]!.content,
        temperature: await writerTemperature(), signal: request.signal, assertActive: request.assertActive,
        ...(request.parentExecution ? { identity, attempt: request.parentExecution.attempt,
          workflowRequest: {
            generation,
            id: `${request.parentExecution.workflowId}:${request.parentExecution.stepId}:${request.parentExecution.attempt}`,
          },
          ...(request.parentExecution.attempt > 1 || request.priorRequestIds?.length ? { legacyIdentity } : {}) } : {}),
        priorRequestIds: request.priorRequestIds,
        initialDraft: previousContent ?? undefined,
        skipFormatRepair: regenerated,
        repairPendingMetadata,
        indexedBookMaterials: true,
        check, normalize: async (draft, targetLength = chapterWordCount) => {
          const normalized = await this.normalizeChapterLength(draft, targetLength, language, reviewIntent, request.signal);
          if (normalized.usage) toolUsage = mergeWorkflowUsage(toolUsage, normalized.usage);
          return normalized;
        },
        extraTools: [...(this.options.referenceTools ?? []), {
          name: "read_skill_resource", label: "读取 Skill 资源", replay: "safe" as const,
          description: "从当前小说 Skill 的资料索引读取一项材料。人物档案用 names 指定名字，母本检索用 query 指定问题。长资源可按 nextCursor 分页。",
          parameters: Type.Object({ path: Type.String(), cursor: Type.Optional(Type.Integer({minimum:0})),
            names: Type.Optional(Type.Array(Type.String())), query: Type.Optional(Type.String()) }),
          execute: async (_id: string, params: unknown): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }> => {
            const args = params as {path:string;cursor?:number;names?:readonly string[];query?:string};
            // 用户订阅的技能包资源永远优先：作者指定用什么就用什么。找不到（或没订阅）
            // 再兜底内置——包内 skills/ 白名单文件（SKILL_FILE_NAMES 合法文件名，防任意路径读）。
            const path = args.path.trim();
            let text: string | null;
            const indexed = resources.get(path);
            if (path === "SKILL.md") {
              text = renderedWritingSkill;
            } else if (indexed) {
              text = await indexed(args);
            } else {
              const resource = await readSelectedSkillResource(path, args.cursor);
              if (resource) return { content: [{ type: "text", text: JSON.stringify(resource) }], details: resource };
              if (path === SKILL_FILE_NAMES.chapter_outline) {
                text = renderSkill(await loadChapterOutlineSkill());
              } else if (Object.values(SKILL_FILE_NAMES).includes(path)) {
                text = readFileSync(join(SKILLS_ROOT, path), "utf8");
              } else {
                // An author may name a book file directly. Follow the exact path through the same reader.
                text = await readCachedBookFile(path);
              }
            }
            if (!text?.trim()) {
              return { content: [{ type: "text", text: "当前条目暂无可用材料。可按 SKILL.md 中的引用选择相关资料，或依据已确认章纲继续。" }], details: null };
            }
            const cursor = args.cursor ?? 0;
            const page = { path, content: text.slice(cursor, cursor + 12000), totalChars: text.length,
              nextCursor: cursor + 12000 < text.length ? cursor + 12000 : null };
            return { content: [{ type: "text", text: JSON.stringify(page) }], details: page };
          },
        }, {
          name: "compose_context", label: "整理写作资料", replay: "safe",
          description: "按具体缺项读取本书资料。state 为当前状态、档案引用与伏笔；worldview 为设定与境界；characters 按 names 中的人名取档案，省略时仅返回名册；previous 为上一章结尾；simulation 为本章推演。",
          parameters: Type.Object({ section: Type.Optional(Type.Union([
            Type.Literal("state"), Type.Literal("worldview"), Type.Literal("characters"),
            Type.Literal("previous"), Type.Literal("simulation"),
          ])), names: Type.Optional(Type.Array(Type.String())) }),
          execute: async (_id, args) => {
            const section = (args as { section?: string }).section ?? "state";
            let text: string;
            switch (section) {
              case "worldview": text = await readWorldviewResource(); break;
              case "characters": text = await readCharactersResource((args as { names?: string[] }).names); break;
              case "simulation": text = request.tianyanContext; break;
              case "previous": text = await readPreviousEnding(); break;
              default: text = (await readState()).prompt;
            }
            return { content: [{ type: "text", text }], details: { section } };
          },
        }, {
          name: "retrieve_source_reference", label: "查阅母本素材", replay: "safe",
          description: "按当前写作问题检索已绑定母本的相关章节卡、写法与循环素材；不需要时可跳过。",
          parameters: Type.Object({ query: Type.String() }),
          execute: async (_id, args) => {
            const source = await readMotherSource(String((args as { query: string }).query));
            return { content: [{ type: "text", text: source || "没有可用母本材料。可依据已确认章纲继续。" }], details: { available: Boolean(source) } };
          },
        }],
      });
      return { ...result, usage: mergeWorkflowUsage(result.usage, toolUsage), ...(reviewEvidence ? { reviewEvidence } : {}) };
      });
    if (!canReuseWriter || (draft && generated.content !== draft.content)) {
      // 付费正文第一时间进草稿行(短事务):此后任何一步崩,重试都零模型费。
      await saveChapterDraft({ ...draftKey, content: generated.content, inputDigest: await draftDigest() });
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
    const changes = parseChapterChanges(generated.content,{chapterNumber,profiles:await (profiles ??= readProfiles()),hookIds:(await readState()).hookIds});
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
