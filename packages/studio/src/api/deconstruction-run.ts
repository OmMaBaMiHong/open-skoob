import { withLlmCallScope } from "@skoob/core";
import { parseRealmLadders } from "@skoob/core";
import { canAnalyzeEntityProfile, clampPlotWeight, RELATION_GOVERNANCE_VERSION } from "@skoob/core";
import { createAnalysisCheckpointStore } from "./deconstruction-analysis-store.js";
import { createHash } from "node:crypto";
/**
 * 拆书运行时接线 —— 把编排器、七位师傅、真实的模型/图谱/数据库拼在一起。
 *
 * 三个模块各管一段，这里是唯一把它们接上的地方：
 *   core/tianwang/deconstruction-pipeline  顺序、门禁、失败策略（纯逻辑）
 *   api/deconstruction-masters             每位师傅干什么（靠端口，可测）
 *   本模块                                 端口 → 真实依赖
 *
 * 之所以把接线单独放一个文件：`deconstruction-masters.ts` 里一行 `import`
 * 都不碰 Neo4j 驱动、LLM 客户端和 Postgres，它才能在毫秒级跑完 37 个单测。
 * 一旦让它直接 new 一个 Neo4jService，那些测试就得起数据库，也就不会有人跑了。
 */
import {
  runDeconstruction, CycleBriefSchema, VolumeBriefSchema,
  materializeTianwangChapterCardBatch,
  evidenceNodesForChapter,
  loadNovelIndex,
  loadVerifiedEvidence,
  requiredChapter,
  TianwangChapterCardBatchDraftSchema,
  TianwangDeconstructionAgent,
  type DeconstructionEvent,
  type DeconstructionRunResult,
  type DeconstructionStatePort,
  type WorkflowUsage,
  mergeWorkflowUsage,
  TianwangSkillPublisher, publishUnifiedBookSkill,
} from "@skoob/core";
import type { TianwangNovelIndex } from "@skoob/engine-contracts";
import type { AgentCardOutcome, TianwangLicense } from "@skoob/core";
import {
  advanceStage, reportStageProgress, reportUsage, failDeconstruction, completeDeconstruction,
  pausePartialDeconstruction,
  queryStrict,
} from "@skoob/core/db";
import { z } from "zod";
import { ASSET_LICENSE_TAG_VALUES, genreDisplayTags } from "./deconstruction-labels.js";
import { buildBookDataFromGraph } from "./book-data-from-graph.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TianwangIndexIO } from "./tianwang-source-io.js";
import { uploadSource, isDeconstructionPaused, readSourceRow, saveNovelLocator, emitDeconstructionActivity, emitDeconstructionLlmProgress } from "@skoob/core/db";
import { OpeningProfileSchema, buildSourceLocator } from "@skoob/core";
import {
  buildMasterHandlers, syncBookVocabulary,
  type AnalyzerPort, type PublishPort, type GraphWritePort, type IndexPort,
  type DeconstructionIndex, type ExtractedAssets, type ExtractedEntity, type ExtractedRelation,
  type AgentProfile, type MasterHandlerDeps,
  readEntityIdentities,
  reconcileUnavailableChapters, repairUnavailableChapters, reportActivity,
  type ChapterRepairPlan, type ChapterRepairOutcome, type ChapterRepairDeps,
} from "./deconstruction-masters.js";
import { collectDeconstructionFacts, type AuditGraphPort } from "./deconstruction-audit.js";
import { findPublishedSkillId } from "./deconstruction-record.js";
import { backupSkill } from "./skill-archive.js";
import { syncDeconstructionExpertTeam } from "./deconstruction-expert-team.js";

/** 生成一张 14 字段档案的能力（studio 注入 AgentSync.generateCardResult）。 */
export type AgentCardFactory = (
  bookId: string,
  entity: { name: string; entityType: string; plot_weight?: number; context?: string; includeDisplayLabels?: boolean },
) => Promise<AgentCardOutcome>;

export interface StartDeconstructionRunInput {
  readonly resumeStage?: string;
  readonly signal?: AbortSignal;
  readonly slug: string;
  readonly title: string;
  /** 图谱 id 与 slug 统一——查书即查图谱。 */
  readonly graphId?: string;
  readonly sourceBlobKey: string;
  readonly bookDir: string;
  /** 上传母本的索引和正文使用对象存储；写作书籍保留默认存储。 */
  readonly indexIO?: TianwangIndexIO;
  readonly projectRoot: string;
  readonly skillId: string;
  readonly sourceRevision: string;
  readonly author: string;
  readonly license: TianwangLicense;
  readonly graph: GraphWritePort & AuditGraphPort;
  /** 拆书分析器；不传就按 agentContext 现造一个。 */
  readonly analyzerAgent: TianwangDeconstructionAgent;
  readonly agentCardFactory: AgentCardFactory;
  /** 发布后的登记回调（库内镜像）。发布本身在本模块内从图谱装配，不再依赖注入。 */
  readonly publishSkill: (input: { slug: string; graphId: string; skillId?: string }) => Promise<number>;
  readonly registerAsset: (input: { slug: string; graphId: string; skillId?: string }) => Promise<void>;
  readonly onEvent?: (event: DeconstructionEvent) => void;
  readonly chapterBatchSize?: number;
  /**
   * 章纲批次的按 token 预算切分结果（runtime 按每章字数算好）。
   * 传了就用它，`chapterBatchSize` 只是没传时的回退。
   */
  readonly chapterBatches?: ReadonlyArray<ReadonlyArray<number>>;
  /**
   * 同时在跑几个模型调用。默认 {@link DEFAULT_LLM_CONCURRENCY}。
   *
   * 拆书里每一批章纲、每一个循环、每一个关系窗口之间互不依赖，原来却全是
   * 串行 await——1605 章的书跑了十几个小时，瓶颈全程是在等网络。
   * 上界放在接线层而不是写死在师傅里，是因为它取决于网关配额。
   */
  readonly llmConcurrency?: number;
  /**
   * 检索索引（产出即入索引）。
   *
   * 不传就跳过——图谱照写、拆书照跑，只是知识库问答的语义辅路是空的。
   * 生产环境应当传 `tianwangRetrieval`。
   */
  readonly index?: IndexPort;
  /**
   * 只拆前 N 章（验证用）。
   *
   * 索引在这里就被截断，所以下游全部一致：章骨架建 N 章、门禁期望 N 章、
   * 循环在 N 章里切。**不能只让纪事师少读几章**——那样门禁会按全书章数
   * 判定，永远差着，看起来像失败，其实是被限制了。
   */
  readonly chapterLimit?: number;
  readonly chapterNumbers?: readonly number[];
}

/**
 * 同一本书的活跃拆书循环登记 —— 防「两个循环写同一本书」。
 *
 * `beginDeconstruction` 的防重入是**基于数据库状态**的（stage 在 OCCUPIED 里就拒），
 * 它看不见还活在内存里的循环。实测踩到过：force 重置把 stage 置回 pending、
 * 同时清掉 paused_at——于是新 run 被放行，而**用户刚暂停的那个旧循环也被复活**，
 * 两个循环并发写同一本书的图谱，产出互相污染（一个以为自己在处理 50 个实体，
 * 另一个只有 7 个）。
 *
 * 这里给每次 run 发一个令牌：开新 run 就顶掉旧令牌，旧循环在下一个检查点
 * 发现令牌已换，自己干净退出。跨进程的情况仍由数据库防重入 + 暂停标记覆盖。
 */
const ACTIVE_RUNS = new Map<string, symbol>();

/**
 * 默认并发度。
 *
 * 4 是保守值：档案生成那条路早就在用 5 路并发且稳定，说明网关扛得住；
 * 但章纲批次的单次输入比档案大一个量级，所以起步低一档。
 * 可用 `SKOOB_TIANWANG_LLM_CONCURRENCY` 按部署调，不改代码。
 */
export const DEFAULT_LLM_CONCURRENCY = Math.max(
  1,
  Number(process.env.SKOOB_TIANWANG_LLM_CONCURRENCY) || 5,
);

/** 状态机端口：直接转发给 `@skoob/core/db`，签名已经对齐。 */
const STATE_PORT: DeconstructionStatePort = {
  advanceStage,
  reportStageProgress,
  reportUsage,
  failDeconstruction,
  completeDeconstruction,
  pausePartialDeconstruction,
};

/** 有界并发映射：最多 `limit` 个并行，结果保持输入顺序。 */
async function mapWithConcurrency<Item, Result>(
  items: ReadonlyArray<Item>,
  limit: number,
  fn: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length);
  let next = 0;
  let failure: unknown;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length || failure) return;
      try { results[index] = await fn(items[index]!); } catch (error) { failure = error; return; }
    }
  });
  await Promise.all(workers);
  if (failure) throw failure;
  return results;
}

