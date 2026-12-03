import type { ExportCategory } from "./deconstruction-export.js";
import { readCurrentCharacterProfileForGraph } from "./agent-profile-read.js";
import { withDeconstructionIndexPause } from "./deconstruction-index-pause.js";
import { readWorkShareGraph, type WorkShareGraph } from "./work-share-graph.js";
import { extractAndStoreRealmLadder, readStoredCycles } from "./realm-ladder-extract.js";
import { requestThinkingOverride, withRequestThinkingOverride, parseRealmLadders } from "@skoob/core";
import { readEntityDossier, type EntityDossier } from "./entity-dossier.js";
import { novelSkillService } from "./novel-source-service.js";
import { withCostContext, chapterFileName, type DeconstructionExecution, type DeconstructionExecutionOrigin } from "@skoob/core";
import { createCostRun, finishCostRun, readDeconstructionExecution, listChapters, readBookCreationThinking } from "@skoob/core/db";
import { createAnalysisCheckpointStore } from "./deconstruction-analysis-store.js";
import { readDeconstructionState, assertDeconstructionRecordActive } from "@skoob/core/db";
import { assertDeconstructionPublicationEditable } from "./deconstruction-access.js";
import { contributionGraphId } from "./template-contributions.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { currentIdentity, featureAllowedInContext } from "./auth-context.js";
import { requirePool, listCapabilities, deleteCapability, query, queryStrict } from "@skoob/core/db";
import {
  TianwangNovelIndexSchema,
  TianwangNovelIndexStore,
  createTianwangNovelIndex,
  TianwangIndexVolumeSchema,
  flattenTianwangIndexBranches,
  tianwangIndexBranchForChapter,
} from "@skoob/tianwang";
import {
  AgentSync,
  currentUserId,
  getBookPersistence,
  saveBookPromptReferences,
  type PromptContext,
  type PromptRef,
  ArtifactStore,
  ChapterMetaSchema,
  DECONSTRUCTION_STAGE_IDS,
  CreationFoundationAgent,
  CreationLoopService,
  KnowledgeGraphProjectionSchema,
  Neo4jKnowledgeGraphStore,
  StateManager,
  TianwangDeconstructionAgent,
  TianwangDeconstructionResultSchema,
  PgWorkflowEventStore,
  WorkflowHarness,
  WorkflowVersionConflictError,
  createCreationLoopExecutors,
  createFoundationHandlers,
  createLLMClient,
  createIntentHandler,
  createSkillRegistry,
  loadConfiguredCapabilitySkills,
  projectWorkflow,
  isWorkflowAutomaticallyRunnable,
  countAutomaticWorkflowResumes,
  readWorkflowPlan,
  type CreationFoundationPort,
  type CreationLoopStartInput,
  type CreationLoopStepExecution,
  type NovelTemplateStage,
  type BookTemplateGraphPort,
  type KnowledgeGraphNeighbor,
  type KnowledgeGraphNode,
  type KnowledgeGraphProjection,
  type KnowledgeGraphSimulationProjection,
  type PersistedWorkflowEvent,
  type ProjectConfig,
  type TianwangLicense,
  type WorkflowReview,
  type WorkflowSnapshot,
  type WorkflowStepExecutor,
 } from "@skoob/core";
import type { TianyanPipelinePort } from "@skoob/engine-contracts";
import {
  buildTianwangIndexWorkflowPlan,
  createTianwangIndexWorkflowExecutor,
} from "./tianwang-index-workflow.js";
import {
  createTianwangRetrieval,
  type TianwangRetrievalOverrides,
} from "@skoob/tianwang";
import { TianwangWorker } from "./tianwang-worker.js";
import { startDeconstructionRun, planDeconstructionChapterRepair, DEFAULT_LLM_CONCURRENCY, type StartDeconstructionRunInput } from "./deconstruction-run.js";
import { findPublishedSkillId } from "./deconstruction-record.js";
import { generateDeconstructionStyleAsset } from "./style-asset.js";
import {
  listDeconstructionStates, readDeconstructionDetail,
  synthesizePlatformDeconstructionView,
  listAssetCategories, readAssetPage,
  type DeconstructionSummaryView, type DeconstructionView,
  type AssetCategory, type AssetItem,
} from "./deconstruction-view.js";
import {
  failDeconstruction, resetDeconstruction, pauseDeconstruction, clearDeconstructionPause, readDeconstructionPauseVersion, claimDeconstructionExecution, advanceStage, emitDeconstructionActivity,
  type ResetOutcome,
} from "@skoob/core/db";
import type { AgentCardOutcome } from "@skoob/core";
import { sourceIndexIO } from "./tianwang-source-io.js";
import { readAnalysisFile, putAnalysisFile, readSourceRow, findExistingDeconstruction, withSourceStoreSignal, GeneralAgentError } from "@skoob/core/db";

const DeconstructionPromptStateSchema = z.object({
  ownerUserId: z.string().min(1), workflowId: z.string().min(1), bookId: z.string().min(1),
  sourceId: z.string().min(1).optional(), sourceRevision: z.string().min(1),
  refs: z.array(z.object({ kind: z.enum(["prompt-template", "prompt-template-once"]), id: z.string().min(1) })),
  genre: z.string().optional(), platformDefaults: z.boolean().optional(),
});

export type StudioWorkflowKind = "novel-index" | "deconstruction" | "creation-loop";

export interface StudioWorkflowClassification {
  readonly supported: true;
  readonly kind: StudioWorkflowKind;
  readonly bookId: string;
  readonly status: WorkflowSnapshot["status"];
  /** 上次成功推进之后连续恢复了几次（见 countConsecutiveResumes）。 */
  readonly consecutiveResumes: number;
}

export interface TianwangIndexGraph {
  readonly nodes: ReadonlyArray<{
    readonly id: string;
    readonly kind: "document" | "section" | "chapter";
    readonly label: string;
  }>;
  readonly edges: ReadonlyArray<{
    readonly id: string;
    readonly source: string;
    readonly target: string;
    readonly kind: "contains";
  }>;
  readonly indexedNodes: number;
  readonly visibleIndexedNodes: number;
}

export type TianwangKnowledgeGraphStatus =
  | { readonly status: "available" }
  | {
      readonly status: "unavailable";
      readonly reason: "not_configured" | "invalid_configuration" | "unreachable";
      readonly message: string;
    };

export interface StudioKnowledgeGraphStore {
  verifyConnectivity(): Promise<void>;
  initializeSchema(): Promise<void>;
  replaceProjection(projection: KnowledgeGraphProjection): Promise<{
    readonly nodeCount: number;
    readonly edgeCount: number;
  }>;
  replaceSimulationProjection(projection: KnowledgeGraphSimulationProjection): Promise<{
    readonly nodeCount: number;
    readonly edgeCount: number;
  }>;
  getGraph(graphId: string): Promise<KnowledgeGraphProjection | null>;
  getNode(graphId: string, nodeId: string): Promise<KnowledgeGraphNode | null>;
  neighbors(graphId: string, nodeId: string, limit?: number): Promise<ReadonlyArray<KnowledgeGraphNeighbor>>;
  close(): Promise<void>;
}

export class TianwangKnowledgeGraphUnavailableError extends Error {
  readonly code = "TIANWANG_KNOWLEDGE_GRAPH_UNAVAILABLE";
  readonly reason: Exclude<TianwangKnowledgeGraphStatus, { readonly status: "available" }>["reason"];

  constructor(status: Exclude<TianwangKnowledgeGraphStatus, { readonly status: "available" }>) {
    super(status.message);
    this.name = "TianwangKnowledgeGraphUnavailableError";
    this.reason = status.reason;
  }
}

/**
 * 已拆完的书没有可续跑的进度。以前这里静默 `return true`，接口回「已续跑」而什么都没发生；
 * 缺章走「补拆」、重做档案走「补档」，两条路都在，不许用假成功糊过去。
 */
export class DeconstructionAlreadyReadyError extends Error {
  readonly code = "DECONSTRUCTION_ALREADY_READY";
  constructor(slug: string) {
    super(`《${slug}》已拆完，没有可续跑的进度；缺章请用「补拆」，重做档案请用「补档」。`);
    this.name = "DeconstructionAlreadyReadyError";
  }
}

/**
 * 这本书的执行锁被占着（拆书或补拆正在跑），同一时间只许一轮写图谱。
 * 与 core 的 DeconstructionBusyError（状态机某一关已占用）不是一回事：这里看的是进程级执行锁，
 * ready 书补拆时状态机并不占关，只有锁能说明「有人在写」。
 */
export class DeconstructionExecutingError extends Error {
  readonly code = "DECONSTRUCTION_EXECUTING";
  constructor(message: string) {
    super(message);
    this.name = "DeconstructionExecutingError";
  }
}

/** 页面「补拆」的即时回执：对账结果 + 是否已在后台开始逐章补拆。 */
export interface DeconstructionChapterRepairTicket {
  readonly started: boolean;
  /** 本次要补拆的章号（模型侧失败，含刚补标记的悬空章）。 */
  readonly retryable: ReadonlyArray<number>;
  /** 原文无实质内容、不发模型的章。 */
  readonly permanent: ReadonlyArray<{ readonly chapter: number; readonly reason: string }>;
  readonly message: string;
}

export interface StudioTianwangRuntimeOptions {
  /**
   * 事件存储。不传就连全局连接池（生产路径）。
   *
   * 注入点存在的意义是让工作流测试跑在独立 schema 上 —— 事件表名与生产一致，
   * SQL 一个字不改，测试之间又互不可见。
   */
  readonly eventStore?: PgWorkflowEventStore;
  readonly projectRoot: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly knowledgeGraphStore?: StudioKnowledgeGraphStore;
  loadConfig(): Promise<ProjectConfig>;
  readonly now?: () => Date;
  readonly ownerId?: string;
  readonly leaseMs?: number;
  readonly pollIntervalMs?: number;
  readonly retrieval?: TianwangRetrievalOverrides;
  /**
   * 统一模型解析（server 注入 resolveAgentLLM）。
   *
   * 不给的话拆书会退回 `createLLMClient(config.llm)`——那是 skoob.json 的项目
   * 默认，与对话/写书走的服务解析**不是同一套**。实测拆《苟在初圣魔门当人材》
   * 时对话正常、拆书直接连不上，就是因为两条路径的配置不一致。
   */
  readonly resolveLLM?: (sourceId?: string) => Promise<{
    readonly client: ReturnType<typeof createLLMClient>;
    readonly model: string;
  }>;
  /** 创作恢复使用作品主人的身份及该书确认的模型，不走拆书批量模型。 */
  readonly runAsBookOwner?: <T>(bookId: string, run: () => Promise<T>) => Promise<T>;
  readonly runAsSourceOwner?: <T>(sourceId: string, run: () => Promise<T>) => Promise<T>;
  readonly resolveCreationLLM?: (bookId: string) => Promise<{
    readonly client: ReturnType<typeof createLLMClient>;
    readonly model: string;
  }>;
  /** 图谱落库端口(server 注入 graphBuilder.upsertBook):拆书完成即落图谱(写书=拆书同一套)。 */
  readonly graphPort?: BookTemplateGraphPort;
  /**
   * 裸图谱读写端口（server 注入 `engine.neo4j`）。
   *
   * 七师编排器要直接建 Graph/Volume/Chapter/Entity 节点并回读计数，
   * `graphPort` 那种"落一本书"的高层接口做不到。懒加载：引擎本身就是
   * 按需创建的，拆书没开始时不该为它连一次 Neo4j。
   */
  readonly getGraph?: () => Promise<DeconstructionGraphPort>;
  /**
   * skill 发布后的登记回调（server 注入：Skill 镜像/拆书设定入图谱资产库）。
   *
   * 发布本身已改为**新流程在 deconstruction-run 里从图谱装配**（发布链
   * 不再依赖老流程产物）；这个回调只做发布之后的库内登记。skillId 是
   * 统一 skill 的真实 id（novel-source-…），登记与读取都用它，不用 slug 猜路径。
   */
  readonly publishDeconstructionSkill?: (
    input: { readonly slug: string; readonly graphId: string; readonly skillId?: string },
  ) => Promise<number>;
  /** 模板登记 + 母本入对象存储（server 注入 persistDeconstructionRecord）。 */
  readonly registerDeconstructionAsset?: (
    input: { readonly slug: string; readonly graphId: string; readonly skillId?: string },
  ) => Promise<void>;
  /**
   * 拆书开工（server 注入：立模板户口 + 置「拆书中」）。
   *
   * **允许抛**：PG 是状态的唯一事实源，登记不上就不该开工——否则会烧几个
   * 小时的模型开销跑一次对谁都不可见的拆书。也用它做重复开工的去重
   * （状态在库里，不靠进程内存：内存那套一重启就失效）。
   */
  readonly onDeconstructionStarted?: (book: {
    readonly slug: string; readonly title: string; readonly author?: string;
    /** 已知章数，写进 stage_total，前端立刻有分母可显示。 */
    readonly chapterCount?: number;
  }) => Promise<void>;
  readonly resolveDeconstructionExpert?: (input: {
    ownerId:string;slug:string;title:string;runId:string;stage:string;
  }) => Promise<{prompt:string;onDelivered?:()=>void}|undefined>;
  /**
   * 生成 14 字段智能体档案。
   *
   * 用 generateCardResult 而不是 generateCard：前者区分「模型调用失败」（可重试）
   * 与「质量不达标」（重试无益）。都退化成 null 的后果实测过——21 个角色 0 张卡，
   * 静悄悄地"成功"了。
   */
  readonly agentCardFactory?: (
    bookId: string,
    entity: {
      readonly name: string; readonly entityType: string;
      readonly plot_weight?: number; readonly context?: string;
    },
  ) => Promise<AgentCardOutcome>;
  createFoundationPort?(config: ProjectConfig): Promise<CreationFoundationPort>;
  readonly onError?: (error: Error, workflowId: string) => void;
  /**
   * 天衍创作流水线(统一体系 B1/B2):由 server 注入,内部懒加载天衍引擎。
   * startCreationLoop 在七步启动前先跑 本体→建图→仿真,并把 simDir/graphId
   * 注入七步;handlers 装配 planCycle/enhanceGraph/reviseChapter 钩子。
   * 未提供时保持旧行为(无天衍流水线,LLM 直出)。
   */
  readonly tianyanPipeline?: TianyanPipelineFactory;
}

/**
 * 天衍创作流水线端口:契约来源 @skoob/engine-contracts(与 Remote adapter 同型)。
 * 保留旧名称作为别名,避免大面积改动既有调用点。
 */
export type TianyanPipelineFactory = TianyanPipelinePort;

export interface StartNovelIndexInput {
  readonly workflowId: string;
  readonly bookId: string;
}

interface DeconstructionExecutionBinding {
  readonly thinking?: boolean;
  readonly onExecutionStarted?: (execution: DeconstructionExecution) => Promise<DeconstructionExecutionOrigin | undefined>;
}

export interface StartDeconstructionInput extends DeconstructionExecutionBinding {
  readonly promptRefs?: ReadonlyArray<PromptRef>;
  readonly workflowId: string;
  readonly bookId: string;
  readonly author: string;
  readonly license: TianwangLicense;
  readonly version: string;
  readonly genres: ReadonlyArray<string>;
  readonly stages: ReadonlyArray<NovelTemplateStage>;
  /** 只分析前 N 章；完整母本与章节骨架保留，分析门禁按本轮范围判。 */
  readonly chapterLimit?: number;
  readonly chapterNumbers?: readonly number[];
}

/** 裸图谱读写端口（新编排器建骨架、落实体、回读计数都靠它）。 */
export interface DeconstructionGraphPort {
  executeWrite(cypher: string, params?: Record<string, unknown>): Promise<unknown>;
  executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]>;
}

/**
 * 拆书已起 —— 立即返回的回执。
 *
 * 不返回 WorkflowSnapshot：新流程没有 workflow_events，也就没有快照。
 * 调用方拿到 slug 之后按 `book_catalog` 轮询进度。
 */
export interface DeconstructionStarted {
  readonly slug: string;
  readonly title: string;
  readonly chapterCount: number;
  /** 起始阶段，恒为 stored（入库师是第一关）。 */
  readonly stage: "stored" | "ready";
}

export interface StartSourceDeconstructionInput extends DeconstructionExecutionBinding {
  readonly newAttempt?: boolean;
  readonly promptRefs?: ReadonlyArray<PromptRef>;
  readonly workflowId: string;
  readonly sourceId: string;
  readonly license: TianwangLicense;
  readonly version: string;
  readonly genres: ReadonlyArray<string>;
  readonly stages: ReadonlyArray<NovelTemplateStage>;
  /** 只分析前 N 章；完整母本与章节骨架保留，分析门禁按本轮范围判。 */
  readonly chapterLimit?: number;
  readonly chapterNumbers?: readonly number[];
}

export interface StudioTianwangRuntime {
  readShareGraph?(id: string, source: "decon" | "book"): Promise<WorkShareGraph | null>;
  setCreationLoopRunner?(run: (workflowId: string, bookId: string) => Promise<WorkflowSnapshot>): void;
  start(): Promise<void>;
  tick(): Promise<void>;
  poll?(): Promise<void>;
  close(): Promise<void>;
  listWorkflowIds(): Promise<ReadonlyArray<string>>;
  listRunnableWorkflowIds(): Promise<ReadonlyArray<string>>;
  classifyWorkflow(workflowId: string): Promise<StudioWorkflowClassification | undefined>;
  readWorkflow(workflowId: string, view?: "state"): Promise<WorkflowSnapshot>;
  readExecutionModel: PgWorkflowEventStore["readExecutionModel"];
  readEvents(workflowId: string, after?: number): Promise<ReadonlyArray<PersistedWorkflowEvent>>;
  knowledgeGraphStatus(): TianwangKnowledgeGraphStatus;
  runNext(workflowId: string): Promise<WorkflowSnapshot>;
  startNovelIndex(input: StartNovelIndexInput): Promise<WorkflowSnapshot>;
  readBookIndex(bookId: string): Promise<{ readonly index: unknown | null; readonly workflow: WorkflowSnapshot | null }>;
  /**
   * 起一次拆书（七师流水线）。
   *
   * 与老流程的区别：**立即返回**，实际拆解在后台跑几小时。进度不在
   * workflow_events 里，在 `book_catalog`（stage / stage_done / failed_stage）
   * 与图谱本身——按「七位师傅 + 18 道门禁」读，不按步骤读。
   */
  startSourceDeconstruction(input: StartSourceDeconstructionInput): Promise<DeconstructionStarted>;
  startDeconstruction(input: StartDeconstructionInput): Promise<DeconstructionStarted>;
  /** 全部拆书任务（师傅形态，列表页用）。 */
  listDeconstructions(): Promise<ReadonlyArray<DeconstructionSummaryView>>;
  /** 一本书的完整拆书视图：七位师傅各自的状态、产出与门禁。 */
  readDeconstruction(slug: string, includeAssets?: boolean, includeExecution?: boolean): Promise<DeconstructionView | null>;
  /** 把卡死的拆书放回可重拆状态。判据是「多久没动」，不是光看状态。 */
  resetDeconstruction(slug: string, force?: boolean): Promise<ResetOutcome>;
  /** 左栏的资产目录：这本书拆出了哪些类别、各多少条。 */
  listAssetCategories(slug: string): Promise<ReadonlyArray<AssetCategory>>;
  /** 翻一整类资产（点开左栏某一类后中间铺的内容）。 */
  readAssetPage(slug: string, kind: string, offset?: number): Promise<{
    readonly items: ReadonlyArray<AssetItem>; readonly total: number;
  }>;
  readAssetExport(slug: string): Promise<readonly ExportCategory[]>;
  readEntityDossier(slug: string, entityId: string): Promise<EntityDossier | null>;
  /**
   * 补提炼境界天梯：天梯师上线前拆完的书，用已拆出的循环与头部角色跑一次天梯师。
   * 返回主线天梯的名字与级数；`null` = 这本书没有升级线。
   */
  extractRealmLadder(slug: string): Promise<{ readonly name: string; readonly tiers: number } | null>;
  /** 叫停：编排器在下一个检查点干净地停下，进度保留。 */
  pauseDeconstruction(slug: string, expectedExecutionId?: string): Promise<boolean>;
  /** 续跑：清掉暂停标记并从当前进度接着拆（已完成的章不会重做）。已拆完的书抛 DeconstructionAlreadyReadyError。 */
  resumeDeconstruction(slug: string, scope?: DeconstructionExecutionBinding & { background?: boolean; additionalChapters?: number; remaining?: boolean; replayProfiles?: boolean; chapterNumbers?: readonly number[]; promptRefs?: ReadonlyArray<PromptRef>; workflowId?: string }): Promise<void | boolean>;
  /**
   * 页面「补拆」：对账范围内每一章——悬空章补标记、原文无内容的登记 permanent——
   * 再在后台逐章补拆可补偿的章。只补章纲和出场实体，不进七师流水线、不动 stage。
   * 正在拆解或补拆时抛 DeconstructionExecutingError。
   */
  repairDeconstructionChapters(slug: string, selection?: { thinking?: boolean }): Promise<DeconstructionChapterRepairTicket>;
  queryNovelSkill(input: { readonly skillId: string; readonly query: string; readonly limit: number }): Promise<unknown>;
  readNovelSkillAsset(input: { readonly skillId: string; readonly assetId: string }): Promise<unknown>;
  readNovelSkillEvidence(input: { readonly skillId: string; readonly nodeId: string; readonly maxCharacters: number; readonly offset?: number }): Promise<unknown>;
  exploreNovelSkillGraph(input: { readonly skillId: string; readonly nodeId: string }): Promise<unknown>;
  listNovelSkills(): Promise<ReadonlyArray<{ readonly skillId: string; readonly name: string; readonly sourceBookId: string }>>;
  startCreationLoop(input: CreationLoopStartInput): Promise<WorkflowSnapshot>;
  review(workflowId: string, stepId: string, review: WorkflowReview): Promise<WorkflowSnapshot>;
  resume(workflowId: string, options?: { background?: boolean }): Promise<WorkflowSnapshot>;
  cancel(workflowId: string): Promise<WorkflowSnapshot>;
}

/**
 * 单批的 token 预算。
 *
 * **按 token 分批，不按章节数**：母本章节长短差异极大（网文短章 2KB、
 * 传统长章 15KB+），固定章节数必然两头不讨好——
 * 实测《苟在初圣魔门当人材》单章均 7.5KB，固定 30 章 ≈ 11 万 token 直接把
 * 请求撑爆、服务端掐断连接；换成短章的书，同样 30 章又浪费了大半上下文。
 *
 * 3 万 token 是给 128K 上下文模型留的保守值：正文之外还有提示词、
 * 每章的 evidence 元数据，以及每章一张卡的 JSON 输出。
 */
const CHAPTER_TOKEN_BUDGET = Math.max(
  4_000,
  Number(process.env.SKOOB_TIANWANG_CHAPTER_TOKEN_BUDGET) || 30_000,
);
/** 无论预算多大都不超过这个章节数——批太大时模型容易漏章。 */
const CHAPTER_BATCH_MAX = Math.max(
  1,
  Number(process.env.SKOOB_TIANWANG_CHAPTER_BATCH_MAX) || 12,
);

/**
 * 中英混排的粗略 token 估算。
 *
 * 中文约 1 字 ≈ 1 token，英文约 4 字符 ≈ 1 token。拆书母本以中文为主，
 * 按「中文字数 + 其余字符/4」估，偏保守（宁可批小一点也不要撑爆）。
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x3400 && code <= 0x9fff) cjk += 1;
  }
  return cjk + Math.ceil((text.length - cjk) / 4);
}


/**
 * 读索引的分母信息（共多少章、多少卷）。
 *
 * 拆书视图要拿它当门禁的期望值。读不到就返回 0——那时候门禁会如实显示
 * 「章骨架 期望 0 章」，比整页崩掉好：用户至少能看出是索引还没建。
 */
async function readSourceIndexMeta(
  projectRoot: string, slug: string,
): Promise<{ chapters: number; volumes: number; sourceRevision: string }> {
  try {
    // 索引在对象存储里（母本不再有本机目录）。bookDir 只用来满足签名，
    // 真正的读写走注入的 io。
    const index = TianwangNovelIndexSchema.parse(
      await new TianwangNovelIndexStore(projectRoot, sourceIndexIO(slug)).load(),
    );
    const volumes = new Set(
      index.chapters
        .map((c) => (c as { volume?: string }).volume)
        .filter((v): v is string => Boolean(v)),
    );
    return {
      chapters: index.chapters.length,
      volumes: volumes.size,
      sourceRevision: index.sourceRevision,
    };
  } catch {
    return { chapters: 0, volumes: 0, sourceRevision: "" };
  }
}

/** 目录始终读取全书，并保留上传材料中的原标题。 */
async function readChapterCatalog(slug: string) {
  const raw = await readAnalysisFile(slug, "chapters/index.json");
  if (!raw) return undefined;
  const chapters = ChapterMetaSchema.array().parse(JSON.parse(raw));
  const traceRaw = await readAnalysisFile(slug, "general-source-trace.json");
  const titles = new Map<number, string>((traceRaw ? JSON.parse(traceRaw).chapterMap : [])?.map((chapter: { number: number; title: string }) => [chapter.number, chapter.title]));
  return chapters.map(chapter => ({ ...chapter, title: titles.get(chapter.number) ?? chapter.title }));
}