/** 把索引摊成师傅要的形状（章号 + 卷名）。 */
function toDeconstructionIndex(index: TianwangNovelIndex): DeconstructionIndex {
  const volumes: string[] = [];
  const chapters = index.chapters.map((chapter: TianwangNovelIndex["chapters"][number]) => {
    const volume = (chapter as { volume?: string }).volume;
    if (volume && !volumes.includes(volume)) volumes.push(volume);
    return {
      id: chapter.id,
      number: chapter.chapterNumber,
      title: chapter.title,
      volume,
    };
  });
  return { chapters, volumes };
}

/**
 * 按章号取正文切片——给检索索引与占位章预判用。
 *
 * 母本常常只有一两个源文件、几百章共用，按索引里的 startOffset/endOffset 切，
 * 源文件用 Map 缓存只读一次。不校验 sha256：索引用途取到什么用什么，
 * 真正要求溯源可验的是证据链那条路（`loadVerifiedEvidence`）。
 */
function chapterTextReader(
  input: Pick<StartDeconstructionRunInput, "bookDir" | "indexIO">, fullIndex: TianwangNovelIndex,
): NonNullable<MasterHandlerDeps["readChapterTexts"]> {
  return async (_slug, numbers) => {
    const wanted = new Set(numbers);
    const sources = new Map<string, string>();
    const out = new Map<number, string>();
    for (const chapter of fullIndex.chapters) {
      if (!wanted.has(chapter.chapterNumber)) continue;
      let source = sources.get(chapter.sourcePath);
      if (source === undefined) {
        source = input.indexIO
          ? await input.indexIO.readSource(chapter.sourcePath)
          : await readFile(join(input.bookDir, chapter.sourcePath), "utf-8");
        sources.set(chapter.sourcePath, source);
      }
      out.set(chapter.chapterNumber, source.slice(chapter.startOffset, chapter.endOffset));
    }
    return out;
  };
}

/**
 * 分析器适配 —— 把师傅要的四个方法接到真实的 `TianwangDeconstructionAgent`。
 *
 * 模型返回的是草稿，必须过 `materializeTianwangChapterCardBatch` 那道
 * 物化校验才算数：它会验每章有且只有一张卡、evidenceNodeIds 只引用该章的
 * 证据节点。少一章、多一章、引错证据都在那里被挡住。
 */
/**
 * 把拆书分析器接到 LLM agent 上。
 *
 * 导出仅为可测：关系分批、批内失败降级这类逻辑必须能单独验，
 * 否则只能靠跑一次几小时的真实拆书才发现问题（红楼就是这么发现的）。
 */
export function buildAnalyzer(input: StartDeconstructionRunInput, index: TianwangNovelIndex): AnalyzerPort {
  const { bookDir, analyzerAgent, slug } = input;
  /** 分析器要的来源五要素，三处调用共用一份。 */
  const source = {
    sourceBookId: slug,
    title: input.title,
    author: input.author,
    sourceSha256: input.sourceRevision,
    license: input.license,
  };
  return {
    recoverAnalysis: request => analyzerAgent.recoverAnalysis(request),
    async chapterCards({ chapterNodeIds }) {
      const chapters = await Promise.all(chapterNodeIds.map(async (id) => {
        const chapter = requiredChapter(index, id);
        const evidenceNodes = evidenceNodesForChapter(index, chapter);
        return { chapter, evidenceNodes, evidence: await loadVerifiedEvidence(bookDir, evidenceNodes, input.indexIO) };
      }));
      if (!analyzerAgent.analyzeChapterBatch) {
        throw new Error("拆书分析器不支持批量章卡");
      }
      const generation = await analyzerAgent.analyzeChapterBatch({ source, chapters });
      const drafts = z.array(TianwangChapterCardBatchDraftSchema).min(1).parse(generation.value);
      // 容缺：坏卡已在上游隔离，本批可能不满额——缺的章由续跑+100% 门禁兜底。
      const cards = materializeTianwangChapterCardBatch({
        index, chapterNodeIds, drafts, tolerateMissing: true,
      });
      /*
       * 不再手抄字段列表——这里是同一类掐料 bug 的**第四个**发生点：
       * 物化、Cypher、建卡、这里，四处各自维护一份字段清单，谁加字段都
       * 至少漏一处。实测：purpose/stateChanges/nextChapterBridge 刚加进章卡，
       * 就在这里被静默丢掉。摊开整张卡，只挑掉不需要下传的键。
       */
      return cards.map(({ title: _title, evidenceRefs: _refs, ...card }) => card);
    },

    /** 批失败异常分析智能体：模型定位根因，判定瞬时（补枪重试）/确定性（跳过标记）。 */
    async analyzeFailure(input) {
      if (!analyzerAgent.analyzeFailure) {
        throw new Error("拆书分析器不支持异常分析");
      }
      return analyzerAgent.analyzeFailure(input);
    },

    /**
     * 开卷分析 —— 只读黄金三章。
     *
     * 复用 analyzeChapterBatch 的取证管道（章节原文 + evidence），但换一套
     * 提示词：要的是「这是一本什么书」，不是「这三章发生了什么」。
     */
    async openingProfile({ chapterNodeIds }) {
      const chapters = await Promise.all(chapterNodeIds.map(async (id) => {
        const chapter = requiredChapter(index, id);
        const evidenceNodes = evidenceNodesForChapter(index, chapter);
        return { chapter, evidenceNodes, evidence: await loadVerifiedEvidence(bookDir, evidenceNodes, input.indexIO) };
      }));
      const graphId = input.graphId ?? slug;
      const [saved] = await input.graph.executeRead<{ checkpoint?: string }>(
        `MATCH (g:Graph {graph_id:$graphId}) RETURN g.opening_checkpoint AS checkpoint`, { graphId },
      );
      // 与正式开卷产物一起保存在图数据库，进程重启仍可从已完成章节续跑。
      let entries: Record<string, unknown> = {};
      if (saved?.checkpoint) {
        const checkpoint = JSON.parse(saved.checkpoint);
        if (checkpoint.revision === input.sourceRevision && checkpoint.entries && typeof checkpoint.entries === "object") {
          entries = checkpoint.entries;
        }
      }
      const generation = await analyzerAgent.analyzeOpening({ source, chapters }, {
        read: async (key) => entries[key],
        write: async (key, value) => {
          entries[key] = value;
          await input.graph.executeWrite(
            `MERGE (g:Graph {graph_id:$graphId}) SET g.opening_checkpoint=$checkpoint`,
            { graphId, checkpoint: JSON.stringify({ revision: input.sourceRevision, entries }) },
          );
        },
      });
      return OpeningProfileSchema.parse(generation.value);
    },

    /**
     * 全书情绪打分 —— 只喂摘要不喂正文。
     *
     * 一次调用打完全书：分批的基准会漂，第 1 批的 8 分和第 30 批的 8 分不是
     * 一回事，画出来的曲线是噪声。1440 章的摘要拼起来仍在窗口内。
     */
    async scoreEmotion({ chapters, guidance }) {
      const generation = await analyzerAgent.scoreEmotion({
        source,
        chapters: chapters.map((c) => ({ number: c.number, summary: c.summary })),
        ...(guidance ? { executionGuidance: guidance } : {}),
      } as never);
      return z.array(z.object({
        number: z.number().int(),
        intensity: z.number().min(0).max(10),
        valence: z.number().min(-5).max(5).default(0),
      })).parse(generation.value);
    },

    /**
     * 给**已经划好边界**的循环收口成完整故事。模型只还原，不划分。
     *
     * 这里原来把每章压成 `{number, summary}` 才递给模型——**整条链路上第三个
     * 把数据掐掉的地方**（前两个：脉络师的 Cypher 不取 events/hooks，
     * 建卡时又把它们清成空数组）。三处各自看都"只是没传"，合起来的效果是
     * 模型永远只能看见一句摘要，于是只能写出放之四海而皆准的空话。
     */
    async summarizeCycle({ chapters, boundaryReason, guidance }) {
      const generation = await analyzerAgent.summarizeCycle({
        source, boundaryReason, ...(guidance ? { executionGuidance: guidance } : {}),
        chapters: chapters.map((c) => ({
          number: c.chapterNumber,
          title: c.title ?? "",
          summary: c.summary,
          events: c.events ?? [],
          hooks: c.hooks ?? [],
          cast: (c.appearances ?? []).map((a) => a.name),
          climaxLevel: c.climaxLevel,
          emotionIntensity: c.emotionIntensity ?? 0,
          place: c.place ?? "",
          timeJump: c.timeJump ?? false,
          foreshadowPlanted: c.foreshadow?.planted ?? [],
          foreshadowPaidOff: c.foreshadow?.paidOff ?? [],
        })),
      } as never);
      return CycleBriefSchema.parse(generation.value);
    },

    async summarizeVolume({ cycles, guidance }) {
      const generation = await analyzerAgent.summarizeVolume({ source, cycles, ...(guidance ? { executionGuidance: guidance } : {}) } as never);
      return VolumeBriefSchema.parse(generation.value);
    },

    async reverseOutline({ cycles, guidance }) {
      // Keep the model's evidence references small; expand them back to indexed
      // chapter evidence before any conclusion reaches persistence.
      const evidenceByReference = new Map<string, string[]>();
      const narrativeUnits = cycles.map((cycle, i) => {
        const evidenceNodeIds = index.chapters
          .filter((chapter) => chapter.chapterNumber >= Math.min(...cycle.chapterNumbers)
            && chapter.chapterNumber <= Math.max(...cycle.chapterNumbers))
          .flatMap((chapter) => evidenceNodesForChapter(index, chapter).map((node) => node.id));
        if (evidenceNodeIds.length === 0) throw new Error(`Reverse outline unit ${cycle.id} has no indexed evidence`);
        const reference = `outline-evidence-${i + 1}`;
        evidenceByReference.set(reference, evidenceNodeIds);
        for (const id of evidenceNodeIds) evidenceByReference.set(id, [id]);
        return { ...cycle, evidenceNodeIds: [reference] };
      });
      const generation = await analyzerAgent.buildReverseOutline({
        source,
        narrativeUnits,
        ...(guidance ? { executionGuidance: guidance } : {}),
      } as unknown as Parameters<typeof analyzerAgent.buildReverseOutline>[0]);
      const conclusions = z.array(z.object({
        id: z.string().min(1).optional(),
        type: z.string().min(1).optional(),
        kind: z.string().min(1).optional(),
        title: z.string().min(1),
        summary: z.string().default(""),
        evidenceNodeIds: z.array(z.string().min(1)).min(1),
      }).passthrough()).parse(generation.value);
      return conclusions.map((c, i) => ({
        ...c,
        id: c.id ?? `outline-${i + 1}`,
        // 模型这边字段名历史上叫 type，门禁数的是 kind——在这里归一，
        // 不要让两套命名一路传到图谱里。
        kind: c.kind ?? c.type ?? "unknown",
        title: c.title,
        summary: c.summary,
        evidenceNodeIds: [...new Set(c.evidenceNodeIds.flatMap((reference) => {
          const ids = evidenceByReference.get(reference);
          if (!ids) throw new Error(`Reverse outline returned unknown evidence reference: ${reference}`);
          return ids;
        }))],
      }));
    },

    /**
     * 生成 14 字段档案 —— 走写书那套 agent-sync，**不另造一套**。
     *
     * 拆出来的角色要能直接当写书的智能体用，那就必须是同一个生成器、同一份
     * schema。另写一套「拆书专用的角色卡」迟早和写书那边漂移，二创时两边对不上。
     *
     * context 是这个角色**实际出场那些章**的剧情摘要——这是「随剧情进化」的
     * 落点：第 3 章的朱慈和第 90 章的朱慈拿到的上下文不同，生成的档案自然不同。
     */
    /** 黄金三章体检——复用取证管道（原文+evidence），换一套诊断提示词。 */
    async goldenThree({ chapterNodeIds }) {
      const chapters = await Promise.all(chapterNodeIds.map(async (id) => {
        const chapter = requiredChapter(index, id);
        const evidenceNodes = evidenceNodesForChapter(index, chapter);
        return { chapter, evidenceNodes, evidence: await loadVerifiedEvidence(bookDir, evidenceNodes, input.indexIO) };
      }));
      const generation = await analyzerAgent.goldenThree({ source, chapters } as never);
      return generation.value as Awaited<ReturnType<NonNullable<AnalyzerPort["goldenThree"]>>>;
    },

    /**
     * 伏笔梳理。此前**从未实现**——端口是可选的，适配器一直没接，
     * 于是每本书的伏笔都是 0，「未回收伏笔是二创最该继承的资产」一直是空话。
     */
    async foreshadows({ cycles, chapterMarks }) {
      if ((chapterMarks?.length ?? 0) === 0) return []; // 没有埋点就没有可归并的
      const generation = await analyzerAgent.foreshadows({ source, cycles, chapterMarks } as never);
      const parsed = z.object({
        foreshadows: z.array(z.object({
          id: z.string().min(1), title: z.string().min(1),
          setup: z.string().default(""), payoff: z.string().default(""),
          status: z.string().default("未回收"),
          chapterStart: z.number().int().positive().nullable().default(null),
          chapterEnd: z.number().int().positive().nullable().default(null),
        })).default([]),
      }).safeParse(generation.value);
      if (!parsed.success) {
        console.warn(`[拆书·伏笔] ${slug}：返回不合规，按无伏笔处理——${parsed.error.message}`);
        return [];
      }
      return parsed.data.foreshadows.map((f) => ({
        id: f.id, title: f.title, setup: f.setup, payoff: f.payoff, status: f.status,
        ...(f.chapterStart !== null ? { chapterStart: f.chapterStart } : {}),
        ...(f.chapterEnd !== null ? { chapterEnd: f.chapterEnd } : {}),
      }));
    },

    /** 世界观总纲（全书收口）。对齐写书侧 WorldviewFoundationOutput。 */
    async worldviewSummary(input) {
      const generation = await analyzerAgent.worldviewSummary({ source, ...input } as never);
      return z.object({
        storyFrame: z.string().min(1),
        bookRules: z.string().default(""),
        worldSettings: z.string().default(""),
        coreConflict: z.string().default(""),
        protagonist: z.string().default(""),
        antagonist: z.string().default(""),
        goldFingerLate: z.string().default(""),
      }).passthrough().parse(generation.value);
    },

    /** 境界天梯（天梯师）。没有升级线的书返回 null。 */
    async realmLadder(input) {
      const generation = await analyzerAgent.realmLadder({ source, ...input } as never);
      return parseRealmLadders(generation.value, "deconstructed");
    },

    /**
     * 关系提取 —— **按窗口问一次**，不再做「实体组 × 全书摘要」的交叉扫描。
     *
     * 原来的实现是两层循环：每 24 个实体一组，每组都把**全书**章纲摘要分块扫一遍。
     * 《神秘复苏》1605 章实测：1647 个实体 = 69 组，摘要 229,672 字符 = 20 块，
     * 69 × 20 = **1380 次调用**，而且每次还要附上全量 1647 个实体名当候选终点。
     * 全书章纲被重复发送 69 遍；实测这一关 43 个批次就烧掉 $7.06，跑完要 $220 左右。
     *
     * 错的是建模，不是参数：**关系是局部事实**——两个人在同一段剧情里发生了什么，
     * 只有那一段剧情能作证。拿全书去问一个实体，绝大部分输入与答案无关。
     *
     * 现在由调用方按叙事窗口切好，一个窗口一次调用：输入是**这个窗口的章纲**加上
     * **这个窗口真正出过场的实体**（十几到几十个，不是 1647 个）。跨窗口的关系靠
     * 端点合并自然汇合——同一对端点在多个窗口被观察到，就是同一条边的多份证据。
     * 调用数从 O(实体数 × 章数) 降到 O(章数)，全书章纲只过一遍。
     *
     * 窗口内仍保留失败降级：太长就对半切，切到单章还不行才如实报错待续跑。
     */
    async entityRelations({ entities, chapters }) {
      if (entities.length < 2) return [];
      const RelationsSchema = z.object({
        relations: z.array(z.object({
          source: z.string().min(1), target: z.string().min(1),
          // 事件可以不给类别；关系的类别在设定师入图时核对，这里如实带回。
          kind: z.string().default(""), summary: z.string().default(""),
          label: z.string().optional(),
          nature: z.enum(["relation","event"]).optional().catch(undefined),
          polarity: z.string().optional(),
        }).passthrough()),
      });
      const merged = new Map<string, ExtractedRelation & {summary:string}>();
      const checkpoint = input.graph
        ? createAnalysisCheckpointStore(input.graph, input.graphId ?? slug, input.sourceRevision, "relations") : undefined;
      const ask = async (batch: typeof entities, chapterBatch: typeof chapters): Promise<void> => {
        if (batch.length < 2 || chapterBatch.length === 0) return;
        const key = createHash("sha256").update(JSON.stringify([source, batch, chapterBatch])).digest("hex");
        let raw = await checkpoint?.read(key);
        let error: unknown;
        if (raw === undefined) {
          try {
            const generation = await analyzerAgent.entityRelations({
              source, chapters: chapterBatch, entities: batch,
              allEntityNames: batch.map(e => e.name),
            } as never);
            raw = generation.value;
            // Retain the entire received response before parsing; successful batches survive retries.
            await checkpoint?.write(key, raw, {chapterStart:Math.min(...chapterBatch.map(c=>c.number)),chapterEnd:Math.max(...chapterBatch.map(c=>c.number))});
          } catch (caught) { error = caught; }
        }
        const parsed = raw === undefined ? null : RelationsSchema.safeParse(raw);
        if (!parsed?.success) {
          const why = error instanceof Error ? error.message : error ? String(error) : parsed?.error.message ?? "模型没有返回内容";
          const sizeOrFormatFailure = !error || /token|length|context|truncat|JSON|Unterminated|output.*limit|输入.*过长|超出.*限制/i.test(why);
          if (!sizeOrFormatFailure) throw new Error(`关系分析待续跑：${why}`);
          if (chapterBatch.length > 1) {
            const mid = Math.ceil(chapterBatch.length / 2);
            await ask(batch, chapterBatch.slice(0, mid)); await ask(batch, chapterBatch.slice(mid)); return;
          }
          /*
           * 实体对半 —— 现在是**失败兜底**，不再是主路的分批方式。
           *
           * 主路按叙事窗口切，窗口的出场名单通常十几到几十个人，一次就够。
           * 但名单没有硬上界（群像戏的一卷能挤进上百人），输出仍可能顶穿
           * max_tokens——红楼 178 个实体就是这么挂的，JSON 停在第 9401 个字符，
           * 解析失败后被当成「没有关系」，门禁报 0 条边。
           * 所以保留这一跳：撞上了就减半收敛，而不是丢掉这一窗。
           */
          if (batch.length > 1) {
            const mid = Math.ceil(batch.length / 2);
            await ask(batch.slice(0, mid), chapterBatch); await ask(batch.slice(mid), chapterBatch); return;
          }
          const chapter = chapterBatch[0];
          if (chapter && chapter.summary.length > 1000) {
            const mid = Math.ceil(chapter.summary.length / 2);
            await ask(batch, [{ ...chapter, summary: chapter.summary.slice(0, mid) }]);
            await ask(batch, [{ ...chapter, summary: chapter.summary.slice(mid) }]); return;
          }
          throw new Error(`第 ${chapterBatch[0]?.number ?? "?"} 章附近的关系分析待续跑：${why}`);
        }
        /*
         * 端点解析不到的关系**照收**，不在这里过滤。
         *
         * 一度想过「只收两端都在本窗口名单里的」，那是错的：跨窗口的关系是
         * 真实存在的（第 12 章提到的师父可能第 300 章才正式出场），当场丢掉
         * 就再也补不回来。设定师入图时会统一核实端点、丢不掉的逐条上报计数——
         * 该在那里做判断，这里只负责如实带回观察。
         */
        for (const relation of parsed.data.relations) {
          // Exact duplicate observations coalesce; different evidence and unresolved endpoints remain.
          const key=JSON.stringify([relation.source, relation.target, relation.kind, relation.label, relation.nature, relation.summary, relation.sense, relation.assertion, relation.eventId, relation.validFromChapter, relation.validToChapter]);
          const previous=merged.get(key);
          merged.set(key,{...relation,evidenceRanges:[...(previous?.evidenceRanges ?? []),
            {start:Math.min(...chapterBatch.map(c=>c.number)),end:Math.max(...chapterBatch.map(c=>c.number))}]});
        }
      };
      await ask(entities, chapters);
      return [...merged.values()];
    },

    /**
     * 别名判定。安全闸在 `planAliasMerges`（core），这里只负责把模型接上。
     * 模型返回不合规就当没有可合并的——归并宁可不做，不可做错。
     */
    async aliasGroups({ entities, evidence }) {
      if (entities.length < 2) return [];
      // 证据一并传下去——没有原文依据时模型只能按字形猜，而字形在别名判定上
      // 恰恰是误导最多的一条线索（见 deconstruction-masters 的 mergeAliases 注释）。
      const generation = await analyzerAgent.aliasGroups({ source, entities, evidence } as never);
      // 与 agent 侧同样容错：模型可能把数组裹进对象，裹了就拆开。
      const raw = generation.value;
      const unwrapped = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object"
          ? Object.values(raw as Record<string, unknown>).find(Array.isArray) ?? raw
          : raw;
      const parsed = z.array(z.object({
        names: z.array(z.string().min(1)).min(2),
        preferred: z.string().min(1).optional(),
        reason: z.string().default(""),
      })).safeParse(unwrapped);
      if (!parsed.success) {
        console.warn(`[拆书·别名] ${slug}：模型返回不合规，跳过归并——${parsed.error.message}`);
        return [];
      }
      return parsed.data.map((group) => ({
        names: group.names,
        ...(group.preferred ? { preferred: group.preferred } : {}),
        reason: group.reason,
      }));
    },

    /**
     * 档案并发生成 + usage 入账。
     *
     * 一本 1440 章的书能抽出几百个实体，串行逐个生成是几小时的空等；
     * 并发但限流（5 个）：既不被网关限流打爆，也不让一个慢调用拖住全部。
     * 每次调用（含失败）的 usage 都累计进来——烧了钱必须入账。
     */
    async vocabularyCleanup(request) {
      if (!analyzerAgent.vocabularyCleanup) throw new Error("设定清洗能力未接通");
      const checkpoint=input.graph ? createAnalysisCheckpointStore(input.graph,input.graphId ?? slug,input.sourceRevision,"relation-governance") : undefined;
      const key=createHash("sha256").update(JSON.stringify([RELATION_GOVERNANCE_VERSION,request])).digest("hex");
      const cached=await checkpoint?.read(key);
      if(cached!==undefined) return {output:cached,usage:{tokens:0,costUsd:0}};
      const generation = await analyzerAgent.vocabularyCleanup(request);
      await checkpoint?.write(key,generation.value);
      return {output:generation.value,usage:generation.usage};
    },

    async agentProfiles({ entities, onResult, shouldStop }) {
      const ineligible = entities.find(entity => !canAnalyzeEntityProfile(entity.plotWeight));
      if (ineligible) throw new Error(`「${ineligible.name}」权重未达到 80，必须使用本地检索档案`);
      let usage: WorkflowUsage = { tokens: 0, costUsd: 0 };
      const profiles: AgentProfile[] = [];
      await mapWithConcurrency(entities, 5, async (entity) => {
        if (await shouldStop?.()) return;
        // 节点标签：调用日志归因，并允许只给人物档案单独开思考（见 thinking-policy 节点覆盖）。
        const result = await withLlmCallScope({ node: "deconstruct.profiling" }, () => input.agentCardFactory(slug, {
          name: entity.name,
          entityType: entity.type,
          includeDisplayLabels: true,
          ...(entity.plotWeight !== undefined ? { plot_weight: entity.plotWeight } : {}),
          ...(entity.summary ? { context: entity.summary } : {}),
        }));
        usage = mergeWorkflowUsage(usage, result.usage);

        if (!result.ok) {
          // 区分「模型调用失败」与「质量不达标」是 agentCardFactory 的事；
          // 这里只负责不把半成品当成功。设定师会把缺字段的挡在入库之前。
          await onResult?.(null, result.usage);
          throw new Error(`「${entity.name}」专家档案待生成：${result.reason}`);
        }
        const card = result.card as Record<string, unknown>;
        const str = (k: string): string => typeof card[k] === "string" ? card[k] as string : "";
        const profile: AgentProfile = {
          ...card,
          entityId: entity.id,
          name: entity.name,
          tier: str("tier") || "minor",
          type: str("type"),
          persona: str("persona"),
          appearance: str("appearance"),
          bio: str("bio"),
          goal: str("goal"),
          conflict: str("conflict"),
          abilities: str("abilities"),
          relationships: str("relationships"),
          growth: str("growth"),
          plotWeight: entity.plotWeight!,
          flowTags: Array.isArray(card.flow_tags) ? card.flow_tags as string[] : [],
        };
        await onResult?.(profile,result.usage);
        profiles.push(profile);
      });
      return { profiles, usage };
    },
  };
}