/** 新上传与旧失败任务都先补齐索引，所有派生文件留在母本的对象前缀内。 */
async function prepareSourceIndex(input: {
  sourceId: string; title: string; sourceRevision: string; bookDir: string;
}) {
  const io = sourceIndexIO(input.sourceId);
  const store = new TianwangNovelIndexStore(input.bookDir, io);
  const raw = await readAnalysisFile(input.sourceId, "story/index/tianwang-index.v2.json");
  if (raw !== null) {
    const index = TianwangNovelIndexSchema.parse(JSON.parse(raw));
    if (index.bookId !== input.sourceId) throw new Error("拆书索引不属于当前母本。");
    return io;
  }
  const chapters = ChapterMetaSchema.array().min(1).parse(JSON.parse(await io.readSource("chapters/index.json")))
    .sort((a, b) => a.number - b.number);
  const pages = [];
  for (const chapter of chapters) {
    // 用入库时记下的实际文件名；老书没有记录时按同一个规则现算（chapter-file.ts，全仓唯一）。
    const sourcePath = `chapters/${chapter.fileName ?? chapterFileName(chapter.number, chapter.title)}`;
    const content = await store.readSource(sourcePath);
    pages.push({
      page: pages.length + 1, kind: "chapter" as const, chapterNumber: chapter.number,
      title: chapter.title, sourcePath, startOffset: 0, endOffset: content.length, content,
    });
  }
  const volumesRaw = await readAnalysisFile(input.sourceId, "volumes.json");
  const volumes = TianwangIndexVolumeSchema.array().parse(JSON.parse(volumesRaw ?? "[]"));
  await store.save({
    ...createTianwangNovelIndex({ bookId: input.sourceId, title: input.title, pages, volumes }),
    // 清单、证据和页面验收必须指向同一母本修订，不能另用章节拼接的哈希。
    sourceRevision: input.sourceRevision,
  });
  return io;
}