/**
 * 从图谱装配设定师要的实体与关系。
 *
 * 实体：纪事师逐章 MERGE 攒下来的，出场次数即权重依据——出场多的排前面，
 * 档案预算优先给主要角色。
 * 关系：图谱里此刻还没有（纪事师只连 FEATURES 出场边），当场抽一遍。
 */
async function loadAssetsFromGraph(input: {
  readonly graph: GraphWritePort;
  readonly graphId: string;
  readonly slug: string;
  readonly analyzer: AnalyzerPort;
}): Promise<ExtractedAssets> {
  const { graph, graphId } = input;
  await readEntityIdentities(graph, graphId);
  const asNumber = (value: unknown): number => {
    if (typeof value === "number") return value;
    const maybe = value as { toNumber?: () => number } | null;
    return typeof maybe?.toNumber === "function" ? maybe.toNumber() : Number(value ?? 0);
  };

  const rows = await graph.executeRead<Record<string, unknown>>(
    `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
     RETURN e.entity_uid AS entityUid, e.name AS name, coalesce(e.type,'Character') AS type,
            coalesce(e.summary,'') AS summary,
            coalesce(e.appearance_count,0) AS appearanceCount
     ORDER BY coalesce(e.appearance_count,0) DESC`,
    { graphId },
  );
  // Loading assets preserves the authoritative weight; only the shared scorer recomputes it.

  const entities = rows
    .map((row) => ({
      id: String(row.entityUid ?? ""),
      name: String(row.name ?? ""),
      type: String(row.type ?? "Character"),
      summary: String(row.summary ?? ""),
      plotWeight: clampPlotWeight(asNumber(row.plotWeight)) ?? 0,
    }))
    .filter((entity) => entity.name);

  if (entities.length === 0) return { entities: [], relations: [] };

  /*
   * 关系**不在这里抽**了。
   *
   * 这里原来顺手把关系也抽完，而这一步跑在别名归并之前——「朱慈烺 / 太子 /
   * 殿下」三份碎片各自被问一遍，抽完再把端点重写回代表名。现在关系抽取
   * 交给 `extractRelationsByWindow`，由设定师在归并之后调用。
   */
  return { entities, relations: [] };
}

/**
 * 按叙事窗口抽关系 —— 关系是**局部**事实，就该拿局部剧情去问。
 *
 * 窗口取「循环」：脉络师已经按确定性信号把全书切成了若干段完整故事，
 * 每一段就是一个自洽的关系发生场。没有循环（续跑顺序异常）时退回固定章窗。
 *
 * 每个窗口只问两件事的交集：**这一段的章纲** × **这一段真正出过场的人**。
 * 出场名单来自纪事师逐章连的 FEATURES 边，不需要再猜。跨窗口的同一对端点
 * 会在合并时汇成一条边的多份证据，所以窗口化不会丢关系。
 *
 * 复杂度从 O(实体数 × 章数) 降到 O(章数)：全书章纲只过一遍，
 * 而不是每 24 个实体重过一遍。
 */
export async function extractRelationsByWindow(input: {
  readonly graph: GraphWritePort;
  readonly graphId: string;
  readonly slug: string;
  readonly analyzer: AnalyzerPort;
  readonly entities: ReadonlyArray<ExtractedEntity>;
  readonly concurrency: number;
  readonly report?: (done: number, total: number) => Promise<void>;
  readonly shouldStop?: () => Promise<boolean>;
  readonly onProgress?: (message: string) => Promise<void>;
}): Promise<ReadonlyArray<ExtractedRelation>> {
  const { graph, graphId, slug } = input;
  if (!input.analyzer.entityRelations || input.entities.length < 2) return [];
  const asNumber = (value: unknown): number => {
    if (typeof value === "number") return value;
    const maybe = value as { toNumber?: () => number } | null;
    return typeof maybe?.toNumber === "function" ? maybe.toNumber() : Number(value ?? 0);
  };

  const chapterRows = await graph.executeRead<Record<string, unknown>>(
    `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
     WHERE c.summary IS NOT NULL AND c.summary <> ''
     OPTIONAL MATCH (c)-[:FEATURES]->(e:Entity)
     RETURN c.number AS number, coalesce(c.summary,'') AS summary,
            collect(DISTINCT e.name) AS cast
     ORDER BY c.number ASC`,
    { graphId },
  );
  if (chapterRows.length === 0) return [];
  const chapters = chapterRows.map((row) => ({
    number: asNumber(row.number),
    summary: String(row.summary ?? ""),
    cast: (Array.isArray(row.cast) ? row.cast : []).filter((n): n is string => typeof n === "string" && Boolean(n)),
  }));

  const cycleRows = await graph.executeRead<Record<string, unknown>>(
    `MATCH (:Graph {graph_id: $graphId})-[:HAS_CYCLE]->(c:Cycle)
     WHERE coalesce(c.current, true) RETURN c.chapter_start AS start, c.chapter_end AS end
     ORDER BY c.chapter_start ASC`,
    { graphId },
  );
  let windows = cycleRows
    .map((row) => ({ start: asNumber(row.start), end: asNumber(row.end) }))
    .filter((w) => w.end >= w.start && w.start > 0);
  if (windows.length === 0) {
    // 没有循环就按固定章窗兜底——窗口大小仍随书长走，不写死。
    const span = Math.max(10, Math.min(40, Math.ceil(chapters.length / 40)));
    windows = [];
    for (let i = 0; i < chapters.length; i += span) {
      const slice = chapters.slice(i, i + span);
      windows.push({ start: slice[0]!.number, end: slice.at(-1)!.number });
    }
  }

  const byName = new Map(input.entities.map((e) => [e.name, e]));
  const merged = new Map<string, ExtractedRelation>();
  let done = 0;
  const results = await mapWithConcurrency(windows, input.concurrency, async (window) => {
    if (await input.shouldStop?.()) return [] as ReadonlyArray<ExtractedRelation>;
    const inWindow = chapters.filter((c) => c.number >= window.start && c.number <= window.end);
    const cast = [...new Set(inWindow.flatMap((c) => c.cast))]
      .map((name) => byName.get(name))
      .filter((e): e is ExtractedEntity => Boolean(e));
    if (cast.length < 2) return [] as ReadonlyArray<ExtractedRelation>;
    const relations = await input.analyzer.entityRelations!({
      entities: cast.map((e) => ({ name: e.name, type: e.type, summary: e.summary ?? "" })),
      chapters: inWindow.map((c) => ({ number: c.number, summary: c.summary })),
    });
    return relations.map(relation=>({...relation,evidenceRanges:relation.evidenceRanges ?? [{start:window.start,end:window.end}]}));
  });
  for (const [i, relations] of results.entries()) {
    for (const relation of relations) {
      const key=JSON.stringify([relation.source, relation.target, relation.kind, relation.summary, relation.sense, relation.assertion, relation.eventId, relation.validFromChapter, relation.validToChapter]);
      const previous=merged.get(key);
      merged.set(key,{...relation,evidenceRanges:[...(previous?.evidenceRanges ?? []),...(relation.evidenceRanges ?? [])]});
    }
    done = i + 1;
    await input.report?.(done, windows.length);
  }
  await input.onProgress?.(`关系分析完成：${windows.length} 个叙事窗口，合并出 ${merged.size} 条关系`);
  console.log(
    `[拆书·设定师] ${slug}：关系按 ${windows.length} 个叙事窗口抽取完成，`
    + `合并 ${merged.size} 条（全书章纲只过一遍）`,
  );
  return [...merged.values()];
}

/**
 * 起一次拆书 —— 新流程的唯一入口。
 *
 * 与老流程的区别不只是编排：这里**没有 workflow_events**。进度的事实源是
 * `book_catalog`（stage / stage_done / failed_stage）与图谱本身，前端按
 * 「七位师傅 + 18 道门禁」读，而不是按 49 个步骤读。
 */
export async function startDeconstructionRun(
  input: StartDeconstructionRunInput,
): Promise<DeconstructionRunResult> {
  // 调用账本按书归集：拆书的对象是母本，加 source: 前缀与创作书区分。
  return withLlmCallScope({ bookId: `source:${input.slug}` }, () => startDeconstructionRunScoped(input));
}

export type RepairDeconstructionChaptersInput =
  Omit<StartDeconstructionRunInput, "resumeStage" | "chapterBatches" | "chapterBatchSize" | "onEvent" | "chapterLimit" | "chapterNumbers">;

export interface DeconstructionChapterRepairPlan {
  readonly plan: ChapterRepairPlan;
  /** 逐章补拆可补偿的章；没有可补的章时直接返回空结果。 */
  execute(): Promise<ChapterRepairOutcome>;
}

/**
 * 页面「补拆」：先对账出计划（同步、便宜——一次图谱回读加几章正文），再由调用方
 * 决定要不要在后台执行逐章补拆。**不进七师流水线**。
 *
 * 老板裁决（2026-10-20）：只补章纲和出场实体，脉络师/设定师不重跑、不全量复核。
 * 书的 stage 原地不动——补章只会让「有摘要章数」上升、「登记拆不出」下降，
 * 对 ready 书的完成回执没有破坏性。执行锁由 runtime 持有，与正常拆书互斥。
 */