export async function createStudioTianwangRuntime(
  options: StudioTianwangRuntimeOptions,
): Promise<StudioTianwangRuntime> {
  const now = options.now ?? (() => new Date());
  // 产物进对象存储（键含 workflowId），与创作七步同一套，不再各有一个磁盘根。
  const artifactStore = new ArtifactStore();
  // 事件日志在 Postgres：工作流的全部事实（拆到第几批、哪步失败、恢复过几次）。
  // 原来落在 .skoob/workflow.db，单机文件——换台机器接不上，多进程抢不到 lease。
  const eventStore = options.eventStore ?? new PgWorkflowEventStore({ pool: requirePool(), now });
  const retrieval = createTianwangRetrieval(options.environment ?? process.env, options.retrieval);
  // 母本查询：全进程共用的那一个（novel-source-service 装配）。
  const novelSkillTools = novelSkillService();
  const knowledgeGraph = await initializeKnowledgeGraph(options);
  const ownerId = options.ownerId ?? `tianwang-${process.pid}-${randomUUID()}`;
  const leaseMs = options.leaseMs ?? 300_000;
  const activeHarnesses = new Map<string, WorkflowHarness>();
  const verifiedArtifactDigests = new Set<string>();
  let closed = false;

  let creationLoopRunner: ((workflowId: string, bookId: string) => Promise<WorkflowSnapshot>) | undefined;
  const runtime: StudioTianwangRuntime = {
    setCreationLoopRunner: (run) => { creationLoopRunner = run; },
    start: () => worker.start(),
    tick: () => worker.tick(),
    poll: () => worker.poll(),
    async close() {
      if (closed) return;
      closed = true;
      /**
       * 释放本进程持有的所有 lease。
       *
       * 不释放的话，重启后新进程要等 lease 自然过期（5 分钟）才能接手，
       * 期间 worker 每轮都撞 "is leased by another worker"。
       * 实测频繁重启会攒下一堆僵尸 lease，把正在跑的拆书卡住。
       */
      try {
        const freed = await eventStore.releaseOwnerLeases(ownerId);
        if (freed > 0) console.log(`[tianwang] 释放 ${freed} 个 lease，重启后可立即接手`);
      } catch {
        // 释放失败不阻塞关闭——lease 总会过期。
      }
      try {
        await worker.close();
      } finally {
        try {
          await knowledgeGraph.store?.close();
        } finally {
          try {
            await retrieval.close();
          } finally {
            await eventStore.close();
          }
        }
      }
    },
    listWorkflowIds: () => eventStore.listWorkflowIds(),
    async listRunnableWorkflowIds() {
      const runnable: string[] = [];
      for (const workflowId of await eventStore.listRunnableWorkflowIds()) {
        if (await classifyRunnableWorkflow(workflowId)) runnable.push(workflowId);
      }
      return runnable;
    },
    async classifyWorkflow(workflowId) {
      return (await inspectWorkflowFast(workflowId, true))?.classification;
    },
    async readWorkflow(workflowId, view) {
      if (typeof eventStore.snapshot === "function") {
        const snapshot = await eventStore.snapshot(workflowId, { backfill: false, view });
        if (snapshot) return snapshot;
      }
      const events = await eventStore.read(workflowId);
      if (events.length === 0) throw new Error(`Workflow ${workflowId} not found.`);
      return projectWorkflow(events);
    },
    readExecutionModel: workflowId => eventStore.readExecutionModel(workflowId),
    readEvents: (workflowId, after = 0) => eventStore.read(workflowId, after),
    knowledgeGraphStatus: () => knowledgeGraph.status,
    async runNext(workflowId) {
      const kind = await runtime.classifyWorkflow(workflowId);
      if (kind?.kind === "creation-loop" && creationLoopRunner) return creationLoopRunner(workflowId, kind.bookId);
      const run = async () => {
        if (activeHarnesses.has(workflowId)) throw new Error(`Workflow ${workflowId} already has an active step.`);
        const harness = await createHarness(workflowId);
        activeHarnesses.set(workflowId, harness);
        try {
          return await harness.runNext(workflowId);
        } finally {
          if (activeHarnesses.get(workflowId) === harness) activeHarnesses.delete(workflowId);
        }
      };
      if (options.runAsBookOwner) {
        const classification = await runtime.classifyWorkflow(workflowId);
        if (classification?.kind === "creation-loop") {
          return options.runAsBookOwner(classification.bookId, run);
        }
      }
      return run();
    },
    async startNovelIndex(input) {
      const bookDir = await requireBookDir(options.projectRoot, input.bookId);
      const book = await new StateManager(options.projectRoot).loadBookConfig(input.bookId);
      const plan = buildTianwangIndexWorkflowPlan({
        workflowId: input.workflowId,
        projectRoot: options.projectRoot,
        bookDir,
        bookId: input.bookId,
        title: book.title,
      });
      return startPlan(plan, [indexExecutor(bookDir)]);
    },
    async readBookIndex(bookId) {
      const bookDir = await requireBookDir(options.projectRoot, bookId);
      let index: unknown | null = null;
      try {
        index = TianwangNovelIndexSchema.parse(await new TianwangNovelIndexStore(bookDir).load());
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
      return { index, workflow: await latestWorkflow("novel-index", bookId) };
    },
    async startSourceDeconstruction(input) {
      // 拆书权益闸门：用户经请求发起时校验 deconstruct.run（C端功能映射可配）；
      // 系统后台调用没有请求身份，直接放行。
      if (!await featureAllowedInContext("deconstruct.run")) {
        throw new Error("拆书需要相应权益：当前账号未包含「发起拆书」，请升级套餐后使用。");
      }
      /**
       * 同一本母本不允许并存多个拆书工作流。
       *
       * 重复触发（用户手抖、Agent 重试、服务重启后又发一次）会让几个工作流
       * 同时拆同一本书：它们轮流抢 worker 和 LLM 配额，谁都跑不快，产出还会
       * 互相覆盖。实测同一本书攒出 6 个工作流，进度分散在 1/5/7/41/140 步。
       *
       * 已有在跑的就直接返回它 —— 这是幂等，不是报错：调用方要的是
       * 「这本书正在拆」，不关心是不是这一次调用启动的。
       */
      // 登记读 PG，章节目录读对象存储——都不再碰本机目录。
      await assertDeconstructionRecordActive(input.sourceId);
      await assertDeconstructionPublicationEditable(input.sourceId);
      const sourceRecord = await readSourceRow(input.sourceId);
      if (!sourceRecord) throw new Error(`母本 ${input.sourceId} 没有登记。`);
      // 拆书前预匹配（2026-09-29 用户裁决）：第二个人拆同一本书前先查已存在的
      // 拆解——命中 ready 就不再重复烧上百批次 token，直接给「去二创使用」；
      // 命中 in_progress 给进度入口。匹配不到才真正开工。
      const existing = input.newAttempt ? null : await findExistingDeconstruction({
        title: sourceRecord.title,
        author: sourceRecord.author,
        canonicalSha256: sourceRecord.canonicalSha256,
      }).catch(() => null);
      if (existing) {
        if (existing.slug === sourceRecord.sourceId) return {
          slug: sourceRecord.sourceId, title: sourceRecord.title, chapterCount: sourceRecord.chapterCount,
          stage: existing.status === "ready" ? "ready" as const : "stored" as const,
        };
        throw new GeneralAgentError("ALREADY_DECONSTRUCTED", `[ALREADY_DECONSTRUCTED]《${existing.title}》${
          existing.status === "ready"
            ? "已有拆解成果，无需重复拆书——直接去二创使用。"
            : "正在拆解中，可在拆书页查看进度，无需重复发起。"
        }`);
      }
      const indexRaw = await readAnalysisFile(input.sourceId, "chapters/index.json");
      if (indexRaw === null) {
        throw new Error(`母本 ${input.sourceId} 的章节目录不在对象存储里。`);
      }
      const chapterRows = ChapterMetaSchema.array().parse(JSON.parse(indexRaw))
        .sort((left, right) => left.number - right.number);
      /**
       * 按 token 预算分批。
       *
       * 章节元数据自带 wordCount，不必读全文就能估重——中文一字约一 token，
       * 再留一份 evidence 元数据与输出 JSON 的余量（×1.2）。
       */
      const tokensByNumber = new Map(
        chapterRows.map((c) => [c.number, Math.ceil((c.wordCount ?? 3_000) * 1.2)]),
      );
      const chapterBatches = chunkChapterNumbers(
        chapterRows.map((chapter) => chapter.number),
        (n) => tokensByNumber.get(n) ?? 3_600,
      );
      console.log(
        `[tianwang] 拆书分批：${chapterRows.length} 章 → ${chapterBatches.length} 批`
        + `（预算 ${CHAPTER_TOKEN_BUDGET} tokens/批，上限 ${CHAPTER_BATCH_MAX} 章/批）`,
      );
      /**
       * 开工就登记进书目，状态置「拆书中」。
       *
       * 不管拆书还是写书，一本书一旦存在就该在天王模板里看得见——
       * 拆解要跑上百个批次，用户不该在这期间完全看不到它。
       * 「拆书中」不可使用是合理的，「压根不显示」不是。
       * 完成/失败由七师编排器内的 failDeconstruction / completeDeconstruction 改写。
       */
      /**
       * 开工登记 —— 不吞异常。
       *
       * 原来是 `.catch(() => undefined)`：登记失败照样往下拆。代价实测过
       * ——一本 1440 章的书拆了几小时，而书目里全程没有它。
       * 现在登记不上就抛，让调用方看到真实原因（含「已在拆书中」的去重）。
       */

      /**
       * 交给七师流水线，后台跑。
       *
       * 立即返回而不 await：拆一本 1440 章的书要几小时，HTTP 请求不可能挂着等。
       * 进度写在 `book_catalog`，调用方按 slug 轮询。
       *
       * 后台 promise 的 rejection 必须自己收住——编排器内部已经把失败写进
       * failDeconstruction 了，这里再抛就是一个没人接的 unhandledRejection，
       * 会把整个 API 进程带崩。
       */
      const dispatched = await dispatchDeconstruction({
        slug: sourceRecord.sourceId,
        title: sourceRecord.title,
        author: sourceRecord.author,
        license: input.license,
        /* bookDir 只用来满足签名：母本没有本机目录了，实际读写走注入的
           对象存储 io（见 tianwang-source-io）。 */
        bookDir: options.projectRoot,
        sourceId: sourceRecord.sourceId,
        workflowId: input.workflowId,
        onExecutionStarted: input.onExecutionStarted,
        thinking: input.thinking,
        promptRefs: input.promptRefs,
        genre: input.genres.filter(genre => genre !== "未分类" && genre !== "other").join(" "),
        sourceRevision: sourceRecord.canonicalSha256,
        ...(input.chapterLimit !== undefined ? { chapterLimit: input.chapterLimit } : {}),
        ...(input.chapterNumbers ? { chapterNumbers: input.chapterNumbers } : {}),
      });

      return {
        slug: sourceRecord.sourceId,
        title: sourceRecord.title,
        chapterCount: chapterRows.length,
        stage: dispatched === "completed" ? "ready" as const : "stored" as const,
      };
    },
    async startDeconstruction(input) {
      await assertDeconstructionRecordActive(input.bookId);
      await assertDeconstructionPublicationEditable(input.bookId);
      const bookDir = await requireBookDir(options.projectRoot, input.bookId);
      const book = await new StateManager(options.projectRoot).loadBookConfig(input.bookId);
      const index = TianwangNovelIndexSchema.parse(await new TianwangNovelIndexStore(bookDir).load());


      const dispatched = await dispatchDeconstruction({
        slug: input.bookId,
        title: book.title,
        author: input.author,
        license: input.license,
        bookDir,
        workflowId: input.workflowId,
        onExecutionStarted: input.onExecutionStarted,
        thinking: input.thinking,
        promptRefs: input.promptRefs,
        genre: input.genres.filter(genre => genre !== "未分类" && genre !== "other").join(" ") || book.genre,
        sourceRevision: index.sourceRevision,
        ...(input.chapterLimit !== undefined ? { chapterLimit: input.chapterLimit } : {}),
        ...(input.chapterNumbers ? { chapterNumbers: input.chapterNumbers } : {}),
      });

      return {
        slug: input.bookId,
        title: book.title,
        chapterCount: index.chapters.length,
        stage: dispatched === "completed" ? "ready" as const : "stored" as const,
      };
    },
    listDeconstructions: () => listDeconstructionStates(),
    async resetDeconstruction(slug, force) {
      const execution = await claimDeconstructionExecution(slug);
      if (!execution) return {
        ok: false, reason: "拆书任务正在执行或删除，请稍后重试。",
        previousStage: (await readDeconstructionState(slug))?.stage ?? "pending", idleMs: null,
      };
      try {
        await assertDeconstructionRecordActive(slug);
        await assertDeconstructionPublicationEditable(slug);
        const outcome = await resetDeconstruction({ slug, ...(force ? { force: true } : {}) });
        // 持有执行锁直到清理完毕；开始、删除与重置不能交错写同一份成果。
        if (outcome.ok) {
          await purgeDeconstructionGraph(slug);
          await withdrawPublishedSkill(slug);
        }
        return outcome;
      } finally { await execution.release(); }
    },
    async readShareGraph(id, source) {
      if (!options.getGraph) return null;
      return readWorkShareGraph(await options.getGraph(), source === "decon" ? await contributionGraphId(id) : id);
    },
    async listAssetCategories(slug) {
      if (!options.getGraph) return [];
      const catalog = await readChapterCatalog(slug);
      return listAssetCategories(await options.getGraph(), await contributionGraphId(slug), catalog?.length);
    },
    async extractRealmLadder(slug) {
      await assertDeconstructionRecordActive(slug);
      await assertDeconstructionPublicationEditable(slug);
      if (!options.getGraph) throw new Error("拆书需要图谱端口（server 未注入 getGraph）");
      const graph = await options.getGraph();
      const graphId = await contributionGraphId(slug);
      const cycles = await readStoredCycles(graph, graphId);
      if (!cycles.length) throw new Error("这本书还没有拆出循环故事，拆完全书后才能提炼境界天梯。");
      const config = await options.loadConfig();
      const resolved = options.resolveLLM ? await options.resolveLLM(slug) : { client: createLLMClient(config.llm), model: config.llm.model };
      const agent = new TianwangDeconstructionAgent({ client: resolved.client, model: resolved.model, projectRoot: options.projectRoot, retryProviderRequest: true });
      const ladders = await extractAndStoreRealmLadder(graph, graphId, cycles, async (input) => {
        const generation = await agent.realmLadder({ source: { slug }, ...input });
        return parseRealmLadders(generation.value, "deconstructed");
      });
      if (ladders === undefined) throw new Error("天梯师这次没提炼成功，稍后可以再试。");
      const main = ladders?.ladders.find((ladder) => ladder.role === "main");
      console.log(`[拆书·天梯师] ${slug} 补提炼：${main ? `${main.name} ${main.tiers.length} 级` : "本书无升级线"}`);
      return main ? { name: main.name, tiers: main.tiers.length } : null;
    },
    async readAssetPage(slug, kind, offset = 0) {
      if (!options.getGraph) return { items: [], total: 0 };
      return readAssetPage(await options.getGraph(), await contributionGraphId(slug), kind, offset, 50, kind === "chapters" ? await readChapterCatalog(slug) : undefined);
    },
    async readAssetExport(slug) {
      if (!options.getGraph) return [];
      const [graph, graphId, catalog] = await Promise.all([
        options.getGraph(), contributionGraphId(slug), readChapterCatalog(slug),
      ]);
      const categories = await listAssetCategories(graph, graphId, catalog?.length);
      return Promise.all(categories.filter(category => category.count > 0).map(async category => {
        const items: AssetItem[] = [];
        let remaining = category.count;
        do {
          const page = await readAssetPage(graph, graphId, category.kind, items.length, remaining, catalog, "analyzed");
          if (!page.items.length) break;
          for (const item of page.items) items.push(item);
          remaining = page.total - items.length;
        } while (remaining > 0);
        return { kind: category.kind, label: category.label, items,
          ...(category.kind === "chapters" && catalog?.length ? { sourceChapterCount: catalog.length } : {}) };
      }));
    },
    async readEntityDossier(slug, entityId) {
      if (!options.getGraph) return null;
      return readEntityDossier(await options.getGraph(), await contributionGraphId(slug), entityId, readCurrentCharacterProfileForGraph);
    },
    pauseDeconstruction: (slug, expectedExecutionId) => pauseDeconstruction(slug, expectedExecutionId),
    async resumeDeconstruction(slug, scope) {
      await assertDeconstructionRecordActive(slug);
      await assertDeconstructionPublicationEditable(slug);
      const state = await readDeconstructionState(slug);
      if (state?.stage === "ready" || state?.hasCompleted) {
        // 以前这里 `return true`：接口回「已续跑」而什么都没发生。缺章走补拆、重做档案走补档。
        if (!scope?.replayProfiles) throw new DeconstructionAlreadyReadyError(state.title || slug);
        /*
         * 已完成书的「补档」：章纲与实体全部保留，清掉完成回执、把阶段指回
         * extracting（关系抽取→档案→验收），之后走与断点续跑完全相同的机器，
         * 跑完由验收重新签发完成回执。贡献模板没有云上任务可续——那本书的
         * 补档方式是本地补好后重新上传（导入是覆盖式更新）。
         */
        const [catalog] = await queryStrict<{ template_only: boolean }>(
          "SELECT template_only FROM book_catalog WHERE slug=$1", [slug]);
        if (!catalog || catalog.template_only) throw new Error("贡献模板没有可续跑的任务：请在本地补齐档案后重新上传。");
        const changed = await queryStrict(`UPDATE book_catalog SET audit_report=NULL, deconstructed_at=NULL,
          failed_stage=NULL, stage='extracting', deconstruction_status='in_progress',
          stage_done=0, stage_total=0, stage_at=now(), updated_at=now()
          WHERE slug=$1 AND template_only=false AND NOT EXISTS (SELECT 1 FROM work_publication_reward r
            WHERE r.kind='deconstruction' AND r.publication_id=book_catalog.asset_id) RETURNING id`, [slug]);
        if (!changed.length) throw new Error("已公开的完结成果已锁定，可上传原文创建新的拆书任务。");
      }
      const sourceRecord = await readSourceRow(slug);
      const bookDir = sourceRecord ? options.projectRoot : await requireBookDir(options.projectRoot, slug);
      const book = sourceRecord ? undefined : await new StateManager(options.projectRoot).loadBookConfig(slug);
      const bookIndex = sourceRecord ? undefined : TianwangNovelIndexSchema.parse(await new TianwangNovelIndexStore(bookDir).load());
      if (bookIndex && bookIndex.bookId !== slug) throw new Error("拆书索引不属于当前书籍。");
      const chapters = sourceRecord
        ? ChapterMetaSchema.array().parse(JSON.parse(await readAnalysisFile(slug, "chapters/index.json") ?? "[]"))
        : bookIndex!.chapters.map(chapter => ({ number: chapter.chapterNumber }));
      const saved = sourceRecord ? await readAnalysisFile(slug, "deconstruction-scope.json") : await getBookPersistence().readFile(slug, "deconstruction-scope.json");
      let chapterNumbers: number[] | undefined = saved ? JSON.parse(saved)?.chapterNumbers : undefined;
      if (scope?.remaining) chapterNumbers = chapters.map(chapter => chapter.number);
      else if (scope?.additionalChapters !== undefined || scope?.chapterNumbers) {
        if (scope.additionalChapters !== undefined && (!Number.isInteger(scope.additionalChapters) || scope.additionalChapters < 1)) throw new Error("追加章数必须为正整数");
        if (!options.getGraph) throw new Error("拆书需要图谱端口");
        const rows = await (await options.getGraph()).executeRead<{ number: number }>(
          "MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter) WHERE c.summary IS NOT NULL AND c.summary <> '' RETURN c.number AS number", { graphId: slug });
        const done = new Set(rows.map(row => Number(row.number)));
        const next = scope.chapterNumbers ? chapters.filter(chapter => scope.chapterNumbers!.includes(chapter.number))
          : chapters.filter(chapter => !done.has(chapter.number)).slice(0, scope.additionalChapters);
        if (!next.length) throw new Error("所有章节已有分析，请查看已有报告");
        chapterNumbers = chapters.filter(chapter => done.has(chapter.number) || next.some(item => item.number === chapter.number)).map(chapter => chapter.number);
      }
      const dispatched = await dispatchDeconstruction({
        slug,
        title: sourceRecord?.title ?? book!.title,
        author: sourceRecord?.author ?? "原作者",
        license: "licensed",
        /* bookDir 只用来满足签名：母本没有本机目录了，实际读写走注入的
           对象存储 io（见 tianwang-source-io）。 */
        bookDir,
        ...(sourceRecord ? { sourceId: sourceRecord.sourceId } : {}),
        sourceRevision: sourceRecord?.canonicalSha256 ?? bookIndex!.sourceRevision,
        workflowId: scope?.workflowId,
        onExecutionStarted: scope?.onExecutionStarted,
        thinking: scope?.thinking,
        promptRefs: scope?.promptRefs,
        genre: book?.genre,
        ...(chapterNumbers ? { chapterNumbers } : {}),
      }, true, scope?.background);
      return dispatched !== false;
    },
    async repairDeconstructionChapters(slug, selection) {
      await assertDeconstructionRecordActive(slug);
      await assertDeconstructionPublicationEditable(slug);
      const sourceRecord = await readSourceRow(slug);
      const [catalog] = await queryStrict<{ template_only: boolean }>(
        "SELECT template_only FROM book_catalog WHERE slug=$1", [slug]);
      if (catalog?.template_only) throw new Error("贡献模板没有可补拆的任务：请在本地补齐后重新上传。");
      const bookDir = sourceRecord ? options.projectRoot : await requireBookDir(options.projectRoot, slug);
      const book = sourceRecord ? undefined : await new StateManager(options.projectRoot).loadBookConfig(slug);
      const bookIndex = sourceRecord ? undefined : TianwangNovelIndexSchema.parse(await new TianwangNovelIndexStore(bookDir).load());
      if (bookIndex && bookIndex.bookId !== slug) throw new Error("拆书索引不属于当前书籍。");
      const saved = sourceRecord ? await readAnalysisFile(slug, "deconstruction-scope.json") : await getBookPersistence().readFile(slug, "deconstruction-scope.json");
      // 只取提示词上下文；章节范围由补拆按图谱里实际处理过的章反推，不信这个文件（它记的是最后一次下发的意图）。
      const savedScope = saved ? JSON.parse(saved) as { promptContext?: unknown; thinking?: boolean } : {};
      const parsedPrompt = DeconstructionPromptStateSchema.safeParse(savedScope.promptContext);
      // Only the pause observed before this executor becomes visible may be adopted.
      const pauseBeforeRepair = await readDeconstructionPauseVersion(slug);
      // 与正常拆书同一把执行锁：拆书跑着时不许补拆，补拆跑着时也不许续跑。
      const execution = await claimDeconstructionExecution(slug);
      if (!execution) throw new DeconstructionExecutingError("这本书正在拆解或补拆中，等它停下再补拆。");
      let restorePaused = false;
      let costExecution: DeconstructionExecution | null = null;
      const releaseRepair = async () => {
        try { if (restorePaused) { await pauseDeconstruction(slug); restorePaused = false; } }
        finally {
          await execution.release();
          const settled = costExecution ? await readDeconstructionExecution(slug, costExecution.id).catch(() => null) : null;
          emitDeconstructionActivity(slug, "执行已退出", undefined, true,
            { kind: "run.released", ...(costExecution ? { execution: settled ?? costExecution } : {}) });
        }
      };
      const job = async (): Promise<DeconstructionChapterRepairTicket> => {
        if (pauseBeforeRepair !== null) restorePaused = await clearDeconstructionPause(slug, { preserveCompletion: true, expectedPauseVersion: pauseBeforeRepair });
        const title = sourceRecord?.title ?? book!.title;
        const sourceRevision = sourceRecord?.canonicalSha256 ?? bookIndex!.sourceRevision;
        const ownerUserId = currentUserId() ?? currentIdentity().userId ?? null;
        // 提示词上下文沿用上次拆书记下的（同属主才认），与续跑一个口径。
        const previous = parsedPrompt.success && ownerUserId && parsedPrompt.data.ownerUserId === ownerUserId
          && parsedPrompt.data.bookId === slug ? parsedPrompt.data : undefined;
        const thinking = selection?.thinking ?? requestThinkingOverride() ?? (previous ? savedScope.thinking : undefined);
        const updatedScope = JSON.stringify({ ...savedScope, thinking });
        if (sourceRecord) await putAnalysisFile(slug, "deconstruction-scope.json", updatedScope);
        else await getBookPersistence().putFile(slug, "deconstruction-scope.json", updatedScope);
        const platformDefaults = !ownerUserId || !previous || previous.platformDefaults;
        const promptContext: PromptContext = {
          bookId: platformDefaults ? undefined : sourceRecord ? `source:${ownerUserId}:${slug}` : slug,
          genre: previous?.genre ?? "",
          refs: platformDefaults ? [] : previous!.refs.filter((ref) => ref.kind === "prompt-template-once"),
        };
        const base = await assembleDeconstructionRunInput({
          slug, title, author: sourceRecord?.author ?? "原作者", license: "licensed", bookDir,
          ...(sourceRecord ? { sourceId: sourceRecord.sourceId } : {}), sourceRevision, promptContext,
        }, execution.signal);
        const planned = await planDeconstructionChapterRepair({ ...base, signal: execution.signal });
        const retryable = planned.plan.retryable.map((chapter) => chapter.number);
        const permanent = planned.plan.permanent;
        if (!retryable.length) {
          await releaseRepair();
          return { started: false, retryable, permanent, message: permanent.length
            ? `没有可补拆的章；${permanent.length} 章原文无实质内容（防盗章、请假条一类），不发模型。`
            : "每一章都有章纲，无需补拆。" };
        }
        costExecution = await createCostRun({ slug, title, ownerUserId, sourceRevision,
          workflowId: previous?.workflowId ?? randomUUID(), chapterCount: retryable.length, wordCount: 0 }, true)
          .catch(() => null);
        const costRunId = costExecution?.id;
        if (costExecution) emitDeconstructionActivity(slug, "开始补拆", undefined, true, { kind: "run.started", execution: costExecution });
        // 已受理的后台任务活过提交它的请求；锁在任务结束时释放。
        void withSourceStoreSignal(execution.signal, () => withCostContext(costRunId ? { runId: costRunId, execution: costExecution ?? undefined } : {}, () => planned.execute()), false)
          .then((outcome) => costRunId ? finishCostRun(costRunId, outcome.failed.length || outcome.repaired.length < retryable.length ? "partial" : "completed") : undefined)
          .catch(async (error: unknown) => {
            console.error(`[拆书·补拆] ${slug}：补拆中断——${error instanceof Error ? error.message : String(error)}`);
            if (costRunId) await finishCostRun(costRunId, "failed").catch(() => undefined);
          })
          .finally(releaseRepair)
          .catch(() => undefined);
        return { started: true, retryable, permanent, message:
          `已开始逐章补拆 ${retryable.length} 章${permanent.length ? `；另有 ${permanent.length} 章原文无实质内容不补` : ""}。` };
      };
      try {
        return await withRequestThinkingOverride(selection?.thinking ?? requestThinkingOverride() ?? (typeof savedScope.thinking === "boolean" ? savedScope.thinking : undefined), () => withSourceStoreSignal(execution.signal, () => sourceRecord && options.runAsSourceOwner
          ? options.runAsSourceOwner(sourceRecord.sourceId, job)
          : !sourceRecord && options.runAsBookOwner ? options.runAsBookOwner(slug, job) : job()));
      } catch (error) { await releaseRepair(); throw error; }
    },
    async readDeconstruction(slug, includeAssets = false, includeExecution = false) {
      if (!options.getGraph) throw new Error("拆书视图需要图谱端口（server 未注入 getGraph）");
      const [removedOrigin] = await queryStrict<{ source_title: string; source_revision: string | null }>(
        `SELECT source_title,source_revision FROM deconstruction_asset_origin WHERE source_slug=$1
          AND EXISTS(SELECT 1 FROM deconstruction_record_lifecycle WHERE slug=$1 AND purge_state='done') LIMIT 1`, [slug]);
      if (removedOrigin) return { ...synthesizePlatformDeconstructionView(slug, removedOrigin.source_title),
        originRemoved: true, templateOnly: true, stage: "failed", status: "failed", masters: [], stageDone: 0, stageTotal: 0,
        failedReason: "原任务已删除，已沉淀资产仍可查阅；这些资产不代表全书已拆完。",
      };
      if (slug.startsWith("contributed-")) {
        const [contribution] = await query<{ title: string; agent_count: number; book_chapters: number }>("SELECT title,agent_count,book_chapters FROM book_catalog WHERE slug=$1 AND template_only", [slug]);
        if (contribution) return { ...synthesizePlatformDeconstructionView(slug, contribution.title), templateOnly: true,
          activityMessage: "本地贡献的拆书成果，不含原书全文。", masters: [], agentCount: contribution.agent_count,
          bookChapters: contribution.book_chapters, scopeChapters: contribution.book_chapters };
      }
      // 索引给的是分母（共多少章、多少卷）。读不到就按 0 报，
      // 让门禁如实显示「章骨架 期望 0 章」而不是崩掉整页。
      const [index, catalog] = await Promise.all([
        readSourceIndexMeta(options.projectRoot, slug),
        includeAssets ? readChapterCatalog(slug) : undefined,
      ]);
      const detail = await readDeconstructionDetail({
        slug, includeAssets, assetChapterCount: catalog?.length,
        graph: await options.getGraph(),
        root: options.projectRoot,
        sourceRevision: index.sourceRevision,
        indexChapters: index.chapters,
        indexVolumes: index.volumes,
        volumesDeclared: index.volumes > 0,
      });
      if (detail) {
        const execution = includeExecution ? await readDeconstructionExecution(slug).catch(() => null) : null;
        return execution ? { ...detail, execution } : detail;
      }
      // 没有工作流记录：若是平台内置已拆样本（产物在库），合成「已拆完」视图，
      // 让图谱 / 资产 / 问答照常浏览。membership 门在路由层已经拦过。
      const sampleBook = (await query<{ title: string }>(
        `SELECT a.title FROM asset a
         WHERE a.type = 'book' AND a.slug = $1 AND (a.creator_user_id IS NULL OR a.creator_user_id='system')
           AND EXISTS (SELECT 1 FROM asset s
                       WHERE s.type = 'skill' AND s.slug LIKE 'novel-source-' || replace($1, '_', '-') || '-%')`,
        [slug],
      ))[0];
      if (sampleBook) return synthesizePlatformDeconstructionView(slug, sampleBook.title);
      return null;
    },
    queryNovelSkill: (input) => novelSkillTools.queryIndex(input),
    readNovelSkillAsset: (input) => novelSkillTools.readAsset(input),
    readNovelSkillEvidence: (input) => novelSkillTools.readEvidence(input),
    exploreNovelSkillGraph: (input) => novelSkillTools.exploreGraph(input),
    listNovelSkills: () => novelSkillTools.listNovelSkills(currentIdentity().userId),
    async startCreationLoop(input) {
      await assertCreationBookTarget(options.projectRoot, input.bookId);
      // 统一体系 B1/B2:所有七步入口(含天魔 seed create-book)启动前
      // 先跑天衍流水线(本体→建图→仿真),产物注入七步;失败降级直出。
      let enrichedInput = input;
      if (options.tianyanPipeline) {
        try {
          const pipeline = await options.tianyanPipeline.runInitialPipeline({
            seedText: input.inspiration,
            requirement: input.inspiration,
          });
          enrichedInput = {
            ...input,
            ...(pipeline.simDir ? { tianyanSimDir: pipeline.simDir } : {}),
            ...(pipeline.graphId ? { tianyanGraphId: pipeline.graphId } : {}),
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          options.onError?.(new Error(`[tianyan] creation pipeline failed (fallback to direct): ${message}`), input.loopId);
        }
      }
      const executors = await creationLoopExecutors(input.bookId);
      try {
        return await new CreationLoopService(new WorkflowHarness({
          eventStore,
          artifactStore,
          executors,
          ownerId,
          leaseMs,
          now,
        })).start(enrichedInput);
      } catch (error) {
        if (error instanceof WorkflowVersionConflictError) {
          throw new Error(`Workflow ${input.loopId} already exists.`);
        }
        throw error;
      }
    },
    async review(workflowId, stepId, review) {
      const harness = activeHarnesses.get(workflowId) ?? await createHarness(workflowId);
      return harness.review(workflowId, stepId, review);
    },
    async resume(workflowId, resumeOptions) {
      const harness = activeHarnesses.get(workflowId) ?? await createHarness(workflowId);
      return harness.resume(workflowId, resumeOptions);
    },
    async cancel(workflowId) {
      const harness = activeHarnesses.get(workflowId) ?? await createHarness(workflowId);
      return harness.cancel(workflowId);
    },
  };

  const worker = new TianwangWorker({
    runtime: {
      listWorkflowIds: () => runtime.listWorkflowIds(),
      listRunnableWorkflowIds: () => runtime.listRunnableWorkflowIds(),
      // Recheck after queueing too; a later fatal failure or manual pause must not be resumed.
      classifyWorkflow: classifyRunnableWorkflow,
      runNext: (workflowId) => runtime.runNext(workflowId),
      resume: (workflowId) => runtime.resume(workflowId, { background: true }),
    },
    pollIntervalMs: options.pollIntervalMs ?? 1_000,
    onError: async (error, workflowId) => {
      options.onError?.(error, workflowId);
      /**
       * 拆书真的失败了才把书目翻成「失败」。
       *
       * 不翻的话它会永远停在「拆书中」——用户既看不出出了问题，
       * 也不知道可以重试，只会以为拆解还在跑。
       *
       * 但更常见的是**反向误报**，两种都遇到过：
       *   - 临时错误会自动重试（最多 3 次），工作流整体仍在跑。按每次步骤
       *     出错就标失败，一次网络抖动就把正在跑的书写成「拆书失败」。
       *   - 优雅关闭时，正在执行的那一步会被记成失败。重启不等于拆书失败，
       *     实测重启一次，用户传的书就在天王模板里显示成「失败」，而它
       *     其实好好地在跑。
       * 所以：关闭过程中不判，工作流整体没到 failed 也不判。
       */
      if (closed) return;
    },
    /**
     * 恢复成功 → 把书目翻回「拆书中」。
     *
     * kill -9 时来不及走关闭抑制，书目会被标成失败；worker 随后从断点续上，
     * 状态必须跟着回来，否则列表上永远挂着一本「失败」的书，而它正在跑。
     */
    onResumed: async () => undefined,
  });

  return runtime;

  /**
   * 章节分批。
   *
   * 批次大小从 30 降到 {@link CHAPTER_BATCH_SIZE}：一章正文平均 7.5KB，
   * 30 章一次塞进请求 ≈ 11 万 token，超出常见模型上下文，服务端直接掐断连接
   * （实测拆《苟在初圣魔门当人材》1440 章时整个 workflow 失败，
   * 而错误还被误报成「连不上，请检查 baseUrl」）。
   *
   * 8 章 ≈ 3 万 token，给提示词和输出留足余量。代价是请求数变多，
   * 但拆书本来就是长任务，稳定跑完比跑得快重要。
   */
  function chunkChapterNumbers(
    chapterNumbers: ReadonlyArray<number>,
    /** 章节号 → 正文 token 数；缺省时退回按数量分批。 */
    tokensOf?: (chapterNumber: number) => number,
  ): ReadonlyArray<{
    readonly index: number;
    readonly chapterNumbers: ReadonlyArray<number>;
  }> {
    if (chapterNumbers.length === 0) return [];
    const batches: Array<{ index: number; chapterNumbers: number[] }> = [];
    let current: number[] = [];
    let currentTokens = 0;

    for (const n of chapterNumbers) {
      const tokens = tokensOf?.(n) ?? Math.ceil(CHAPTER_TOKEN_BUDGET / CHAPTER_BATCH_MAX);
      // 单章就超预算：它自己一批。切开也没用——一章是最小分析单位。
      const wouldExceed = current.length > 0
        && (currentTokens + tokens > CHAPTER_TOKEN_BUDGET || current.length >= CHAPTER_BATCH_MAX);
      if (wouldExceed) {
        batches.push({ index: batches.length, chapterNumbers: current });
        current = [];
        currentTokens = 0;
      }
      current.push(n);
      currentTokens += tokens;
    }
    if (current.length > 0) batches.push({ index: batches.length, chapterNumbers: current });
    return batches;
  }

  async function inspectWorkflowFast(
    workflowId: string,
    backfill: boolean,
  ): Promise<{ snapshot: WorkflowSnapshot; classification: StudioWorkflowClassification | undefined; resumes: number } | null> {
    if (
      typeof eventStore.snapshot === "function"
      && typeof eventStore.planMetadata === "function"
      && typeof eventStore.stepPlan === "function"
      && typeof eventStore.automaticResumeCount === "function"
    ) {
      const snapshot = await eventStore.snapshot(workflowId, { backfill, view: "state" });
      if (!snapshot) return null;
      const planMeta = await eventStore.planMetadata(workflowId, { backfill });
      const firstId = planMeta?.steps[0]?.id;
      const firstStep = firstId ? await eventStore.stepPlan(workflowId, firstId, { backfill }) : null;
      if (planMeta && firstStep) {
        const resumes = await eventStore.automaticResumeCount(workflowId, { backfill });
        return {
          snapshot,
          classification: classifyFromMetadata(planMeta, firstStep.input, snapshot.status, resumes),
          resumes,
        };
      }
    }
    const events = await eventStore.read(workflowId);
    if (!events.length) return null;
    const resumes = countConsecutiveResumes(events);
    return {
      snapshot: projectWorkflow(events),
      classification: classify(events),
      resumes,
    };
  }

  async function classifyRunnableWorkflow(workflowId: string): Promise<StudioWorkflowClassification | undefined> {
    if (activeHarnesses.has(workflowId)) return undefined;
    // Read only: old due/NULL-cache records must not be migrated or rescheduled by polling.
    const inspected = await inspectWorkflowFast(workflowId, false);
    if (!inspected || activeHarnesses.has(workflowId)) return undefined;
    // Failed work resumes only for a transient error within the automatic retry limit.
    return inspected.classification && isWorkflowAutomaticallyRunnable(inspected.snapshot, inspected.resumes)
      ? inspected.classification : undefined;
  }

  async function createHarness(workflowId: string): Promise<WorkflowHarness> {
    const inspected = await inspectWorkflowFast(workflowId, true);
    if (!inspected) throw new Error(`Workflow ${workflowId} not found.`);
    const classification = inspected.classification;
    if (!classification) throw new Error(`Workflow ${workflowId} is not owned by the Tianwang runtime.`);
    const create = async () => {
      const executors = classification.kind === "creation-loop"
        ? await creationLoopExecutors(classification.bookId)
        : [indexExecutor(await requireBookDir(options.projectRoot, classification.bookId))];
      return new WorkflowHarness({ eventStore, artifactStore, executors, ownerId, leaseMs, now });
    };
    // resume/review 也会重建执行器，此时尚未进入 runNext 的身份范围。
    return classification.kind === "creation-loop" && options.runAsBookOwner
      ? options.runAsBookOwner(classification.bookId, create)
      : create();
  }

  function indexExecutor(bookDir: string): WorkflowStepExecutor {
    const chunkStore = retrieval.chunkStore;
    if (!chunkStore) throw new Error("Tianwang hybrid retrieval requires SKOOB_NEO4J_* configuration.");
    return createTianwangIndexWorkflowExecutor({
      projectRoot: options.projectRoot,
      bookDir,
      chunkStore,
      embedder: retrieval.embedder,
    });
  }


  /**
   * 撤回这本书已发布的统一 skill。
   *
   * 不撤的话重拆必炸在验收师：skill 目录名是 `novel-source-<slug>-<rev12>`，
   * 同一母本修订号不变 → 同 id 重发，而发布器是不可变语义（同 id 必须同内容），
   * 新拆出来的内容（比如换了章数范围）与旧目录逐字节对不上，
   * 直接抛「Tianwang immutable Skill conflict」。reset 的语义是
   * 「当这本书没拆过」，图谱清了，已发布的 skill 也得一起下架。
   *
   * 只删磁盘目录。它在图谱资产库里的镜像随 purgeDeconstructionGraph 一起没了；
   * asset 表的书目行保留，重拆时由 registerAsset 复用更新。
   */
  async function withdrawPublishedSkill(slug: string): Promise<void> {
    const skillId = await findPublishedSkillId(options.projectRoot, slug).catch(() => null);
    if (!skillId) return;
    /*
     * 撤回 = 从库里删掉这份模板（内容与订阅都带 ON DELETE CASCADE）。
     * 原来是 rm 掉 `.skoob/skills/<id>` 目录——模板早就不在磁盘上了。
     */
    const published = (await listCapabilities({ type: "skill" })).find((cap) => cap.id === skillId);
    if (published) await deleteCapability(published.assetId);
    console.log(`[拆书·重置] ${slug}：已撤回旧 skill ${skillId}`);
  }

  /**
   * 重置时清掉这本书的拆书产物。
   *
   * `resetDeconstruction` 只改 Postgres 的阶段。图谱不清的话，重拆会撞上
   * 上一轮留下的节点：本体师按新章数建骨架，回读却数到旧的章数，直接抛错；
   * 就算过了，门禁也是在拿**上一轮的数据**判这一轮的成败——
   * 这正是「全绿但空库」那一类错误的成因，只是方向反了过来。
   *
   * 清的范围是「拆书产出的东西」，不含母本：
   *   清  graph_id = slug 的 Graph / Chapter / Entity / Cycle / Arc / Outline / Foreshadow
   *   清  book:{slug}:* 这四个检索集合
   *   留  bookId = slug 的原文 chunk（那是索引流程的产物，重拆不该要求重新灌一遍全文）
   */
  async function purgeDeconstructionGraph(slug: string): Promise<void> {
    if (!options.getGraph) return;
    try {
      const graph = await options.getGraph();
      // 先数后删：删除走 executeWrite（读事务里写会被 Neo4j 拒），
      // 计数走 executeRead，日志里要看得见到底清掉了多少。
      const countOf = async (cypher: string, params: Record<string, unknown>): Promise<number> => {
        const rows = await graph.executeRead<{ n: unknown }>(cypher, params);
        const value = rows[0]?.n;
        if (typeof value === "number") return value;
        const maybe = value as { toNumber?: () => number } | null;
        return typeof maybe?.toNumber === "function" ? maybe.toNumber() : 0;
      };
      const nodes = await countOf(
        `MATCH (n) WHERE n.graph_id = $slug RETURN count(n) AS n`, { slug },
      );
      const chunks = await countOf(
        `MATCH (n:TianwangChunk) WHERE n.bookId STARTS WITH $prefix RETURN count(n) AS n`,
        { prefix: `book:${slug}:` },
      );
      /*
       * DETACH DELETE 连边一起清，分批从 JS 这边循环。
       *
       * 不能用 `CALL {} IN TRANSACTIONS`——驱动的 executeWrite 本身就开了
       * 显式事务，Neo4j 会直接拒："can only be executed in an implicit transaction"。
       * 而不分批的话，1440 章的书一次删几万个节点会把事务堆撑爆。
       */
      const deleteInBatches = async (match: string, params: Record<string, unknown>): Promise<void> => {
        for (let guard = 0; guard < 1000; guard += 1) {
          const rows = await graph.executeRead<{ n: unknown }>(
            `${match} WITH n LIMIT 1000 RETURN count(n) AS n`, params,
          );
          const value = rows[0]?.n;
          const pending = typeof value === "number"
            ? value
            : (value as { toNumber?: () => number } | null)?.toNumber?.() ?? 0;
          if (pending === 0) return;
          await graph.executeWrite(`${match} WITH n LIMIT 1000 DETACH DELETE n`, params);
        }
        throw new Error(`拆书产物清理尚未完成：${slug}，请继续重试清理`);
      };
      // 版本标记最后删除；中途失败时下一次仍能识别旧版本并继续清理。
      await deleteInBatches(`MATCH (n) WHERE n.graph_id = $slug AND NOT n:Graph`, { slug });
      await deleteInBatches(
        `MATCH (n:TianwangChunk) WHERE n.bookId STARTS WITH $prefix`,
        { prefix: `book:${slug}:` },
      );
      await deleteInBatches(`MATCH (n:Graph) WHERE n.graph_id = $slug`, { slug });
      console.log(`[拆书·重置] ${slug}：清掉图谱节点 ${nodes} 个、索引条目 ${chunks} 条`);
    } catch (error) {
      // 清理失败要响：接着重拆多半会撞上旧数据，届时的报错会指向本体师，
      // 而真正的原因在这儿。
      console.warn(
        `[拆书·重置] ${slug}：清理图谱失败，重拆可能撞上上一轮的残留——`
        + `${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  /**
   * 后台跑一次七师拆书。
   *
   * 所有失败都在这里收口：编排器内部已经把「卡在哪位师傅、为什么」写进
   * `book_catalog.failed_stage / failed_reason` 了，这里再往上抛就是一个
   * 没人接的 unhandledRejection——Node 默认会把进程带崩，而拆书失败本来
   * 只该是一本书的事。
   */
  async function dispatchDeconstruction(input: Parameters<typeof runDeconstructionInBackground>[0], resume = false, background = false) {
    // Request ownership takes precedence over a source-owner recovery callback for a shared source.
    const requestOwner = currentUserId() ?? currentIdentity().userId;
    const pauseBeforeResume = resume ? await readDeconstructionPauseVersion(input.slug) : null;
    const execution = await claimDeconstructionExecution(input.slug);
    if (!execution) return false;
    let costExecution: DeconstructionExecution | undefined;
    const dispatch = async () => {
      // The advisory lock is already held. Recheck queued startup discoveries
      // before moving state; explicit continuation adopts only after the prior
      // executor has actually released this same lock.
      if (background) {
        const [row] = await queryStrict<{ here: boolean }>("SELECT execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AS here FROM book_catalog WHERE slug=$1", [input.slug]);
        if (!row?.here) { await execution.release(); return false; }
      } else {
        await queryStrict("UPDATE book_catalog SET execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') WHERE slug=$1", [input.slug]);
      }
      await assertDeconstructionRecordActive(input.slug);
      await assertDeconstructionPublicationEditable(input.slug);
      const previousState = await readDeconstructionState(input.slug);
      if (previousState?.stage === "ready" || previousState?.hasCompleted) {
        await execution.release();
        return "completed" as const;
      }
      const ownerUserId = requestOwner ?? currentUserId() ?? currentIdentity().userId;
      const raw = input.sourceId ? await readAnalysisFile(input.sourceId, "deconstruction-scope.json")
        : await getBookPersistence().readFile(input.slug, "deconstruction-scope.json");
      const saved = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const parsed = DeconstructionPromptStateSchema.safeParse(saved.promptContext);
      const previous = parsed.success && parsed.data.ownerUserId === ownerUserId && ownerUserId
        && parsed.data.bookId === input.slug && parsed.data.sourceId === input.sourceId
        && parsed.data.sourceRevision === input.sourceRevision
        && (!input.workflowId || parsed.data.workflowId === input.workflowId) ? parsed.data : undefined;
      // Old/unbound scopes cannot authorize a private selection, including refs supplied on resume.
      const platformDefaults = !ownerUserId || (resume && (!previous || previous.platformDefaults));
      const refs = platformDefaults ? [] : resume ? previous!.refs : input.promptRefs ?? [];
      const workflowId = input.workflowId ?? previous?.workflowId ?? randomUUID();
      const genre = input.genre || (resume ? previous?.genre : undefined) || "";
      const promptContext: PromptContext = {
        bookId: platformDefaults ? undefined : input.sourceId ? `source:${ownerUserId}:${input.sourceId}` : input.slug,
        genre, refs: refs.filter(ref => ref.kind === "prompt-template-once"),
      };
      const defaults = refs.filter(ref => ref.kind === "prompt-template");
      // Defaults are saved at start only; resumed tasks must respect any later manual change.
      // This runs only inside the existing authorized identity callback (or the checked server call).
      if (!resume && promptContext.bookId && defaults.length) await saveBookPromptReferences(promptContext.bookId, defaults);
      const chapters = input.sourceId
        ? ChapterMetaSchema.array().parse(JSON.parse(await readAnalysisFile(input.sourceId, "chapters/index.json") ?? "[]"))
        : (TianwangNovelIndexSchema.parse(await new TianwangNovelIndexStore(input.bookDir).load())).chapters.map(chapter => ({ number: chapter.chapterNumber }));
      if (!resume) await options.onDeconstructionStarted?.({
        slug: input.slug, title: input.title, author: input.author, chapterCount: chapters.length,
      });
      const chapterNumbers = input.chapterNumbers ?? chapters.slice(0, input.chapterLimit).map(chapter => chapter.number);
      const thinking = input.thinking ?? requestThinkingOverride() ?? (previous && typeof saved.thinking === "boolean" ? saved.thinking : undefined);
      const state = JSON.stringify({ ...saved, thinking, chapterNumbers, promptContext: {
        ownerUserId, workflowId, bookId: input.slug, sourceId: input.sourceId, sourceRevision: input.sourceRevision, refs, genre, platformDefaults,
      } });
      if (input.sourceId) await putAnalysisFile(input.sourceId, "deconstruction-scope.json", state);
      else await getBookPersistence().putFile(input.slug, "deconstruction-scope.json", state);
      const wordCount = (input.sourceId
        ? ChapterMetaSchema.array().parse(JSON.parse(await readAnalysisFile(input.sourceId, "chapters/index.json") ?? "[]"))
        : await listChapters(input.slug)).reduce((sum, chapter) => sum + chapter.wordCount, 0);
      await queryStrict("UPDATE book_catalog SET total_words=$2 WHERE slug=$1 AND (graph_id IS NULL OR graph_id=$1)", [input.slug, wordCount]);
      costExecution = await createCostRun({ slug: input.slug, title: input.title, ownerUserId: currentUserId() ?? currentIdentity().userId ?? null,
        sourceRevision: input.sourceRevision, workflowId, chapterCount: chapters.length, wordCount }, true);
      const costRunId = costExecution.id;
      const origin = await input.onExecutionStarted?.(costExecution).catch(error => {
        if (error instanceof GeneralAgentError && ["LEASE_LOST", "RUN_CANCELLED"].includes(error.code)) throw error;
        console.warn("[拆书] 执行与聊天的可见性关联暂不可用，保持独立执行");
        return undefined;
      });
      if (origin) costExecution = { ...costExecution, origin };
      emitDeconstructionActivity(input.slug, "开始拆书", undefined, true, { kind: "run.started", execution: costExecution });
      // Clear a stop request only after the prior loop has actually released its lock.
      if (resume) await withCostContext({ runId: costRunId, execution: costExecution }, async () => {
        await clearDeconstructionPause(input.slug, { expectedPauseVersion: pauseBeforeResume });
        // 续跑回到库里记的真实位置，不打回起点：reset 成 stored 会让页面显示
        // 「入库师 0/N 像从头重拆」，要等编排器重新走回来才自愈——每次发版都吓一次。
        // failed 的书回到失败的那一关（与下方 resumeStage 同源），阶段内进度保留。
        // "ready" 已在上面 completed 早退拦掉；查不到可回位置时才退回 stored（旧行为）。
        const stage = previousState?.stage;
        const live = stage && stage !== "pending" && stage !== "failed" ? stage : null;
        const resumeAt = previousState?.failedStage ?? live;
        await advanceStage({
          slug: input.slug,
          // failedStage 落库时只写合法 stage 名（failDeconstruction 只记当前关），
          // DB 读回是宽 string，这里收窄回 advanceStage 的参数联合。
          stage: (resumeAt ?? "stored") as Parameters<typeof advanceStage>[0]["stage"],
          ...(previousState ? { done: previousState.stageDone } : {}),
        });
      });
      // The accepted background job outlives its submitting request/General lease.
      void withRequestThinkingOverride(thinking, () => withSourceStoreSignal(execution.signal, () => withCostContext({ runId: costRunId, execution: costExecution }, () => runDeconstructionInBackground({ ...input, costRunId, promptContext, ...(resume && previousState ? { resumeStage: previousState.failedStage || previousState.stage } : {}) }, execution.signal)), false))
        .finally(async () => {
          // 释放锁后再通知，页面才能回读到暂停完成，而非仍在收尾。
          await execution.release();
          const settled = await readDeconstructionExecution(input.slug, costRunId).catch(() => null);
          emitDeconstructionActivity(input.slug, "执行已退出", undefined, true,
            { kind: "run.released", execution: settled ?? costExecution });
        }).catch(() => undefined);
      return true;
    };
    try {
      return await withSourceStoreSignal(execution.signal, () => input.sourceId && options.runAsSourceOwner ? options.runAsSourceOwner(input.sourceId, dispatch)
        : !input.sourceId && options.runAsBookOwner ? options.runAsBookOwner(input.slug, dispatch) : dispatch());
    } catch (error) {
      if (costExecution) await finishCostRun(costExecution.id, "failed").catch(() => undefined);
      await execution.release(); throw error;
    }
  }

  /**
   * 一次拆书运行的输入组装：索引 IO、模型、图谱、分析器、检索索引、发布与登记端口。
   * 正常拆书（runDeconstructionInBackground）与页面「补拆」共用，模型解析与提示词上下文只有一处口径。
   */
  async function assembleDeconstructionRunInput(input: {
    readonly slug: string;
    readonly title: string;
    readonly author: string;
    readonly license: TianwangLicense;
    readonly bookDir: string;
    readonly sourceId?: string;
    readonly sourceRevision: string;
    readonly promptContext?: PromptContext;
    readonly costRunId?: string;
  }, signal: AbortSignal): Promise<Omit<StartDeconstructionRunInput,
    "signal" | "resumeStage" | "chapterBatches" | "chapterBatchSize" | "onEvent" | "chapterLimit" | "chapterNumbers" | "llmConcurrency">> {
    if (!options.getGraph) {
      throw new Error("拆书需要图谱端口（server 未注入 getGraph）");
    }
    const indexIO = input.sourceId
      ? await prepareSourceIndex({ ...input, sourceId: input.sourceId })
      : undefined;
    const config = await options.loadConfig();
    const resolved = options.resolveLLM
      ? await options.resolveLLM(input.slug)
      : { client: createLLMClient(config.llm), model: config.llm.model };
    const ownerId=currentUserId() ?? currentIdentity().userId;
    const runId=input.costRunId ?? randomUUID();
    const resolveExpert=options.resolveDeconstructionExpert;
    const experts=new Map<string,ReturnType<NonNullable<typeof resolveExpert>>>();
    const expertFor=ownerId && resolveExpert ? (stage:string)=>{
      const cached=experts.get(stage);
      if(cached) return cached;
      const pending=resolveExpert({ownerId,slug:input.slug,title:input.title,runId,stage})
        .catch(error=>{
          console.warn(`[拆书·专家] ${stage} 上下文暂不可用：${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        });
      experts.set(stage,pending);
      return pending;
    } : undefined;
    const agentSync = new AgentSync({
      projectRoot: options.projectRoot,
      client: resolved.client,
      model: resolved.model,
      language: "zh",
    });
    const graph = await options.getGraph();
    const promptContext: PromptContext = { bookId: undefined, genre: "", refs: [], ...input.promptContext };
    if (!promptContext.genre) {
      const rows = await graph.executeRead<{ genre?: string; subGenre?: string }>(
        "MATCH (g:Graph {graph_id: $graphId}) RETURN g.genre AS genre, g.sub_genre AS subGenre", { graphId: input.slug });
      promptContext.genre = [rows[0]?.genre, rows[0]?.subGenre].filter(value => typeof value === "string" && value.trim()).join(" ");
    }
    return {
      slug: input.slug,
      title: input.title,
      author: input.author,
      license: input.license,
      graphId: input.slug,
      sourceBlobKey: `${input.slug}/${input.sourceRevision}/`,
      bookDir: input.bookDir,
      ...(indexIO ? { indexIO } : {}),
      projectRoot: options.projectRoot,
      skillId: input.slug,
      sourceRevision: input.sourceRevision,
      graph,
      analyzerAgent: new TianwangDeconstructionAgent({
        client: resolved.client,
        model: resolved.model,
        projectRoot: options.projectRoot,
        // 瞬时错误（429/5xx/超时/空正文）在调用层重试。原先未传 → 默认不重试，
        // 一次抖动就走批次对半重试或整关失败（09-22 大书失败 6 次），比重试一次贵得多。
        retryProviderRequest: true,
      }, promptContext, createAnalysisCheckpointStore(graph, input.slug, input.sourceRevision),expertFor),
      agentCardFactory: options.agentCardFactory
        ?? ((bookId, entity) => agentSync.generateCardResult(bookId, entity)),
      publishSkill: options.publishDeconstructionSkill
        ?? (async () => { throw new Error("拆书需要发布端口（server 未注入 publishDeconstructionSkill）"); }),
      registerAsset: options.registerDeconstructionAsset ?? (async () => undefined),
      // 产出即入索引：每关收口就写，拆完才「找得到」而不只是「查得到」。
      // 没配 embedding/Neo4j 时 chunkStore 为空，upsertCollection 会抛，
      // 由 indexSafely 兜住——图谱照写，只是问答的语义辅路是空的。
      index: { ...retrieval,
        upsertCollection: (key, items, request) => withDeconstructionIndexPause(input.slug, signal,
          (inferenceSignal, shouldDeferEmbeddings) => retrieval.upsertCollection(key, items, { ...request, signal, inferenceSignal, shouldDeferEmbeddings })),
        repairCollections: keys => withDeconstructionIndexPause(input.slug, signal,
          (inferenceSignal, shouldDeferEmbeddings) => retrieval.repairCollections(keys, { signal, inferenceSignal, shouldDeferEmbeddings })),
      },
    };
  }

  async function runDeconstructionInBackground(input: {
    readonly costRunId?: string;
    readonly thinking?: boolean;
    readonly onExecutionStarted?: DeconstructionExecutionBinding["onExecutionStarted"];
    readonly resumeStage?: string;
    readonly slug: string;
    readonly title: string;
    readonly author: string;
    readonly license: TianwangLicense;
    readonly bookDir: string;
    readonly sourceId?: string;
    readonly workflowId?: string;
    readonly promptRefs?: ReadonlyArray<PromptRef>;
    readonly promptContext?: PromptContext;
    readonly genre?: string;
    readonly sourceRevision: string;
    readonly chapterLimit?: number;
    readonly chapterNumbers?: readonly number[];
  }, signal: AbortSignal): Promise<void> {
    try {
      const base = await assembleDeconstructionRunInput(input, signal);
      /*
       * 章纲批次按 **token 预算** 切好再传下去。
       *
       * 这段切分逻辑本来就存在（`chunkChapterNumbers`，按每章字数估重），
       * 但结果从来没离开过 `startSourceDeconstruction` 里的一行 console.log——
       * 纪事师那边一路走的是固定 10 章一批。网文的章长能差十倍，固定批在长章
       * 上必然超窗，撞 `finishReason=length` 后走二分重试，同一批原文被重复
       * 发送 2~3 次。《神秘复苏》1605 章理论 161 批、实际 346 次计费请求。
       */
      const chapterMeta = input.sourceId
        ? ChapterMetaSchema.array().parse(JSON.parse(await readAnalysisFile(input.sourceId, "chapters/index.json") ?? "[]"))
        : await listChapters(input.slug);
      const ordered = [...chapterMeta].sort((left, right) => left.number - right.number);
      const scope = input.chapterNumbers
        ? new Set(input.chapterNumbers)
        : input.chapterLimit !== undefined
          ? new Set(ordered.slice(0, input.chapterLimit).map((chapter) => chapter.number))
          : null;
      const scoped = ordered.filter((chapter) => !scope || scope.has(chapter.number));
      const tokensByNumber = new Map(scoped.map((c) => [c.number, Math.ceil((c.wordCount ?? 3_000) * 1.2)]));
      const chapterBatches = chunkChapterNumbers(
        scoped.map((chapter) => chapter.number),
        (n) => tokensByNumber.get(n) ?? 3_600,
      ).map((batch) => batch.chapterNumbers);
      if (chapterBatches.length > 0) {
        console.log(
          `[拆书] ${input.slug}：章纲分 ${chapterBatches.length} 批（${scoped.length} 章，`
          + `预算 ${CHAPTER_TOKEN_BUDGET} tokens/批，上限 ${CHAPTER_BATCH_MAX} 章/批，`
          + `并发 ${DEFAULT_LLM_CONCURRENCY}）`,
        );
      }

      const result = await startDeconstructionRun({
        signal,
        ...base,
        ...(input.resumeStage ? { resumeStage: input.resumeStage } : {}),
        ...(chapterBatches.length > 0 ? { chapterBatches } : {}),
        ...(input.chapterLimit !== undefined ? { chapterLimit: input.chapterLimit } : {}),
        ...(input.chapterNumbers ? { chapterNumbers: input.chapterNumbers } : {}),
        onEvent: (event) => {
          console.log(`[拆书·${input.slug}] ${event.message}`);
        },
      });

      if (input.costRunId) await finishCostRun(input.costRunId, result.partial || result.stopped ? "partial" : result.ok ? "completed" : "failed", result.stopped === true)
        .catch(() => console.warn(`[cost-ledger] run completion persistence failed: ${input.costRunId}`));
      // 拆书收口：文风画像升为独立风格资产（可挂任意新书、可进市场）。跳过/失败不拦拆书主流程。
      if ((result.ok || result.partial) && !result.stopped) {
        await generateDeconstructionStyleAsset({
          graph: base.graph, root: options.projectRoot, slug: input.slug, title: input.title,
          ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        }).then(style => console.log(style.assetId
          ? `[拆书]《${input.title}》风格资产已登记：${style.slug}`
          : `[拆书]《${input.title}》风格资产跳过：${style.skipped ?? "未知原因"}`))
          .catch((error: unknown) => console.warn(`[拆书]《${input.title}》风格资产生成失败：${error instanceof Error ? error.message : String(error)}`));
      }
      console.log(
        result.partial
          ? `[拆书]《${input.title}》${result.reason}`
          : result.stopped
            ? `[拆书]《${input.title}》已暂停`
            : result.ok
              ? `[拆书]《${input.title}》完成`
              : `[拆书]《${input.title}》失败于 ${result.failedMaster}：${result.reason}`,
      );
    } catch (error) {
      // 启动和产物核对都可能抛错；保留实际阶段，不能一律伪装成入库失败。
      if (input.costRunId) await finishCostRun(input.costRunId, "failed").catch(() => undefined);
      const reason = error instanceof Error ? error.message : String(error);
      const current = await readDeconstructionState(input.slug).catch(() => null);
      const stage = DECONSTRUCTION_STAGE_IDS.find(stage => stage === (current?.failedStage ?? current?.stage)) ?? "stored";
      console.error(`[拆书]《${input.title}》${stage} 失败：${reason}`);
      await failDeconstruction({
        slug: input.slug, stage, reason: `拆书执行失败：${reason}`,
      }).catch(() => undefined);
    }
  }

  async function chapterStepsRunInCreationFlow(): Promise<never> {
    throw new Error("章节步骤由创作流程执行（studio 未注册 creationLoopRunner）。");
  }

  async function creationLoopExecutors(bookId: string): Promise<ReadonlyArray<WorkflowStepExecutor>> {
    const base = await options.loadConfig();
    const resolved = options.resolveCreationLLM ? await options.resolveCreationLLM(bookId) : undefined;
    const config = resolved ? { ...base, llm: { ...base.llm, model: resolved.model } } : base;
    const client = resolved?.client ?? createLLMClient(config.llm);
    const foundationPort = options.createFoundationPort
      ? await options.createFoundationPort(config)
      : await defaultFoundationPort(config, client);
    const tianyanPipeline = options.tianyanPipeline;
    return createCreationLoopExecutors(eventStore, {
      intent: createIntentHandler(),
      ...createFoundationHandlers(foundationPort, {
        ...(tianyanPipeline
          ? {
              // 需求 §4 活文档:世界观/大纲/角色产出后 NER 合并进天衍图谱。
              enhanceGraph: async ({ graphId, text }) => {
                await tianyanPipeline.enhanceGraph({ graphId, text });
              },
            }
          : {}),
      }),
      // 章节步骤只由 studio 的创作流程（CreationCycleAgent）执行：线上运行时把执行交给
      // creationLoopRunner（server 注册）。这里不再装另一套写手。
      chapter_plan: chapterStepsRunInCreationFlow,
      chapter_write: chapterStepsRunInCreationFlow,
    }, undefined, readBookCreationThinking);
  }

  async function defaultFoundationPort(config: ProjectConfig, client: ReturnType<typeof createLLMClient>) {
    const configured = await loadConfiguredCapabilitySkills();
    return new CreationFoundationAgent({
      client,
      model: config.llm.model,
      projectRoot: options.projectRoot,
      skills: createSkillRegistry(configured),
    });
  }

  async function startPlan(
    plan: Parameters<WorkflowHarness["start"]>[0],
    executors: ReadonlyArray<WorkflowStepExecutor>,
  ): Promise<WorkflowSnapshot> {
    try {
      return await new WorkflowHarness({ eventStore, artifactStore, executors, ownerId, leaseMs, now }).start(plan);
    } catch (error) {
      if (error instanceof WorkflowVersionConflictError) {
        throw new Error(`Workflow ${plan.id} already exists.`);
      }
      throw error;
    }
  }

  async function latestWorkflow(
    kind: StudioWorkflowKind,
    bookId: string,
  ): Promise<WorkflowSnapshot | null> {
    const matched: WorkflowSnapshot[] = [];
    for (const workflowId of await eventStore.listWorkflowIds()) {
      const classification = await runtime.classifyWorkflow(workflowId);
      if (classification?.kind !== kind || classification.bookId !== bookId) continue;
      matched.push(await runtime.readWorkflow(workflowId));
    }
    matched.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return matched[0] ?? null;
  }

  async function readStepArtifact(
    workflow: WorkflowSnapshot,
    stepId: string,
    kind: string,
    schema?: { parse(value: unknown): unknown },
  ): Promise<unknown | null> {
    const artifact = workflow.steps.find((step) => step.id === stepId)?.artifacts.find((candidate) => candidate.kind === kind);
    if (!artifact) return null;
    // read() 自带摘要校验：对不上返回 null，不该拿一份来路不明的产物往下走。
    const raw = await artifactStore.read(artifact);
    if (raw === null) throw new Error(`Workflow artifact ${artifact.id} failed digest verification.`);
    const parsed = JSON.parse(raw) as unknown;
    return schema ? schema.parse(parsed) : parsed;
  }

  async function verifyWorkflowArtifacts(
    workflow: WorkflowSnapshot,
  ): Promise<ReadonlyArray<{ readonly artifactId: string; readonly sha256: string }>> {
    const verified: Array<{ readonly artifactId: string; readonly sha256: string }> = [];
    for (const artifact of workflow.steps.flatMap((step) => step.artifacts)) {
      const cacheKey = `${artifact.id}:${artifact.sha256}:${artifact.size}`;
      if (!verifiedArtifactDigests.has(cacheKey)) {
        if (!await artifactStore.verify(artifact)) continue;
        verifiedArtifactDigests.add(cacheKey);
      }
      verified.push({ artifactId: artifact.id, sha256: artifact.sha256 });
    }
    return verified;
  }

  async function readTianwangIndexGraph(workflowId: string): Promise<TianwangIndexGraph> {
    let firstInput: Readonly<Record<string, unknown>> | undefined;
    if (typeof eventStore.planMetadata === "function" && typeof eventStore.stepPlan === "function") {
      const meta = await eventStore.planMetadata(workflowId);
      if (meta?.steps[0]) {
        firstInput = (await eventStore.stepPlan(workflowId, meta.steps[0].id))?.input;
      }
    }
    if (!firstInput) {
      const plan = readWorkflowPlan(await eventStore.read(workflowId));
      firstInput = plan.steps[0]?.input;
    }
    const bookDir = requiredString(firstInput?.bookDir, "Tianwang index bookDir");
    const index = TianwangNovelIndexSchema.parse(await new TianwangNovelIndexStore(bookDir).load());
    const branches = flattenTianwangIndexBranches(index);
    const nodes = new Map<TianwangIndexGraph["nodes"][number]["id"], TianwangIndexGraph["nodes"][number]>();
    const edges = new Map<TianwangIndexGraph["edges"][number]["id"], TianwangIndexGraph["edges"][number]>();
    const documentId = `document:${index.bookId}`;
    nodes.set(documentId, { id: documentId, kind: "document", label: index.title });
    for (const branch of branches) {
      const nodeId = `section:${branch.id}`;
      nodes.set(nodeId, { id: nodeId, kind: "section", label: branch.title });
      const parentId = branch.parentId ? `section:${branch.parentId}` : documentId;
      const id = `contains:${parentId}:${nodeId}`;
      edges.set(id, { id, source: parentId, target: nodeId, kind: "contains" });
    }
    for (const chapter of index.chapters) {
      const nodeId = `chapter:${chapter.id}`;
      nodes.set(nodeId, { id: nodeId, kind: "chapter", label: chapter.title });
      const parent = tianwangIndexBranchForChapter(branches, chapter.chapterNumber);
      const parentId = parent ? `section:${parent.id}` : documentId;
      const id = `contains:${parentId}:${nodeId}`;
      edges.set(id, { id, source: parentId, target: nodeId, kind: "contains" });
    }
    return {
      nodes: [...nodes.values()],
      edges: [...edges.values()],
      indexedNodes: nodes.size,
      visibleIndexedNodes: nodes.size,
    };
  }
}

async function initializeKnowledgeGraph(options: StudioTianwangRuntimeOptions): Promise<{
  readonly status: TianwangKnowledgeGraphStatus;
  readonly store: StudioKnowledgeGraphStore | null;
  readonly projectionStore: Pick<StudioKnowledgeGraphStore, "replaceProjection">;
}> {
  const environment = options.environment ?? process.env;
  const configuredValues = [
    environment.SKOOB_NEO4J_URI,
    environment.SKOOB_NEO4J_USER,
    environment.SKOOB_NEO4J_PASSWORD,
  ];
  let store = options.knowledgeGraphStore;
  if (!store && configuredValues.every((value) => !value?.trim())) {
    return unavailableKnowledgeGraph({
      status: "unavailable",
      reason: "not_configured",
      message: "Neo4j knowledge graph is not configured.",
    });
  }
  if (!store && configuredValues.some((value) => !value?.trim())) {
    return unavailableKnowledgeGraph({
      status: "unavailable",
      reason: "invalid_configuration",
      message: "Neo4j knowledge graph configuration requires URI, user, and password.",
    });
  }
  store ??= new Neo4jKnowledgeGraphStore({
    uri: environment.SKOOB_NEO4J_URI!,
    username: environment.SKOOB_NEO4J_USER!,
    password: environment.SKOOB_NEO4J_PASSWORD!,
    ...(environment.SKOOB_NEO4J_DATABASE?.trim()
      ? { database: environment.SKOOB_NEO4J_DATABASE.trim() }
      : {}),
  });
  try {
    await store.verifyConnectivity();
    await store.initializeSchema();
    return { status: { status: "available" }, store, projectionStore: store };
  } catch (error) {
    await store.close();
    const message = error instanceof Error ? error.message : String(error);
    return unavailableKnowledgeGraph({
      status: "unavailable",
      reason: "unreachable",
      message: `Neo4j knowledge graph is unavailable: ${message}`,
    });
  }
}

function unavailableKnowledgeGraph(
  status: Exclude<TianwangKnowledgeGraphStatus, { readonly status: "available" }>,
): {
  readonly status: TianwangKnowledgeGraphStatus;
  readonly store: null;
  readonly projectionStore: Pick<StudioKnowledgeGraphStore, "replaceProjection">;
} {
  return {
    status,
    store: null,
    projectionStore: {
      async replaceProjection() {
        throw new TianwangKnowledgeGraphUnavailableError(status);
      },
    },
  };
}

function classifyFromMetadata(
  plan: { readonly mode: string; readonly steps: ReadonlyArray<{ readonly type: string }> },
  firstInput: Readonly<Record<string, unknown>> | undefined,
  status: WorkflowSnapshot["status"],
  consecutiveResumes: number,
): StudioWorkflowClassification | undefined {
  if (!firstInput) return undefined;
  if (plan.mode === "index" && plan.steps.some((step) => step.type === "tianwang-index-build")) {
    return { supported: true, kind: "novel-index", bookId: requiredString(firstInput.bookId, "Novel index bookId"), status, consecutiveResumes };
  }
  if (plan.mode === "deconstruct" && plan.steps.some((step) => (
    step.type === "tianwang-publish-novel-skill" || step.type === "tianwang-long-expand-deconstruction"
  ))) {
    const source = requiredRecord(firstInput.source, "Tianwang source");
    return { supported: true, kind: "deconstruction", bookId: requiredString(source.sourceBookId, "sourceBookId"), status, consecutiveResumes };
  }
  if (plan.mode === "write" && (plan.steps[0]?.type === "intent" || plan.steps[0]?.type === "worldview") && plan.steps.some((step) => step.type === "chapter_write")) {
    return { supported: true, kind: "creation-loop", bookId: requiredString(firstInput.bookId, "bookId"), status, consecutiveResumes };
  }
  return undefined;
}

function classify(events: ReadonlyArray<PersistedWorkflowEvent>): StudioWorkflowClassification | undefined {
  const plan = readWorkflowPlan(events);
  const snapshot = projectWorkflow(events);
  return classifyFromMetadata(plan, plan.steps[0]?.input, snapshot.status, countConsecutiveResumes(events));
}

function creationReviewContext(execution: CreationLoopStepExecution): string | undefined {
  const feedback = execution.reviewFeedback?.trim();
  if (!feedback) return undefined;
  return `Creation Loop author revision feedback for ${execution.context.stepId}:\n${feedback}`;
}

async function requireBookDir(projectRoot: string, bookId: string): Promise<string> {
  const state = new StateManager(projectRoot);
  await state.loadBookConfig(bookId);
  return state.bookDir(bookId);
}

async function assertCreationBookTarget(projectRoot: string, bookId: string): Promise<void> {
  const state = new StateManager(projectRoot);
  const existing = await state.listBooks();
  if (existing.includes(bookId)) throw new Error(`Creation Loop book ${bookId} already exists.`);
}

function requiredRecord(value: unknown, name: string): Readonly<Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} is invalid.`);
  return value as Readonly<Record<string, unknown>>;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is invalid.`);
  return value;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT";
}

function digestJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}


/**
 * 找出这本母本正在进行中的拆书任务（有则复用，不重复开）。
 *
 * 两个容易踩的点：
 *
 * 1. **书的标识直接取自 classify** —— 它已经从工作流计划的首步输入里解出
 *    `bookId (= sourceBookId)`。此前另存了一份 workflowId→slug 的内存 Map，
 *    进程一重启就空，防重随之失效。
 *
 * 2. **`failed` 也算占用中** —— 进程被 kill 时正在执行的那一步会记成失败、
 *    工作流转 `failed`，随后由 worker 自动恢复。若只挡 queued/running，
 *    重启到恢复之间的窗口里再触发一次，就会又开一个任务，和恢复的那个
 *    抢同一本书。实测这样并存出 5 个任务，进度散在 1/5/7/41/140 步。
 *
 * 真正跑不通的任务由用户显式取消——`cancelled` 才放行新任务。
 */
export async function findActiveDeconstruction(
  workflowIds: ReadonlyArray<string>,
  classify: (id: string) => Promise<{ kind?: string; bookId?: string; status?: string } | undefined>
    | { kind?: string; bookId?: string; status?: string } | undefined,
  sourceId: string,
): Promise<string | undefined> {
  for (const id of workflowIds) {
    const cls = await classify(id);
    if (cls?.kind !== "deconstruction") continue;
    if (cls.status === "succeeded" || cls.status === "cancelled") continue;
    if (cls.bookId === sourceId) return id;
  }
  return undefined;
}

/**
 * 上次成功推进或明确用户重试之后，自动恢复了几次。
 *
 * 与 PG 调度使用同一个事件预算，用户重试开始新的一轮。
 * 语义是「一直恢复但一步都没跑成」——真跑不通的任务才会攒起来；
 * 只要有一步确认，计数自然归零。
 *
 * 这个数原先是 worker 里的一个内存 `Set`，进程重启就清零：无限重启等于
 * 无限重试，而长任务正常重启多次又会被误判成反复失败。事实本就在事件日志里，
 * 直接数它，不另存一份。
 */
export function countConsecutiveResumes(
  events: ReadonlyArray<PersistedWorkflowEvent>,
): number {
  return countAutomaticWorkflowResumes(events);
}