export async function planDeconstructionChapterRepair(
  input: RepairDeconstructionChaptersInput,
): Promise<DeconstructionChapterRepairPlan> {
  const scoped = <T>(work: () => Promise<T>) => withLlmCallScope({ bookId: `source:${input.slug}` }, work);
  const graphId = input.graphId ?? input.slug;
  const fullIndex = await loadNovelIndex(input.bookDir, input.indexIO);
  /*
   * 补拆的范围只认图谱里**实际处理过**的章：有摘要的 ∪ 带标记的。
   *
   * 不能信 deconstruction-scope.json——它记的是最后一次下发的意图，可能是「续跑全书」
   * 写进去的 1228 章，而这本书实际只拆到 40 章（2026-10-20 实测：信了它就把范围外
   * 1178 章全当悬空章去补，误标 1113 章、多发 85 次模型，靴子落地只能重启进程）。
   * 范围外的章没章纲是部分拆解的常态，不是漏章；它们归「续跑」管，不归补拆。
   * 在这个范围里对账，悬空章必然为空——补拆只会碰已登记为拆不出的章。
   */
  const processedRows = await input.graph.executeRead<{ number: unknown }>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter)
     WHERE (c.summary IS NOT NULL AND c.summary <> '') OR c.card_unavailable = true
     RETURN c.number AS number`, { graphId });
  const processed = new Set(processedRows.map((row) =>
    typeof row.number === "object" && row.number ? (row.number as { toNumber(): number }).toNumber() : Number(row.number)));
  const index = { ...fullIndex, chapters: fullIndex.chapters.filter((chapter) => processed.has(chapter.chapterNumber)) };
  const deps: ChapterRepairDeps = {
    graph: input.graph, graphId,
    onActivity: (message, force, metadata) => emitDeconstructionActivity(input.slug, message, undefined, force,
      { stage: "chaptering", kind: "activity", ...metadata }),
    analyzer: buildAnalyzer(input, index),
    ...(input.index ? { index: input.index } : {}),
    readChapterTexts: chapterTextReader(input, fullIndex),
    sourceRevision: input.sourceRevision,
    llmConcurrency: input.llmConcurrency ?? DEFAULT_LLM_CONCURRENCY,
  };
  const plan = await reconcileUnavailableChapters({ deps, slug: input.slug, index: toDeconstructionIndex(index) });
  /*
   * 补拆不走状态机，页面的活动流不会自动来——所以每条进度既写图谱 activity_message，
   * 也往 workbench_events 广播一条，详情页收到就重拉视图，漏章清单跟着缩。
   */
  const announce = async (message: string, force = false) => {
    await reportActivity(deps, message, force);
  };
  if (!plan.retryable.length) {
    await announce(plan.permanent.length
      ? `补拆对账：没有可补拆的章；${plan.permanent.length} 章原文无实质内容已登记`
      : "补拆对账：每一章都有章纲，无需补拆", true);
  }
  return {
    plan,
    execute: () => scoped(async () => {
      if (!plan.retryable.length) return { repaired: [], failed: [] };
      await announce(`开始补拆 ${plan.retryable.length} 章（逐章单发）`, true);
      const outcome = await repairUnavailableChapters({
        deps, slug: input.slug, chapters: plan.retryable,
        // 与主循环同一口径：暂停标记（pause 端点写的 paused_at）对补拆同样生效。
        shouldStop: async () => input.signal?.aborted === true || isDeconstructionPaused(input.slug),
        onProgress: async (done, total) => { await announce(`补拆进行中 ${done}/${total}`); },
      });
      const remaining = plan.retryable.length - outcome.repaired.length - outcome.failed.length;
      const parts = [remaining > 0 ? `补拆已暂停：回收 ${outcome.repaired.length} 章，${remaining} 章保留待补`
        : `本轮补拆结束：回收 ${outcome.repaired.length} 章`];
      if (outcome.failed.length) parts.push(`${outcome.failed.length} 章仍失败（${outcome.failed.map((f) => `第${f.chapter}章`).join("、")}）`);
      if (plan.permanent.length) parts.push(`${plan.permanent.length} 章原文无实质内容不补`);
      await announce(parts.join("；"), true);
      return outcome;
    }),
  };
}

async function startDeconstructionRunScoped(
  input: StartDeconstructionRunInput,
): Promise<DeconstructionRunResult> {
  const graphId = input.graphId ?? input.slug;
  // 顶掉这本书上一次的令牌：旧循环若还活着，会在下一个检查点自行退出。
  const runToken = Symbol(input.slug);
  ACTIVE_RUNS.set(input.slug, runToken);

  const fullIndex = await loadNovelIndex(input.bookDir, input.indexIO);
  // 完整目录与本轮分析范围分开，章节编号始终取完整母本。
  const index = input.chapterNumbers
    ? { ...fullIndex, chapters: fullIndex.chapters.filter(chapter => input.chapterNumbers!.includes(chapter.chapterNumber)) }
    : input.chapterLimit && input.chapterLimit < fullIndex.chapters.length
    ? { ...fullIndex, chapters: fullIndex.chapters.slice(0, input.chapterLimit) }
    : fullIndex;
  if (index.chapters.length !== fullIndex.chapters.length) {
    console.log(
      `[拆书] ${input.slug}：本轮覆盖 ${index.chapters.length} 章`
      + `（全书 ${fullIndex.chapters.length} 章）——验证模式`,
    );
  }
  const projected = toDeconstructionIndex(index);
  const resumeKey = createHash("sha256").update(JSON.stringify([input.sourceRevision, projected.chapters.map(c=>c.number)])).digest("hex");
  const [checkpoint] = await input.graph.executeRead<{key?:string; revision?:string; savedChapters?:unknown[]}>(
    `MATCH (g:Graph {graph_id:$graphId})
     OPTIONAL MATCH (g)-[:HAS_CHAPTER]->(c:Chapter)
     WHERE c.summary IS NOT NULL AND c.summary<>''
     RETURN g.deconstruction_resume_key AS key,
       coalesce(g.writing_source_revision,g.structure_source_revision) AS revision,
       collect(c.number) AS savedChapters`, {graphId});
  const requestedChapters = new Set(projected.chapters.map(chapter => chapter.number));
  const coversSavedChapters = (checkpoint?.savedChapters ?? []).every(number => requestedChapters.has(Number(number)));
  const compatible = checkpoint?.key === resumeKey
    || (checkpoint?.revision === input.sourceRevision && coversSavedChapters);
  /*
   * 续跑保护的是**已有产物**：原文版本必须一致，本轮范围必须继续覆盖已保存的章节。
   * 旧范围还未拆出的章节不属于产物；用户可以显式只追加后续若干章，无需沿用旧的全书范围。
   * 图谱还不存在（上次在建图之前就失败了）时没有任何产物可保护——这时拒绝续跑只会让书
   * 永远启动不了（2026-09-25《大奉打更人》：首次启动撞上路径检查，之后每次「重试」都报范围不匹配）。
   * 没有图谱就按全新开始。
   *
   * 指纹不符时**只拒绝、不清理**（2026-10-18 用户裁决：拆完的数据就让它存在，
   * 程序内部不得自行重置）。旧产物原样保留，用户想换版本重拆就自己点「从头重拆」。
   */
  const hasProducts = Boolean(checkpoint);
  if (input.resumeStage && hasProducts && !compatible)
    throw new Error(`续跑的原文版本或章节范围与已有产物不一致：${input.slug}。已有产物全部保留；确认要换版本重拆，请使用「从头重拆」，本程序不会自行清理`);
  if (input.resumeStage && !hasProducts) console.log(`[拆书] ${input.slug}：还没有图谱产物，续跑按全新开始`);
  const resumeStage = hasProducts ? input.resumeStage : undefined;
  if (resumeStage) await syncBookVocabulary(input.graph,graphId);
  // 新任务 Graph 由本体师建立；已有图谱的运行输入在开工前固定。
  await input.graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) SET g.deconstruction_resume_key=$key`, {graphId,key:resumeKey});


  /**
   * 发布：从图谱装配 → 统一 skill 落盘 → 库内登记。
   *
   * 老流程的发布链读 novel-skill.json（老流程写的），新流程不写它，于是
   * 验收师永远看到「专家团 0 位、blob_key 空」。现在 novel-skill.json 由
   * **这里**发布产生（publishUnifiedBookSkill，写书/拆书同一个函数），
   * 下游读取点（验收计数、资产登记）读到的就是新流程的真实产物。
   */
  let publishedSkillId: string | null = null;
  const skillPublisher = new TianwangSkillPublisher({ projectRoot: input.projectRoot });
  const publish: PublishPort = {
    publishSkill: async ({ slug, graphId: gid }) => {
      const data = await buildBookDataFromGraph({
        graph: input.graph, graphId: gid, index,
        title: input.title, author: input.author, license: input.license,
      });
      /*
       * 先撤掉这本书上一轮留下的 skill。
       *
       * skill id 是 `novel-source-<slug>-<母本修订号前12位>`——同一本母本重拆，
       * id 不变，而内容会变（这一轮多抽了关系、多生成了档案）。发布器是不可变
       * 语义（同 id 必须逐字节同内容），于是重拆必然抛 immutable Skill conflict。
       *
       * 冲突抛在 publishUnifiedBookSkill **内部**，publishedSkillId 还没赋值，
       * 下面那个回滚补偿也就永远不触发——结果是：任何在验收关失败过的书，
       * 之后每一次续跑都撞同一堵墙，除非整本 reset 重拆。红楼就卡在这里。
       *
       * 撤掉是安全的：不可变语义保护的是**已验收通过**的 skill 的消费者，
       * 而能走到这里说明这本书还没 ready，上一轮那份是失败留下的半成品。
       */
      const staleSkillId = await findPublishedSkillId(input.projectRoot, slug).catch(() => null);
      if (staleSkillId) {
        console.log(`[拆书·发布] ${slug}：撤回上一轮遗留的 skill ${staleSkillId}，本轮产物取而代之`);
        await skillPublisher.unpublish(staleSkillId).catch(() => undefined);
      }
      const { skill } = await publishUnifiedBookSkill(skillPublisher, data, { kind: "source", id: slug });
      publishedSkillId = skill.id;
      /*
       * 索引目录登记到母本记录上：skill 只指向这条记录，原文、章节索引、
       * 图谱、检索块的链接都在这里。登记不上就等于 skill 找不到书，发布算失败。
       */
      const sourceRow = await readSourceRow(slug);
      await saveNovelLocator(buildSourceLocator({
        sourceId: slug,
        indexRevision: skill.indexRevision,
        graphId: gid,
        ...(sourceRow?.originalFileName ? { originalFileName: sourceRow.originalFileName } : {}),
        skill: skill.id,
      }));
      void import("./novel-source-service.js").then((m) => m.invalidateNovelSourceCache(gid)).catch(() => undefined);
      /*
       * 模板落对象存储。拆一本书是几小时的活儿，产出的 novel-skill.json
       * 有 300KB —— 此前它只在本地磁盘：图谱里那个 Skill 节点只有几百字节的
       * 描述，asset 行里的 blob_key 指的是母本原文，都不是模板本体。
       * 换台机器或误删 .skoob/ 就全没了，而且没有任何提示。
       * 归档失败不能影响发布，所以吞掉。
       */
      void backupSkill(input.projectRoot, skill.id).catch(() => undefined);
      // 库内登记（Skill 镜像入图谱资产库等）。失败只告警：镜像可以重启后补，
      // 但发布本身已成功，不能反过来判拆书失败。
      await input.publishSkill({ slug, graphId: gid, skillId: skill.id }).catch((error: unknown) => {
        console.warn(`[拆书·发布] ${slug}：库内登记失败（skill 已落盘）——${error instanceof Error ? error.message : String(error)}`);
      });
      return data.agents.length;
    },
    registerAsset: ({ slug, graphId: gid }) =>
      input.registerAsset({ slug, graphId: gid, ...(publishedSkillId ? { skillId: publishedSkillId } : {}) }),
    /**
     * 回滚补偿：总验收没过，已发布的 skill 必须撤下来。
     * 没发布过（null）就是无操作。
     */
    unpublishSkill: async ({ slug }) => {
      if (!publishedSkillId) return;
      console.warn(`[拆书·发布] ${slug}：验收未通过，撤回已发布的 skill ${publishedSkillId}`);
      await skillPublisher.unpublish(publishedSkillId);
      publishedSkillId = null;
    },
    /** 回滚补偿：模板资产从可用态撤下（标 failed，不删行——留痕）。 */
    unregisterAsset: async ({ slug }) => {
      await queryStrict(
        `UPDATE asset SET lifecycle = 'failed' WHERE type = 'book' AND slug = $1`,
        [slug],
      );
    },
  };

  const analyzerPort = buildAnalyzer(input, index);
  /**
   * 设定师这一关抽出了多少实体——门禁对账用。
   *
   * 原来这两个数在 collectFacts 里**硬编码成 0**，于是
   * `extractedEntities > 0 && entityNodes === extractedEntities` 这条门禁
   * 永远为假：48 个实体、48 份档案全都落库了，它照样报未过。
   * 占位值从来没被填上，而且因为拆书跑不到这一关，一直没人发现。
   */
  const lastAssetCounts = { entities: 0, profiles: 0 };
  if (resumeStage) {
    const rows = await input.graph.executeRead<{n:unknown}>(`MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity) RETURN count(e) AS n`, {graphId});
    lastAssetCounts.entities = Number(rows[0]?.n ?? 0);
    lastAssetCounts.profiles = lastAssetCounts.entities;
  }
  let expertTeamSynced = false;
  let activityStage: DeconstructionEvent["stage"];

  const handlers = buildMasterHandlers({
    onActivity: (message, force, metadata) => emitDeconstructionActivity(input.slug, message, undefined, force,
      { stage: activityStage, kind: "activity", ...metadata }),
    onAliasMerged: () => {
      // Resume skips loadRelations, whose normal path updates these totals after merging.
      // Account for each committed merge so completed assets are not retried as missing.
      lastAssetCounts.entities -= 1;
      lastAssetCounts.profiles -= 1;
    },
    resumeProfiling: resumeStage === "profiling" || resumeStage === "auditing",
    graph: input.graph,
    graphId,
    projectRoot: input.projectRoot,
    loadIndex: async (): Promise<DeconstructionIndex> => toDeconstructionIndex(fullIndex),
    loadAnalysisIndex: async (): Promise<DeconstructionIndex> => projected,
    /**
     * 实体与关系的来源 —— **从图谱读，不再读老流程的产物文件**。
     *
     * 老流程是读完全书一次性抽实体+关系，落到
     * `workflow-artifacts/…/tianwang-complete-assets.json`。新流程里实体由
     * 纪事师逐章累积进图谱，那个文件根本不会被写出来——设定师却还在读它，
     * 于是必然 ENOENT。实测就是这样：图谱里已经 47 个实体，设定师却报
     * 「期望 0 个 Entity，实际 47 个」然后失败。
     *
     * 现在：实体回读图谱（谁出场多谁权重高），关系当场抽一遍。
     */
    loadAssets: async (): Promise<ExtractedAssets> => {
      const assets = await loadAssetsFromGraph({
        graph: input.graph,
        graphId,
        slug: input.slug,
        analyzer: analyzerPort,
      });
      // 门禁要拿真实的「抽出了多少」去和「落库了多少」对账。
      // 这里记下来——collectFacts 是另一个回调，拿不到这一步的返回值。
      lastAssetCounts.entities = assets.entities.length;
      lastAssetCounts.profiles = assets.entities.length;
      return assets;
    },
    /** 关系在别名归并之后才抽——按叙事窗口，不再交叉扫描全书。 */
    loadRelations: async ({ entities, report, shouldStop, onProgress }) => {
      // 归并把碎片并掉了，对账基数要跟着走，否则「抽出多少 vs 落库多少」
      // 会因为少了别名节点而永远对不上。
      lastAssetCounts.entities = entities.length;
      lastAssetCounts.profiles = entities.length;
      return extractRelationsByWindow({
        graph: input.graph, graphId, slug: input.slug,
        analyzer: analyzerPort, entities,
        concurrency: input.llmConcurrency ?? DEFAULT_LLM_CONCURRENCY,
        ...(report ? { report } : {}),
        ...(shouldStop ? { shouldStop } : {}),
        ...(onProgress ? { onProgress } : {}),
      });
    },
    analyzer: analyzerPort,
    publish,
    syncExpertTeam: async () => {
      expertTeamSynced = false;
      await syncDeconstructionExpertTeam(input.graph, input.slug, graphId);
      expertTeamSynced = true;
    },
    ...(input.index ? { index: input.index } : {}),
    sourceRevision: input.sourceRevision,
    /**
     * 读每章正文供入库师上传。
     *
     * 路径用索引里的 sourcePath——它带着偏移与 sha256，是溯源链的锚点；
     * 自己按章号拼文件名会在有前言/番外的书上错位。
     */
    // 长篇母本按有界并发读取，避免上千个对象请求同时排队。
    readChapters: async () => mapWithConcurrency(
      fullIndex.chapters, 5, async (chapter) => ({
        path: chapter.sourcePath,
        content: input.indexIO
          ? await input.indexIO.readSource(chapter.sourcePath)
          : await readFile(join(input.bookDir, chapter.sourcePath), "utf-8"),
      }),
    ),
    /**
     * 按章号取正文切片 —— 给检索索引用。
     *
     * 与上面的 `readChapters` 不同：那个返回整份源文件（母本常常只有一两个文件，
     * 几百章共用同一份），逐章去用会把同一份内容重复几百遍。这里按索引里的
     * startOffset/endOffset 切，并用 Map 缓存源文件，一份只读一次。
     *
     * 不校验 sha256：这里是**索引**用途，取到什么索引什么；真正要求
     * 溯源可验的是证据链那条路（`loadVerifiedEvidence` 会校验）。
     * 在这里抛错只会让拆书为了"索引不完整"而失败，不划算。
     */
    readChapterTexts: chapterTextReader(input, fullIndex),
    uploadSource,
    ...(input.chapterBatchSize !== undefined ? { chapterBatchSize: input.chapterBatchSize } : {}),
    ...(input.chapterBatches ? { chapterBatches: input.chapterBatches } : {}),
    llmConcurrency: input.llmConcurrency ?? DEFAULT_LLM_CONCURRENCY,
  });

  let lastStreamWrite = 0;
  const stopObserving = input.analyzerAgent.observeProgress?.((progress) => {
    if (ACTIVE_RUNS.get(input.slug) !== runToken || input.signal?.aborted) return;
    const now = Date.now();
    if (progress.totalChars > 0 && progress.status !== "done" && now - lastStreamWrite < 2000) return;
    lastStreamWrite = now;
    // 同一份字数进度喂两处：图库计数（详情页顶栏）+ workbench 总线（执行日志流）。
    emitDeconstructionLlmProgress(input.slug, { status: progress.status, totalChars: progress.totalChars, elapsedMs: progress.elapsedMs });
    void input.graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) WHERE coalesce(g.stream_at,0) <= $at
      SET g.stream_chars=$chars, g.stream_at=$at`, { graphId, chars: progress.totalChars, at: now })
      .catch((error: unknown) => console.warn(`[拆书] 进度计数更新失败：${String(error)}`));
  });
  const result = await runDeconstruction({
    slug: input.slug,
    title: input.title,
    ...(resumeStage ? { resumeFromStage: resumeStage === "auditing" ? "profiling" : resumeStage } : {}),
    graphId,
    sourceBlobKey: input.sourceBlobKey,
    handlers,
    state: {
      ...STATE_PORT,
      advanceStage: async stateInput => {
        await STATE_PORT.advanceStage(stateInput);
        activityStage = stateInput.stage;
      },
    },
    /*
     * 范围交给编排器判断：scope < book = 部分拆解，六位师傅跑完停成
     * 「已暂停」，验收/发布/ready 留到全本。全本时两数相等，不受影响。
     */
    scope: {
      scopeChapters: index.chapters.length,
      bookChapters: fullIndex.chapters.length,
    },
    // 总验收失败时由编排器回调——撤回已发布的 skill 并把模板标 failed。
    rollback: {
      unpublishSkill: (input_) => publish.unpublishSkill(input_),
      unregisterAsset: (input_) => publish.unregisterAsset(input_),
    },
    collectFacts: async (slug) => {
      await input.graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) SET g.deconstruction_resume_key=$key`, {graphId,key:resumeKey});
      return { ...await collectDeconstructionFacts({
      graph: input.graph,
      graphId,
      slug,
      root: input.projectRoot,
      // 验收计数读的是发布产物的真实目录（novel-source-…），不是用 slug 猜。
      skillId: publishedSkillId ?? input.skillId,
      sourceRevision: input.sourceRevision,
      indexChapters: fullIndex.chapters.length,
      indexVolumes: projected.volumes.length,
      volumesDeclared: projected.volumes.length > 0,
      extractedEntities: lastAssetCounts.entities,
      expectedProfiles: lastAssetCounts.profiles,
    }), analysisChapters: projected.chapters.length, expertTeamSynced };
    },
    onEvent: event => {
      activityStage = event.stage;
      emitDeconstructionActivity(input.slug, event.message, undefined, true, { stage: event.stage, kind: event.kind });
      input.onEvent?.(event);
    },
    /*
     * 停止有两个来源：
     *   1. 暂停标记（库里）——叫停可能来自另一个请求甚至另一个进程
     *   2. 令牌被顶掉——同一本书起了更新的 run，我这个是过期循环，必须退场
     */
    shouldStop: async () => {
      if (input.signal?.aborted) return true;
      if (ACTIVE_RUNS.get(input.slug) !== runToken) {
        console.log(`[拆书] ${input.slug}：本循环的令牌已被更新的一轮顶掉，退出`);
        return true;
      }
      return isDeconstructionPaused(input.slug);
    },
  }).finally(() => stopObserving?.());

  /*
   * 拆完即挂流派：开卷师只把判定结果写成 Graph 的文本属性（g.genre / g.sub_genre），
   * 不落 genre_id、不建 HAS_GENRE 边——「流派专家团能看到这个分类下的所有书」
   * 就断在这里。转成 ready 时才补边：失败/暂停的书不该出现在流派集群里。
   * 补边失败不拖垮已完成的书，告警即可（启动期的 linkKnowledgeGraph 第 5 步会补漏）。
   */
  if (result.ok) {
    await linkDeconstructedBookGenre(input.graph, graphId).catch((error: unknown) => {
      console.warn(
        `[拆书] ${input.slug}：挂流派失败（书已 ready，启动期会补漏）——`
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    });
    await persistDeconstructionGenreTags(input.graph, input.slug).catch((error: unknown) => {
      console.warn(
        `[拆书] ${input.slug}：题材标签落库失败（启动期会回填）——`
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
  return result;
}

/**
 * 把开卷师的流派判定解析成 Genre 节点并建边。
 *
 * Genre 节点的 name 是英文 id（broken-engagement）、zh_name 是中文名；
 * 开卷师的 genre/subGenre 是模型给的自由文本（多为中文）。匹配从严到宽：
 * 精确（忽略大小写）→ 互相包含。两个字段都试，谁先中就用谁。
 *
 * 导出给单测：匹配规则是确定性逻辑，错了就是书挂错分类，必须钉住。
 */
export async function linkDeconstructedBookGenre(graph: GraphWritePort, graphId: string): Promise<void> {
  const rows = await graph.executeRead<{ genre?: unknown; subGenre?: unknown; genreLabel?: unknown }>(
    `MATCH (g:Graph {graph_id: $graphId}) RETURN g.genre AS genre, g.sub_genre AS subGenre, g.genre_label AS genreLabel`,
    { graphId },
  );
  const texts = [rows[0]?.genreLabel, rows[0]?.subGenre, rows[0]?.genre]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter((v) => v.length > 0);
  for (const text of texts) {
    const hit = await graph.executeRead<{ name?: unknown }>(
      `MATCH (ge:Genre)
       WHERE toLower(ge.name) = toLower($text) OR toLower(ge.zh_name) = toLower($text)
          OR toLower(ge.name) CONTAINS toLower($text) OR toLower(ge.zh_name) CONTAINS toLower($text)
          OR toLower($text) CONTAINS toLower(ge.zh_name)
       RETURN ge.name AS name
       LIMIT 1`,
      { text },
    );
    const name = typeof hit[0]?.name === "string" ? hit[0].name : "";
    if (!name) continue;
    await graph.executeWrite(
      `MATCH (g:Graph {graph_id: $graphId})
       MATCH (ge:Genre {name: $name})
       SET g.genre_id = $name
       MERGE (g)-[:HAS_GENRE]->(ge)`,
      { graphId, name },
    );
    console.log(`[拆书] ${graphId}：流派挂到「${name}」（判定文本「${text}」）`);
    return;
  }
}

/**
 * 拆完即把题材落进 asset.tags：/create 书目卡的标签就是 asset.tags 原样透传。
 * 版权枚举（research-only/licensed）曾因登记顺手一塞漏到卡面上——那不是分类，
 * 大类/细分才是拆书真正拆得出来的。落库后列表接口保持纯 PG 查询，不用为卡片打图谱。
 * 导出给单测：标签口径（genre_label 优先、GENRE_ZH 兜底、细分去重、洗版权枚举）写错
 * 就是卡片又露英文或挂错题材。
 */
export async function persistDeconstructionGenreTags(graph: GraphWritePort, slug: string): Promise<void> {
  const rows = await graph.executeRead<{ genre?: unknown; subGenre?: unknown; genreLabel?: unknown }>(
    `MATCH (g:Graph {graph_id: $graphId}) RETURN g.genre AS genre, g.sub_genre AS subGenre, g.genre_label AS genreLabel`,
    { graphId: slug },
  );
  const genreTags = genreDisplayTags(rows[0]?.genre, rows[0]?.genreLabel, rows[0]?.subGenre);
  if (genreTags.length === 0) return;
  const current = await queryStrict<{ tags: string[] | null }>(
    "SELECT tags FROM asset WHERE type='book' AND slug=$1", [slug]);
  const kept = [...new Set(current.flatMap(row => row.tags ?? []).filter(t => !ASSET_LICENSE_TAG_VALUES.has(t)))];
  const next = [...new Set([...kept, ...genreTags])];
  await queryStrict("UPDATE asset SET tags=$1 WHERE type='book' AND slug=$2", [next, slug]);
  console.log(`[拆书] ${slug}：题材标签落库 [${next.join("、")}]`);
}
