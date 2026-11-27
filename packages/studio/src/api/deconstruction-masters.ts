import { governBookRelations } from "./deconstruction-relation-projection.js";
import { extractAndStoreRealmLadder, type RealmLadderCycle } from "./realm-ladder-extract.js";
import type { BookRealmLadders } from "@skoob/core";
import type { RelationObservation } from "@skoob/core";
import { createHash, randomUUID } from "node:crypto";
import { computePlotWeights, canAnalyzeEntityProfile, clampPlotWeight, PLOT_WEIGHT_VERSION, RELATION_GOVERNANCE_VERSION, sourceRagCollections } from "@skoob/core";
import { withWritingKnowledge, withDisplayLabels, knowledgeRows, openingKnowledge, chapterKnowledge, outlineKnowledge, profileKnowledge, type WritingObservation } from "./deconstruction-knowledge.js";
import { CycleBriefSchema, VolumeBriefSchema } from "@skoob/core";
/**
 * 七师的具体实现 —— 编排器（`@skoob/core` 的 `runDeconstruction`）注入用。
 *
 * 编排器只管顺序、门禁、进度、失败策略；真正干活的是这里。
 *
 * 七位师傅全在这里。其中两位是这次重构的关键：
 *
 *   本体师（ontologist）  图谱前置。在任何内容工作之前建 Graph 节点、
 *                        受控词表、卷骨架、章骨架。老流程把图谱写在倒数
 *                        第二步，后面的东西无处可落——这是「全绿但空库」
 *                        的结构性根因。
 *
 *   设定师（loremaster）  把已经抽出来的实体与关系**真正写进 Neo4j**。
 *                        红楼那本书 18 个角色（朱慈、林黛玉、薛宝钗…）
 *                        早就抽出来了，躺在 tianwang-complete-assets.json
 *                        里，从没进过图谱。这一位补的就是那一跳。
 *
 * 花钱的模型调用全部走 `AnalyzerPort`，发布与登记走 `PublishPort`，
 * 图谱读写走 `GraphWritePort`——三个端口都可注入，所以整套编排与落库逻辑
 * 不起数据库、不调模型就能测。章纲有没有真写进 Chapter.summary 是个确定性
 * 问题，不该为了验证它去跑一次几小时的真实拆书。
 *
 * 所有 Cypher 的节点形状都对齐 `deconstruction-audit.ts` 里 `collectDeconstructionFacts`
 * 的计数查询——它怎么数，这里就怎么写。两边对不上的话，写进去了门禁也看不见。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  currentVocabulary,
  learnVocabularyType,
  displayLabelFor,
  getCycleStrategy, segmentCycles, groupIntoVolumes, formatChapterRange,
  type ChapterSignal, type CycleSummary,
  type MasterContext,
  type MasterHandler,
  type DeconstructionMasterId,
  planAliasMerges, recallAliasGroups,
  chapterCardPersistence, chapterCardReadColumns,
  isTianwangAnalysisAccountError,
  type WorkflowUsage,
} from "@skoob/core";

/** Preserve full structural assets and expose newly discovered fields in the shared knowledge index. */
function structureKnowledge(kind: string, id: string, payload: object, chapterStart?: number, chapterEnd?: number): WritingObservation[] {
  const fields:Record<string,unknown> = payload as Record<string,unknown>;
  const scope={stage:"outlining",assetKind:kind,assetId:id,
    evidenceRefs:chapterStart === undefined ? [] : [{chapterStart,chapterEnd}],
    evidence:String(fields.summary ?? fields.storyFrame ?? fields.goal ?? "")};
  const known=["title","summary","goal","coreConflict","startState","endState","escalations","midpointReversal",
    "climax","settlement","nextHook","stageGoal","turningPoint","remainingGoal","volume","storyFrame","bookRules",
    "worldSettings","protagonist","antagonist","goldFingerLate"];
  return withDisplayLabels(payload, [{...scope,dimension:"asset-kind",label:kind,slot:`${kind}:${id}`,payload},
    ...Object.entries(fields).filter(([key,value])=>key!=="displayLabels" && !known.includes(key) && value!==undefined && value!==null && value!=="")
      .map(([key,value])=>({...scope,dimension:"asset-field",label:key,slot:`${kind}:${id}:field:${key}`,payload:value}))]);
}

/**
 * 有界并发：最多 `limit` 个同时在跑，结果按输入顺序返回。
 *
 * 拆书里每一处模型调用的并发都走它。**只并发模型调用，不并发写库**——
 * 调用方拿到有序结果后再串行落库，这样实体身份分配、进度计数、
 * 回读断言都不必考虑竞态。
 */
export async function mapWithConcurrency<Item, Result>(
  items: ReadonlyArray<Item>,
  limit: number,
  fn: (item: Item, index: number) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length);
  let next = 0;
  let failure: unknown;
  let failed = false;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length || failed) return;
      try { results[index] = await fn(items[index]!, index); }
      catch (error) { failed = true; failure = error; return; }
    }
  });
  await Promise.all(workers);
  if (failed) throw failure;
  return results;
}

/** 图谱写端口（studio 注入 engine.neo4j）。 */
export interface GraphWritePort {
  executeWrite(cypher: string, params?: Record<string, unknown>): Promise<unknown>;
  executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]>;
}

/** 为旧图谱补稳定身份；同名只作为歧义候选，不能覆盖或连接到任意一人。 */
export async function readEntityIdentities(graph: GraphWritePort, graphId: string): Promise<Map<string,string | null>> {
  // 从 Graph 节点出发：Entity 只有 (graph_id,name)/(graph_id,entity_uid) 复合索引，单按 graph_id 查是全库扫描。
  await graph.executeWrite(`MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity) WHERE e.entity_uid IS NULL
    SET e.entity_uid=randomUUID()`, {graphId});
  const rows = await graph.executeRead<{identityName:string;identityUid:string}>(`MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity)
    RETURN e.name AS identityName, e.entity_uid AS identityUid`,{graphId});
  const names = new Map<string,string | null>();
  for(const r of rows) if(r.identityName && r.identityUid) names.set(r.identityName,names.has(r.identityName)?null:r.identityUid);
  return names;
}

/** 索引里的一章（`index.v2.json` 的子集，只取建骨架用得到的字段）。 */
export interface IndexChapter {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly volume?: string | undefined;
}

export interface DeconstructionIndex {
  readonly chapters: ReadonlyArray<IndexChapter>;
  readonly volumes: ReadonlyArray<string>;
}

/** 抽出来的一个实体（对齐 tianwang-complete-assets.json 的 domain.*）。 */
export interface ExtractedEntity {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly summary?: string;
  readonly plotWeight?: number;
}

export interface ExtractedRelation extends RelationObservation {
  readonly evidenceRanges?: ReadonlyArray<{readonly start:number;readonly end:number}>;
  readonly source: string;
  readonly target: string;
  readonly kind: string;
  readonly summary?: string;
}

export interface ExtractedAssets {
  readonly entities: ReadonlyArray<ExtractedEntity>;
  readonly relations: ReadonlyArray<ExtractedRelation>;
}

/**
 * 一个循环的完整故事结构。
 *
 * 字段对齐写书侧 `CyclePlanOutput.cycle`：goal / coreConflict / startState /
 * endState / escalations / midpointReversal / climax / settlement / nextHook。
 * 「拆书产出什么形状，取决于写书需要什么形状」——两边不一致，拆出来的东西
 * 就没法回流到创作里。
 */
export interface CycleBrief {
  readonly title: string;
  readonly summary: string;
  readonly goal: string;
  readonly coreConflict: string;
  readonly startState: string;
  readonly endState: string;
  readonly escalations: string;
  readonly midpointReversal: string;
  readonly climax: string;
  readonly settlement: string;
  readonly nextHook: string;
}

/** 一卷的完整故事弧（比循环高一层）。 */
export interface VolumeBrief {
  readonly title: string;
  readonly goal: string;
  readonly stageGoal: string;
  readonly coreConflict: string;
  readonly startState: string;
  readonly endState: string;
  readonly turningPoint: string;
  readonly remainingGoal: string;
  readonly volume: { name: string; region?: string; factions?: string; constraints?: string };
}

/** 黄金三章体检报告。字段与 skills/拆书-黄金三章-Skill.md 一一对应。 */
/**
 * 开篇写法的一条观察。
 *
 * **维度是开放的，不是一张固定表。** 原来这里是 15 个写死的网文字段
 * （hookPosition / conflictWithin300 / protagonistAppearAt / infoLoad …），
 * 还带 `passed` 和 0–100 的 `score`。两个问题：
 *
 *   1. 不是每本书都有这些东西。纯文学、短篇、翻译作品、慢热正剧——
 *      「前 300 字冲突」「500 字内主角出场」是网文平台的投稿经验，
 *      不是小说的普遍属性。拿它去量一本不按这套写的书，量出来的不是事实。
 *   2. 更糟的是**默认值会变成结论**：`conflictWithin300` 缺省 false、
 *      `hookPosition` 缺省 -1、`passed` 缺省 false、`score` 缺省 0。
 *      模型没评估和书里确实没有，落到前端是同一句「❌ 没有」「开篇有硬伤 0 分」。
 *      那是替作者编了一个负面结论，而拆书的职责是提取，不是评判
 *      （入库师那条边界写得很清楚：「不下结论说这本书好不好——拆书是提取，
 *      不是书评」）。
 *
 * 所以改成：模型只报**它在这本书里真的看到的**，维度自己起名（原书有什么
 * 就报什么，新写法原样保留），看不出来的整条不出现。没有的东西不占位，
 * 也就不会被渲染成「没有」。
 */
export interface OpeningObservation {
  /** 这一条在说什么，如「首个钩子」「主角登场」「信息密度」。开放取值。 */
  readonly dimension: string;
  /** 这本书在这一项上实际是什么样。 */
  readonly finding: string;
  /** 原文依据。给不出就空着——空着比编一句强。 */
  readonly evidence?: string;
  /** 属于第几章。跨章或说不清就不给。 */
  readonly chapter?: number | null;
  /** 字数位置。**数不出来就是 null，不是 0 也不是 -1**——哨兵值会被当成真值显示。 */
  readonly position?: number | null;
}

/**
 * 开篇写法报告。全字段可空：这本书没有的，报告里就没有这一项。
 *
 * 不再有 passed / score：一本书的开篇「能不能留住读者」是编辑的判断、
 * 是有平台前提的，不是从原文里提取得出的事实。二创者需要知道的是
 * **这个开篇是怎么写的**，照着改要注意什么——那是描述，不是打分。
 */
export interface GoldenThreeReport {
  readonly observations?: ReadonlyArray<OpeningObservation>;
  /** 这个开篇整体是什么打法（描述，不评级）。 */
  readonly openingApproach?: string;
  /** 二创照搬时要留神的地方。没有就没有。 */
  readonly cautions?: ReadonlyArray<string>;
  /** 平台节奏适配。只有确实能判断时才给——这一项本身就有网文前提。 */
  readonly platformFit?: string;
}

/** 一章的章纲（对齐 core 的 TianwangChapterCard）。 */
export interface ChapterCard {
  readonly chapterNodeId: string;
  readonly chapterNumber: number;
  readonly title?: string;
  readonly summary: string;
  /** 情绪强度 0-10（脉络师打分后回填，收口循环时用来找高潮章）。 */
  readonly emotionIntensity?: number;
  readonly events: ReadonlyArray<string>;
  /** 本章前后世界状态的变化。对齐写书章节计划的 state_delta。 */
  readonly stateChanges?: ReadonlyArray<string>;
  /** 本章为什么存在。对齐写书的 purpose。 */
  readonly purpose?: string;
  /** 与下一章的衔接。对齐写书的 next_chapter_bridge。 */
  readonly nextChapterBridge?: string;
  readonly hooks: ReadonlyArray<string>;
  /** 本章关键句原文摘录（「原句｜作用」），写书侧据此沉淀句法卡。 */
  readonly signatureLines?: ReadonlyArray<string>;
  readonly rhythmPosition: string;
  /** 本章出场的实体——实体从此逐章累积，不再等全书读完一次性抽。 */
  readonly appearances: ReadonlyArray<{
    readonly name: string; readonly type: string; readonly typeLabel?: string; readonly firstAppearance: boolean;
  }>;
  readonly hookType: string;
  readonly climaxLevel: string;
  readonly place: string;
  readonly timeJump: boolean;
  readonly foreshadow: {
    readonly planted: ReadonlyArray<string>; readonly paidOff: ReadonlyArray<string>;
  };
}

/** 一个叙事单元（大纲循环）。 */
export interface NarrativeCycle {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  /** 这个循环覆盖了哪些章号。 */
  readonly chapterNumbers: ReadonlyArray<number>;
}

/** 一条逆向大纲结论。`kind` 必须落在 5 类里，门禁数的是 distinct kind。 */
export interface OutlineConclusion {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
}

/**
 * 一条伏笔 —— 埋在哪、什么时候还、还没还。
 *
 * 这是读者真正会追的东西，也是二创时最该继承的：接着写一本书，
 * 得知道前面埋了什么没抖开。
 */
export interface Foreshadow {
  readonly id: string;
  readonly title: string;
  /** 埋的时候是怎么写的。 */
  readonly setup: string;
  /** 抖开时是什么。没抖开就是空。 */
  readonly payoff: string;
  /** paid-off / pending / dropped */
  readonly status: string;
  readonly chapterStart?: number;
  readonly chapterEnd?: number;
}

/**
 * 开卷分析 —— 只读黄金三章的产出。
 *
 * 这一关和逐章拆解不是一类活：它要的是「这是一本什么书」，
 * 不是「这一章发生了什么」。所以单独一个方法、单独一套提示词。
 */
export interface OpeningProfile {
  readonly genre: string;
  readonly genreLabel?: string;
  readonly subGenre?: string;
  readonly era?: string;
  readonly powerSystem?: string;
  /** 主角怎么亮相的。 */
  readonly protagonistDebut?: string;
  /** 金手指是什么、什么时候给的。没有就如实报「无」。 */
  readonly goldFinger?: string;
  /** 第一个钩子的类型与位置。 */
  readonly firstHook?: { readonly type: string; readonly chapter: number; readonly text: string } | null;
  /** 已识别风格项；原文未交代时允许留空。 */
  readonly style: {
    readonly perspective: string;
    readonly narrativeDistance: string;
    readonly proseRhythm: string;
    readonly dialogueDensity: string;
  };
  /** 世界观初稿——网文的世界观在剧情里自然铺开，前 3 章给不全，后面增量补。 */
  readonly worldviewSeed?: string;
}

/**
 * 一份完整智能体档案 —— **与写书产出的 AgentCard 同形状**。
 *
 * 这是硬要求：拆出来的角色要能直接当写书的智能体用。字段少一个、名字不一样，
 * 二创时就得写转换层，而转换层迟早和两边都对不上。
 *
 * 所以逐字对齐 `AgentCardSchema`：14 个字段全是一等公民，不塞 JSON blob——
 * 塞了图谱就查不到「权重 ≥60 的角色有哪些」这类问题。
 */
export interface AgentProfile {
  readonly [key: string]: unknown;
  readonly entityId?: string;
  readonly name: string;
  /** 角色定位按原书保存，不要求成长弧线。 */
  readonly tier: string;
  /** 智能体类型 id（protagonist / antagonist / ally …）。 */
  readonly type: string;
  readonly persona: string;
  readonly appearance: string;
  readonly bio: string;
  readonly goal: string;
  readonly conflict: string;
  readonly abilities: string;
  readonly relationships: string;
  /** 成长弧线：起点→中点→高潮→终点。这一项最能体现「随剧情叠加」。 */
  readonly growth?: string;
  readonly plotWeight: number;
  readonly flowTags?: ReadonlyArray<string>;
}

/**
 * 模型能力端口 —— 真正花钱的那些调用。
 *
 * 实现由 studio 侧适配到 `TianwangDeconstructionAgent`（core/tianwang/deconstructor）。
 * 这里用接口隔开的原因和状态机一样：**不注入真模型也要能测编排与落库**。
 * 章纲写没写进 Chapter.summary 是个确定性问题，不该为了验证它去跑一次几小时的
 * 真实拆书。
 */
export interface AnalyzerPort {
  /** Same-model Pi recovery for one failed weaver unit; saved units stay untouched. */
  recoverAnalysis?<Result>(input: {
    readonly stage: string;
    readonly error: unknown;
    readonly attempted: unknown;
    readonly execute: (guidance?: string) => Promise<Result>;
    readonly shouldStop?: () => Promise<boolean>;
    readonly reportUsage?: (usage: WorkflowUsage) => Promise<void>;
  }): Promise<Result>;
  /** 逐批出章纲。 */
  chapterCards(input: {
    readonly chapterNodeIds: ReadonlyArray<string>;
  }): Promise<ReadonlyArray<ChapterCard>>;
  /**
   * 批失败异常分析智能体：模型定位根因、判定瞬时/确定性。
   * 不实现时调用方回退到正则分类。每类失败至多调用一次（调用方按消息缓存）。
   */
  analyzeFailure?(input: {
    readonly stage: string;
    readonly error: string;
    readonly attempted: string;
  }): Promise<{ readonly verdict: "transient" | "deterministic"; readonly rootCause: string; readonly advice: string }>;
  /**
   * 给全书章纲打情绪分。
   *
   * 一次性打完，不分批——分批的打分基准会漂，第 1 批的 8 分和第 30 批的 8 分
   * 不是一回事，画出来的曲线是噪声。到这一关时全书摘要已经在手，
   * 只喂摘要不喂正文，1440 章也塞得下。
   */
  scoreEmotion(input: {
    readonly chapters: ReadonlyArray<{ readonly number: number; readonly summary: string }>;
    readonly guidance?: string;
  }): Promise<ReadonlyArray<{ readonly number: number; readonly intensity: number; readonly valence: number }>>;

  /**
   * 把一个**已经划好边界**的循环还原成完整故事。模型只做还原，不做划分。
   *
   * 产出对齐写书侧的 `CyclePlanOutput.cycle`——写书要什么，拆书就得给什么，
   * 否则拆出来的循环没法直接拿去驱动二创。只给 title/summary/goal 三项时，
   * 实测出来的是「主角在入京途中初步接触红楼梦人物，建立联系」这种放之四海
   * 而皆准的空话，看不出这一段到底讲了什么。
   */
  summarizeCycle(input: {
    readonly chapters: ReadonlyArray<ChapterCard>;
    readonly boundaryReason: string;
    readonly guidance?: string;
  }): Promise<CycleBrief>;

  /** 把若干循环收口成大卷纲（地图锚定 + 卷级故事弧）。 */
  summarizeVolume(input: {
    readonly cycles: ReadonlyArray<CycleBrief & { readonly chapterRange: string }>;
    readonly guidance?: string;
  }): Promise<VolumeBrief>;
  /** 提炼逆向大纲（故事引擎/主角契约/力量阶梯/主线/结局态）。 */
  reverseOutline(input: {
    readonly cycles: ReadonlyArray<NarrativeCycle>;
    readonly guidance?: string;
  }): Promise<ReadonlyArray<OutlineConclusion>>;
  /** 梳理伏笔：埋在哪、还没还。抽不出来返回空数组，不是错误。 */
  foreshadows?(input: {
    readonly cycles: ReadonlyArray<NarrativeCycle>;
    /** 逐章的伏笔埋设/回收记录——纪事师抽的原始埋点，归并的原材料。 */
    readonly chapterMarks?: ReadonlyArray<{
      readonly number: number;
      readonly planted: ReadonlyArray<string>;
      readonly paidOff: ReadonlyArray<string>;
    }>;
  }): Promise<ReadonlyArray<Foreshadow>>;
  /**
   * 黄金三章体检——开篇的逐条量化诊断（可选）。
   *
   * 与 openingProfile 分工：那个答「这是一本什么书」（题材/风格/世界底子），
   * 这个答「这个开篇能不能留住读者」（前 300 字冲突、主角出场字数、
   * 人设反差、信息量、金手指时机）。前三章是平台编辑唯一会看的部分。
   */
  goldenThree?(input: {
    readonly chapterNodeIds: ReadonlyArray<string>;
  }): Promise<GoldenThreeReport>;
  /** 只读黄金三章，判定这本书是什么书。 */
  openingProfile(input: {
    readonly chapterNodeIds: ReadonlyArray<string>;
  }): Promise<OpeningProfile>;
  /** 为实体生成 14 字段档案，并带回本次生成的 usage。 */
  agentProfiles(input: {
    readonly entities: ReadonlyArray<ExtractedEntity>;
    readonly onResult?: (profile: AgentProfile | null, usage: WorkflowUsage) => Promise<void>;
    readonly shouldStop?: () => Promise<boolean>;
  }): Promise<{ readonly profiles: ReadonlyArray<AgentProfile>; readonly usage: WorkflowUsage }>;
  /**
   * 全书世界观总纲（收口）。对齐写书侧 WorldviewFoundationOutput。
   * 可选——没实现就跳过，Graph 上只有开卷师的种子。
   */
  worldviewSummary?(input: {
    readonly opening: {
      readonly genre: string; readonly era: string;
      readonly powerSystem: string; readonly goldFinger: string;
      readonly worldviewSeed: string;
    };
    readonly cycles: ReadonlyArray<CycleBrief & { readonly chapterRange: string }>;
    readonly majorEntities: ReadonlyArray<{
      readonly name: string; readonly type: string; readonly summary: string;
      readonly plotWeight: number;
    }>;
  }): Promise<{
    readonly storyFrame: string; readonly bookRules: string;
    readonly worldSettings: string; readonly coreConflict: string;
    readonly protagonist: string; readonly antagonist: string;
    /** 金手指回填：前三章体检看不到的，从全书循环里补。 */
    readonly goldFingerLate?: string;
  }>;
  /**
   * 境界天梯（天梯师）：全书收口时把「一级一级往上爬」的路线提炼成结构化天梯 + 主角每卷路线。
   * 可选——没实现就跳过；返回 null 表示这本书没有升级线。
   */
  realmLadder?(input: {
    readonly opening: { readonly genre: string; readonly powerSystem: string };
    /** 拆书流程里是完整循环；补提炼从图谱读回的只有标题 / 摘要 / 目标 / 章号区间。 */
    readonly cycles: ReadonlyArray<RealmLadderCycle>;
    readonly majorEntities: ReadonlyArray<{ readonly name: string; readonly type: string; readonly summary: string; readonly plotWeight: number }>;
  }): Promise<BookRealmLadders | null>;
  /**
   * 抽实体之间的关系。
   *
   * 实体已由纪事师逐章累积进图谱，到设定师这一步只差关系。
   * 可选——没实现就没有关系边，设定师的「一条都没落库」检查会拦住。
   */
  entityRelations?(input: {
    readonly entities: ReadonlyArray<{
      readonly name: string; readonly type: string; readonly summary: string;
    }>;
    readonly chapters: ReadonlyArray<{ readonly number: number; readonly summary: string }>;
  }): Promise<ReadonlyArray<ExtractedRelation>>;
  /**
   * 判定哪些名字指的是同一个人（「朱慈」「朱慈烺」「太子」「殿下」）。
   *
   * 只有读过书才知道，所以必须模型来判。可选——没实现就跳过归并，
   * 拆书照跑，只是主角在图谱里是碎的。
   */
  /**
   * 设定清洗 —— 这本书拆完后判断新说法的归宿。可选：
   * 模型没实现就整个跳过，拆书照跑，只是设定库这次不做收尾治理。
   */
  /** 剧情权重修正。可选：没实现就只用图算法的结果。 */
  weightReview?(input: {
    readonly candidates: ReadonlyArray<{
      readonly name: string; readonly type: string; readonly summary: string;
      readonly appearances: number; readonly degree: number;
      readonly firstChapter: number; readonly totalChapters: number;
      readonly plotWeight: number;
    }>;
  }): Promise<{ readonly output?: unknown }>;

  vocabularyCleanup?(input: {
    readonly controlled: ReadonlyArray<{
      readonly kind: "entity" | "relation";
      readonly name: string; readonly zh: string;
      readonly lexicon: ReadonlyArray<string>;
    }>;
    readonly discovered: ReadonlyArray<{
      readonly kind: "entity" | "relation";
      readonly raw: string; readonly name: string | null; readonly zh: string;
    }>;
  }): Promise<{ readonly output?: unknown; readonly usage?: WorkflowUsage }>;


  aliasGroups?(input: {
    readonly entities: ReadonlyArray<{
      readonly name: string; readonly type: string;
      readonly summary: string; readonly appearanceCount: number;
      /** 这个名字出现在哪些章——判定同指的第一手依据。 */
      readonly chapters?: ReadonlyArray<number>;
    }>;
    /**
     * 这些名字共同出现过的章节摘要。
     *
     * 没有它，模型只能按字形猜：「朱慈烺」和「太子」一个字都不像，
     * 「贾政」和「贾宝玉」却共两个字。字形在这件事上帮不上忙，
     * 原文里怎么用这些称呼才是判据。
     */
    readonly evidence?: ReadonlyArray<{ readonly number: number; readonly summary: string; readonly excerpts?: ReadonlyArray<string> }>;
  }): Promise<ReadonlyArray<{
    readonly names: ReadonlyArray<string>;
    readonly preferred?: string;
    readonly reason?: string;
  }>>;
}

/**
 * 检索索引端口 —— 「产出即入索引」。
 *
 * 拆书的资产写进 Neo4j 只解决了「查得到」，没解决「找得到」：
 * 图谱查询要先知道查什么，而用户是拿一句自然语言来问的。所以每一关收口时
 * 要同步写进检索集合，知识库问答的语义辅路才有东西可召回。
 *
 * **必须每关收口就写，不能等拆完统一补**：拆一本书要跑几小时，最后一步
 * 失败等于整轮白跑；而且统一补的那一步一旦被跳过是静默的，
 * 正是「落库了但没人用得上」的老毛病。
 *
 * 可选。没配检索（本地开发常见）就跳过，拆书照跑——图谱才是主路。
 */
export interface IndexPort {
  repairCollections?(collectionKeys: readonly string[]): Promise<void>;
  /** 关系词库向量近邻：词库精确查不到的新说法，按最近的已知词定类别（或判为事件）。 */
  searchRelationLexicon?(query: string, limit?: number): Promise<ReadonlyArray<{ readonly word: string; readonly category: string; readonly score: number }>>;
  searchCollection?(collectionKey: string, query: string, limit?: number): Promise<ReadonlyArray<{readonly id: string; readonly score: number}>>;
  upsertCollection(
    collectionKey: string,
    items: ReadonlyArray<{
      readonly id: string; readonly title: string; readonly text: string;
      readonly assetType: string; readonly summary?: string;
      readonly chapterNumber?: number;
    }>,
    options?: { readonly deferEmbeddings?: boolean },
  ): Promise<void>;
}

/** 一本书的四个检索集合。分开是为了能按类型定向召回，也便于单独校验。 */
export const bookCollections = sourceRagCollections;

/** 发布端口：落模板登记与 skill（验收师用）。 */
export interface PublishPort {
  /** 把拆书产物发布成可二创的 skill，返回带上的专家数。 */
  publishSkill(input: { readonly slug: string; readonly graphId: string }): Promise<number>;
  /** 模板登记进 Postgres + 母本进对象存储。 */
  registerAsset(input: { readonly slug: string; readonly graphId: string }): Promise<void>;
  /**
   * 总验收失败时的回滚补偿：撤销已发布的 skill 落盘。
   * 实现方内部记着 skillId，编排器不需要知道。
   */
  unpublishSkill(input: { readonly slug: string; readonly graphId: string }): Promise<void>;
  /** 总验收失败时的回滚补偿：把模板登记从对外可用态撤下。 */
  unregisterAsset(input: { readonly slug: string; readonly graphId: string }): Promise<void>;
}

export interface ChapterActivityMetadata {
  readonly kind: "chapter.analysis.started" | "chapter.saved";
  readonly chapterNumbers: readonly number[];
}

export interface MasterHandlerDeps {
  /** Successful alias merges change the expected entity total, not chapter coverage. */
  readonly onAliasMerged?: () => void;
  /** 已确认同一来源与范围的 profiling 续跑，不重抽实体关系。 */
  readonly resumeProfiling?: boolean;
  readonly graph: GraphWritePort;
  readonly graphId: string;
  readonly projectRoot: string;
  /** 详细操作沿调用方已有的书级活动流发布，图谱仍保留最新活动投影。 */
  readonly onActivity?: (message: string, force: boolean, metadata?: ChapterActivityMetadata) => void;
  /** 读索引（卷/章骨架的依据）。 */
  loadIndex(slug: string): Promise<DeconstructionIndex>;
  /** 读已抽出的实体与关系。 */
  loadAssets(slug: string): Promise<ExtractedAssets>;
  /**
   * 别名归并**之后**再抽关系。
   *
   * 顺序是有代价的，不是风格问题：归并前「朱慈烺 / 太子 / 殿下」是三个 Entity，
   * 关系抽取会为这三份碎片各付一次钱，抽完再把端点重写回代表名——等于按
   * 碎片化后的实体数计费，而碎片化率在长篇里是 20~30%。归并先做，
   * 抽取就按真实人数走。
   *
   * 没注入就回落到 `loadAssets` 带回来的关系（老接线仍可用）。
   */
  loadRelations?(input: {
    readonly slug: string;
    /** 归并后仍然存在的实体（代表名）。 */
    readonly entities: ReadonlyArray<ExtractedEntity>;
    readonly report?: (done: number, total: number) => Promise<void>;
    readonly shouldStop?: () => Promise<boolean>;
    readonly onProgress?: (message: string) => Promise<void>;
  }): Promise<ReadonlyArray<ExtractedRelation>>;
  readonly analyzer: AnalyzerPort;
  readonly publish: PublishPort;
  /** 每批合格档案生成后同步可召唤名册，独立于整书发布。 */
  syncExpertTeam?(): Promise<unknown>;
  /** 检索索引。缺省则跳过入索引——拆书照跑，只是问答的语义辅路是空的。 */
  readonly index?: IndexPort;
  /** 全文指纹，母本在对象存储里的版本前缀。 */
  readonly sourceRevision: string;
  /** 读出每章正文，供入库师上传。 */
  loadAnalysisIndex?(slug: string): Promise<DeconstructionIndex>;
  readChapters(slug: string): Promise<ReadonlyArray<{ path: string; content: string }>>;
  /**
   * 按章号取**正文切片**。
   *
   * 与 `readChapters` 的区别：那个返回的是整份源文件（母本常常只有一两个文件，
   * 几百章共用），拿来做逐章的事会把同一份文件重复几百遍。这个按索引里的
   * startOffset/endOffset 切，一章就是一章。
   *
   * 给检索索引用：章纲摘要是压缩过的，漏掉的细节在原文里。只索引摘要，
   * 用户问到摘要没提的东西就召回不到——"知识库"就成了"摘要库"。
   *
   * 可选：没实现就只索引摘要，拆书照跑。
   */
  readChapterTexts?(
    slug: string, numbers: ReadonlyArray<number>,
  ): Promise<ReadonlyMap<number, string>>;
  /** 上传母本到对象存储；未配置时返回 null。 */
  uploadSource?(input: {
    readonly slug: string;
    readonly sourceRevision: string;
    readonly chapters: ReadonlyArray<{ path: string; content: string }>;
  }): Promise<unknown | null>;
  /** 章纲一批多少章。默认 10——批太大模型会漏章，太小则调用次数爆炸。 */
  readonly chapterBatchSize?: number;
  /**
   * 章纲批次的**按 token 预算**切分结果（runtime 按每章字数算好）。
   *
   * 传了就用它，`chapterBatchSize` 只作为没传时的回退。固定章数分批的代价
   * 实测过：章长在网文里能差十倍，固定 10 章一批时长章批必然超窗，
   * 撞 `finishReason=length` 后走二分重试——同一批原文被重复发送 2~3 次。
   * 《神秘复苏》1605 章理论 161 批，实际产生 346 次计费请求。
   */
  readonly chapterBatches?: ReadonlyArray<ReadonlyArray<number>>;
  /**
   * 同时在跑几个模型调用。默认 4。
   *
   * 拆书的每一批章纲、每一个循环收口之间互不依赖，原来却全是串行 `await`——
   * 1605 章的书光纪事师就要跑七个小时，而瓶颈全在等网络。
   * 并发上界留给调用方，是因为它取决于网关配额，不该写死在师傅里。
   */
  readonly llmConcurrency?: number;
  /**
   * 循环判定用哪套策略。不传走通用。
   *
   * 不同流派的循环逻辑不一样：系统流每 3 章一个打脸循环，历史正剧三十章才
   * 走完一次势力博弈，无限流按副本切。留这个口子就是为了按书挂不同的。
   */
  readonly cycleStrategyId?: string;
}

/* ══════════════════════════ 开卷师 ══════════════════════════ */

/** 黄金三章：定调只看前 3 章，读多了会被后期剧情带偏。 */
const OPENING_CHAPTERS = 3;

/**
 * 只读黄金三章，定下这本书是什么书。
 *
 * 为什么单独一关而不是纪事师的第一批：产出**不是一类东西**。章纲是逐章的、
 * 平行的；题材/风格/世界底子是全书级的、只出一次的。混在一起会让纪事师的
 * 提示词同时背两个任务，两头都做不好——而且第 137 章那批也会被迫带着
 * 「判定题材」的指令跑，纯属浪费。
 *
 * 网文的世界观是在剧情推进中自然铺开的，前 3 章给不全，所以这里只出**初稿**，
 * 后面由全书收口增量补。
 */
export function openerHandler(deps: MasterHandlerDeps): MasterHandler {
  return async (ctx: MasterContext): Promise<void> => {
    const { graph, graphId } = deps;
    const index = await (deps.loadAnalysisIndex ?? deps.loadIndex)(ctx.slug);
    const opening = index.chapters.slice(0, OPENING_CHAPTERS);
    if (opening.length === 0) throw new Error("没有可读的开篇章节");

    const profile = await deps.analyzer.openingProfile({
      chapterNodeIds: opening.map((c) => c.id),
    });

    const style = profile.style ?? {} as OpeningProfile["style"];

    await graph.executeWrite(
      withWritingKnowledge(`MERGE (g:Graph {graph_id: $graphId})
       SET g.genre = $genre, g.sub_genre = $subGenre, g.era = $era,
           g.power_system = $powerSystem, g.protagonist_debut = $debut,
           g.gold_finger = $goldFinger, g.first_hook = $firstHook,
           g.style = $style, g.worldview_seed = $seed, g.genre_label = $genreLabel, g.opening_at = datetime()`),
      {
        graphId, sourceRevision: deps.sourceRevision,
        knowledgeRows: knowledgeRows(graphId, deps.sourceRevision, openingKnowledge(profile)),
        genre: profile.genre ?? "",
        genreLabel: profile.genreLabel ?? "",
        subGenre: profile.subGenre ?? "",
        era: profile.era ?? "",
        powerSystem: profile.powerSystem ?? "",
        debut: profile.protagonistDebut ?? "",
        goldFinger: profile.goldFinger ?? "",
        firstHook: JSON.stringify(profile.firstHook ?? {}),
        style: JSON.stringify(style),
        seed: profile.worldviewSeed ?? "",
      },
    );

    await indexSafely(deps.index, bookCollections(graphId).opening, [{
      id: `${graphId}:opening`,
      title: `《${ctx.slug}》开篇定调`,
      text: [
        `题材：${profile.genreLabel || profile.genre}${profile.subGenre ? ` · ${profile.subGenre}` : ""}`,
        profile.era && `时代：${profile.era}`,
        profile.powerSystem && `力量体系：${profile.powerSystem}`,
        profile.goldFinger && `金手指：${profile.goldFinger}`,
        profile.protagonistDebut && `主角登场：${profile.protagonistDebut}`,
        profile.worldviewSeed && `世界观：${profile.worldviewSeed}`,
        `视角：${style.perspective}`,
        `叙事距离：${style.narrativeDistance}`,
        `文风节奏：${style.proseRhythm}`,
        `对话密度：${style.dialogueDensity}`,
      ].filter(Boolean).join("\n"),
      assetType: "opening-profile",
    }, ...(profile.firstHook?.text ? [{
      id: `${graphId}:opening-hook`,
      title: profile.firstHook.type,
      text: `写法：${profile.firstHook.type}\n来源：${ctx.slug} 第${profile.firstHook.chapter}章\n${profile.firstHook.text}`,
      assetType: "writing-technique",
      chapterNumber: profile.firstHook.chapter,
    }] : [])], ctx.slug);

    console.log(
      `[拆书·开卷师] ${ctx.slug}：${profile.genre}`
      + `${profile.subGenre ? ` · ${profile.subGenre}` : ""}`
      + ` · ${style.perspective} · 金手指「${profile.goldFinger ?? "无"}」`,
    );
    /* ── 开篇写法 ──
       与上面的题材判定分工：那个答「这是一本什么书」，这个答「这个开篇是怎么写的」。
       如实记录，不打分、不评级——没有的东西不占位，下游也就渲染不出「没有」。
       可选：模型没实现就跳过，不拦路。 */
    if (deps.analyzer.goldenThree) {
      const report = await deps.analyzer.goldenThree({ chapterNodeIds: opening.map((ch) => ch.id) })
        .catch((error: unknown) => {
          console.warn(`[拆书·开卷师] ${ctx.slug}：开篇写法分析失败——${error instanceof Error ? error.message : String(error)}`);
          return null;
        });
      const observations = report?.observations ?? [];
      /*
       * 一条观察都没有就**什么都不写**。
       *
       * 原来无论如何都会 MERGE 一个 GoldenThree 节点并带上 score/passed，
       * 于是一本不按网文套路写的书会得到一份「0 分 · 开篇有硬伤」的报告。
       * 没有可报告的东西时，正确的结果是这本书没有这份资产——
       * 左栏不显示这一项，而不是显示一份空报告。
       */
      if (report && (observations.length > 0 || report.openingApproach || (report.cautions?.length ?? 0) > 0)) {
        await graph.executeWrite(
          `MATCH (g:Graph {graph_id: $graphId})
           MERGE (t:GoldenThree {graph_id: $graphId})
           SET t.report = $report, t.observation_count = $count, t.checked_at = datetime()
           REMOVE t.score, t.passed
           MERGE (g)-[:HAS_GOLDEN_THREE]->(t)`,
          { graphId, report: JSON.stringify(report), count: observations.length },
        );
        const line = (o: { dimension: string; finding: string; position?: number | null; chapter?: number | null }): string =>
          `${o.dimension}${o.chapter ? `（第 ${o.chapter} 章${o.position ? ` · 第 ${o.position} 字` : ""}）` : ""}：${o.finding}`;
        await indexSafely(deps.index, bookCollections(graphId).opening, [{
          id: `${graphId}:golden-three`,
          title: `《${ctx.slug}》开篇写法`,
          text: [
            report.openingApproach && `开篇打法：${report.openingApproach}`,
            ...observations.map(line),
            report.cautions?.length ? `照搬注意：${report.cautions.join("；")}` : "",
            report.platformFit && `平台适配：${report.platformFit}`,
          ].filter(Boolean).join("\n"),
          assetType: "golden-three",
          summary: report.openingApproach || observations[0]?.finding || "",
        }], ctx.slug);
        console.log(
          `[拆书·开卷师] ${ctx.slug}：开篇写法记录 ${observations.length} 条`
          + `${report.openingApproach ? `（${report.openingApproach}）` : ""}`,
        );
      } else if (report) {
        console.log(`[拆书·开卷师] ${ctx.slug}：开篇没有可如实记录的写法观察，不生成开篇写法资产`);
      }
    }

    await ctx.report(opening.length, opening.length);
  };
}

/* ══════════════════════════ 本体师 ══════════════════════════ */

/**
 * 先把图谱立起来：Graph 节点 → 受控词表 → 卷骨架 → 章骨架。
 *
 * 四件事都是**确定性**的，一次模型调用都不需要——本体是预置的，不是生成的。
 * 建完立刻回读断言：建不出来就当场抛，让门禁把它拦在这一关，
 * 而不是让后面五位师傅对着一个不存在的图谱空写几小时。
 */
/** 本体字典更新是确定性投影，不应令续跑倒退到章纲/脉络生成。 */
export async function syncBookVocabulary(graph: GraphWritePort, graphId: string): Promise<void> {
    // 2) 受控词表。实体类型 7 种、关系类型 12 种，设定师只能从中选，不能自由发挥。
    // 与关系类型一致：投影**当前**词表，不是出厂种子。
    for (const t of currentVocabulary().entities) {
      await graph.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         MERGE (t:EntityType {graph_id: $graphId, name: $name})
         SET t.description = $desc, t.zh = $zh
         MERGE (g)-[:HAS_TYPE]->(t)`,
        { graphId, name: t.name, desc: t.description ?? "", zh: t.zh ?? "" },
      );
    }
    // 投影**当前**词表而不是出厂种子：运营新增的类型也要进图，
    // 否则本体门禁（ontology-installed）会按新条数比、按老条数种，永远差几类。
    for (const t of currentVocabulary().relations) {
      await graph.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         MERGE (t:RelationType {graph_id: $graphId, name: $name})
         SET t.description = $desc
         MERGE (g)-[:HAS_RELTYPE]->(t)`,
        { graphId, name: t.name, desc: t.description },
      );
    }
    // 关系类别是固定表：上一代留在图里的类型节点（HELPS、模型提升的 DEFEATS…）一并清掉。
    await graph.executeWrite(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_RELTYPE]->(t:RelationType)
       WHERE NOT t.name IN $names DETACH DELETE t`,
      { graphId, names: currentVocabulary().relations.map((t) => t.name) },
    );

 }

export function ontologistHandler(deps: MasterHandlerDeps): MasterHandler {
  return async (ctx: MasterContext): Promise<void> => {
    const { graph, graphId } = deps;
    const index = await deps.loadIndex(ctx.slug);

    // 1) Graph 节点。MERGE 而不是 CREATE——重试时不能建出第二个，
    //    门禁要的是「恰好 1 个」。
    await graph.executeWrite(
      `MERGE (g:Graph {graph_id: $graphId})
       ON CREATE SET g.id = $graphId, g.name = $name, g.book_id = $graphId,
                     g.created_at = datetime()
       SET g.updated_at = datetime()`,
      { graphId, name: ctx.title },
    );

    await syncBookVocabulary(graph, graphId);

    // 3) 卷骨架。
    for (const [i, name] of index.volumes.entries()) {
      await graph.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         MERGE (v:Volume {graph_id: $graphId, name: $name})
         SET v.position = $position
         MERGE (g)-[:HAS_VOLUME]->(v)`,
        { graphId, name, position: i },
      );
    }

    // 4) 章骨架。**先不含摘要**——摘要是纪事师的活，这里只立位置。
    //    主键是 (graph_id, number)，与门禁的计数口径一致。
    const total = index.chapters.length;
    let done = 0;
    for (const chapter of index.chapters) {
      await graph.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         MERGE (c:Chapter {graph_id: $graphId, number: $number})
         SET c.title = $title, c.chapter_id = $id
         MERGE (g)-[:HAS_CHAPTER]->(c)
         WITH c
         OPTIONAL MATCH (v:Volume {graph_id: $graphId, name: $volume})
         FOREACH (_ IN CASE WHEN v IS NULL THEN [] ELSE [1] END |
           MERGE (v)-[:HAS_CHAPTER]->(c))`,
        {
          graphId, number: chapter.number, title: chapter.title,
          id: chapter.id, volume: chapter.volume ?? null,
        },
      );
      done += 1;
      // 逐章报进度：几百上千章时前端要看得到数字在走。
      if (done % 25 === 0 || done === total) await ctx.report(done, total);
    }

    // 5) 回读断言。所有写操作失败必须抛出，不允许 catch 掉——
    //    这一关静默失败的代价是后面全部白跑。
    const [{ n: graphs }] = await graph.executeRead<{ n: number }>(
      `MATCH (g:Graph {graph_id: $graphId}) RETURN count(g) AS n`, { graphId },
    );
    if (Number(graphs) !== 1) {
      throw new Error(`Graph 节点应为 1 个，回读得到 ${graphs} 个`);
    }
    const [{ n: chapters }] = await graph.executeRead<{ n: number }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter) RETURN count(c) AS n`,
      { graphId },
    );
    if (Number(chapters) !== total) {
      throw new Error(`章骨架应为 ${total} 章，回读得到 ${chapters} 章`);
    }
  };
}

/* ══════════════════════════ 设定师 ══════════════════════════ */

/**
 * 把抽出来的实体与关系写进图谱。
 *
 * 两条硬规矩，都是从前两次拆书的失败里来的：
 *
 *   1. **关系必须成边**，不能塞进 settings 当条目。关系是边，不是设定。
 *   2. 已知关系归一化；新关系用通用边承载原始标签，不因词表缺项丢弃。
 *
 * 两端身份不明的关系保留来源观察，暂不强行连边。
 */
/** 档案里可以从别名节点补过来的字段。 */
const MERGEABLE_PROFILE_FIELDS = [
  "summary", "persona", "appearance", "bio", "goal",
  "conflict", "abilities", "relationships", "growth",
] as const;

/**
 * 执行别名归并，返回 别名 → 代表名 的映射。
 *
 * 判定交给模型（`analyzer.aliasGroups`），安全闸和合并规则在
 * `@skoob/core` 的 `planAliasMerges`（脱库可测——把两个不同角色合成一个
 * 是不可逆的损坏，规则必须能反复验）。
 *
 * **删除别名节点用 DETACH DELETE**：这一步跑在关系成边之前，别名身上除了
 * 纪事师连的 FEATURES 边之外没有别的边；即便是续跑、身上挂着上一轮的关系边，
 * 丢掉也是对的——紧接着就会用重写过端点的 assets.relations 重新建一遍。
 *
 * 模型没实现 aliasGroups 就整个跳过：拆书照跑，只是主角在图谱里是碎的。
 */
/** 清洗后的事实统一计分；计算失败必须阻止档案模型，不能退回旧分数。 */
async function rescorePlotWeights(input: {
  readonly graph: GraphWritePort;
  readonly graphId: string;
  readonly slug: string;
  readonly sourceRevision: string;
}): Promise<void> {
  const { graph, graphId, slug } = input;
  try {
    const rows = await graph.executeRead<Record<string, unknown>>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
       OPTIONAL MATCH (e)-[relation]-(n:Entity {graph_id: $graphId})
       WHERE relation.graph_id=$graphId AND relation.governance_version=$governanceVersion
       WITH e, count(DISTINCT n) AS deg, min(relation.evidence_first_chapter) AS net, max(relation.evidence_last_chapter) AS influenceLast
       OPTIONAL MATCH (c:Chapter {graph_id: $graphId})-[:FEATURES]->(e)
       WITH e, deg, net, influenceLast, count(DISTINCT c) AS appearances, coalesce(min(c.number),e.first_chapter,0) AS first, coalesce(max(c.number), e.first_chapter, 0) AS last
       RETURN e.name AS name, elementId(e) AS nodeId, appearances, deg,
              first AS firstChapter, last AS lastChapter,
              coalesce(net, first) AS networkFirstChapter, coalesce(influenceLast,last) AS influenceLastChapter`,
      { graphId, governanceVersion: RELATION_GOVERNANCE_VERSION },
    );
    if (rows.length === 0) return;
    const [chapterRow] = await graph.executeRead<{ n: unknown }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter) RETURN count(c) AS n`,
      { graphId },
    );
    const n = (v: unknown): number =>
      typeof v === "object" && v ? (v as { toNumber(): number }).toNumber() : Number(v ?? 0);
    const totalChapters = n(chapterRow?.n);

    const stats = rows.map((r) => ({
      name: String(r.name ?? ""),
      nodeId: String(r.nodeId ?? ""),
      appearances: n(r.appearances),
      degree: n(r.deg),
      firstChapter: n(r.firstChapter),
      lastChapter: n(r.lastChapter),
      networkFirstChapter: n(r.networkFirstChapter),
      influenceLastChapter: n(r.influenceLastChapter),
    })).filter((e) => e.name);
    const weighted = computePlotWeights(stats, totalChapters);
    const byName = new Map(weighted.map((w,i) => [stats[i]!.nodeId || w.name, {...w,nodeId:stats[i]!.nodeId}]));

    // The deterministic score authorizes model work. A model cannot raise its own eligibility.

    await graph.executeWrite(
      `UNWIND $rows AS r
       MATCH (e:Entity {graph_id: $graphId}) WHERE elementId(e)=r.nodeId
       SET e.plot_weight = r.weight, e.screen_score = r.screen, e.influence_score = r.influence, e.plot_weight_version = $weightVersion, e.plot_weight_source_revision=$sourceRevision, e.plot_weight_basis_json=r.basis`,
      { graphId, sourceRevision: input.sourceRevision, weightVersion: PLOT_WEIGHT_VERSION, rows: [...byName.values()].map((w) => ({
        name: w.name, nodeId: w.nodeId, weight: w.plotWeight, screen: w.screenScore, influence: w.influenceScore,
        basis:JSON.stringify({appearances:w.appearances,relationBreadth:w.degree,firstChapter:w.firstChapter,lastChapter:w.lastChapter,firstInfluence:w.networkFirstChapter,lastInfluence:w.influenceLastChapter,totalChapters}),
      })) },
    );
    const lifted = [...byName.values()].filter((w) => w.influenceScore > w.screenScore + 10).length;
    console.log(
      `[拆书·权重] ${slug}：${byName.size} 个实体按「戏份 + 影响力」重算权重，`
      + `其中 ${lifted} 个因关系结构被提权（幕后型）`,
    );
  } catch (error) {
    throw new Error(`[拆书·权重] ${slug} 重算失败，保留档案等待恢复：${(error as Error).message}`);
  }
}

async function mergeAliases(input: {
  readonly graph: GraphWritePort;
  readonly graphId: string;
  readonly slug: string;
  readonly analyzer: AnalyzerPort;
  readonly known: ReadonlySet<string>;
  readonly concurrency?: number;
  readonly spellingOnly?: boolean;
  readonly onMerged?: () => void;
  readonly readChapterTexts?: MasterHandlerDeps["readChapterTexts"];
}): Promise<Map<string, string>> {
  const { graph, graphId, slug, analyzer } = input;
  const concurrency = Math.max(1, input.concurrency ?? 4);
  const aliasOf = new Map<string, string>();
  if (!analyzer.aliasGroups) return aliasOf;

  /*
   * 连同**出场轨迹**一起读出来。
   *
   * 这是这次修的关键：原来喂给模型的只有 `{name, type, summary, appearanceCount}`，
   * 而 `summary` 在这一步几乎必然是空的——它由设定师的档案生成写入，
   * 而档案生成排在别名归并**之后**。也就是说模型实际看到的是一串光秃秃的名字，
   * 让它判断「哪些是同一个人」。它只能按字形猜：
   *   「朱慈烺」和「太子」一个字都不像 → 判不出来，主角继续是碎的；
   *   「贾政」和「贾宝玉」共两个字   → 容易误合，而误合不可逆。
   * 名字这一层信息量根本不够，换什么提示词都救不回来。
   *
   * 现在改成拿证据判：每个名字出现在哪些章，以及这些章的章纲摘要。
   * 「太子朱慈烺南下」这种同位表述、同一段剧情里两个称呼承担同一个动作，
   * 都是原文里真实存在的语义依据，模型能据此判断，人也能拿着章号复核。
   */
  const rows = await graph.executeRead<Record<string, unknown>>(
    `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
     OPTIONAL MATCH (c:Chapter {graph_id: $graphId})-[:FEATURES]->(e)
     WITH e, c ORDER BY c.number
     RETURN e.name AS name, coalesce(e.type,'Character') AS type,
            coalesce(e.summary,'') AS summary,
            coalesce(e.appearance_count,0) AS appearanceCount,
            e.first_chapter AS firstChapter,
            coalesce(e.plot_weight,0) AS plotWeight, coalesce(e.aliases,[]) AS aliases,
            collect(c.number) AS chapters`,
    { graphId },
  );
  if (rows.length < 2) return aliasOf;
  if (new Set(rows.map(r=>r.name)).size !== rows.length) {
    console.warn(`[拆书·设定师] ${slug}：存在同名实体，跳过按名字归并以保留独立身份`);
    return aliasOf;
  }

  const asNumber = (value: unknown): number => {
    if (typeof value === "number") return value;
    const maybe = value as { toNumber?: () => number } | null;
    return typeof maybe?.toNumber === "function" ? maybe.toNumber() : Number(value ?? 0);
  };
  const candidates = rows.map((row) => ({
    name: String(row.name ?? ""),
    type: String(row.type ?? "Character"),
    appearanceCount: asNumber(row.appearanceCount),
    firstChapter: row.firstChapter == null ? null : asNumber(row.firstChapter),
    plotWeight: asNumber(row.plotWeight),
  }));
  const aliasesByName = new Map(rows.map(row => [String(row.name ?? ""), Array.isArray(row.aliases) ? row.aliases.map(String) : []]));
  const summaryByName = new Map(rows.map((r) => [String(r.name ?? ""), String(r.summary ?? "")]));
  const chaptersByName = new Map(rows.map((r) => [
    String(r.name ?? ""),
    new Set((Array.isArray(r.chapters) ? r.chapters : []).map(asNumber).filter((n) => n > 0)),
  ]));

  const askable = recallAliasGroups(candidates, chaptersByName, { spellingOnly: input.spellingOnly });
  if (askable.length === 0) return aliasOf;

  /* 证据：这些名字**共同出现**的章的章纲。同现章最能看出称呼之间的关系，
     所以优先取；不足再用出场最多那个成员的章补。 */
  const evidenceChapters = (names: ReadonlyArray<string>): number[] => {
    const count = new Map<number, number>();
    for (const name of names) {
      for (const n of chaptersByName.get(name) ?? []) count.set(n, (count.get(n) ?? 0) + 1);
    }
    return [...count.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, 8)
      .map(([n]) => n)
      .sort((a, b) => a - b);
  };
  const wanted = [...new Set(askable.flatMap((names) => evidenceChapters(names)))];
  const summaryRows = wanted.length === 0 ? [] : await graph.executeRead<Record<string, unknown>>(
    `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
     WHERE c.number IN $numbers AND c.summary IS NOT NULL AND c.summary <> ''
     RETURN c.number AS number, c.summary AS summary`,
    { graphId, numbers: wanted },
  );
  const chapterSummary = new Map(summaryRows.map((r) => [asNumber(r.number), String(r.summary ?? "")]));
  const chapterTexts = input.readChapterTexts ? await input.readChapterTexts(slug, wanted) : new Map<number, string>();

  console.log(`[拆书·设定师] ${slug}：别名候选 ${askable.length} 簇（共 ${askable.reduce((n, b) => n + b.length, 0)} 个名字），逐簇带原文证据判定`);
  const proposals = (await mapWithConcurrency(askable, concurrency, async (names) => {
    const evidence = evidenceChapters(names)
      .map((number) => {
        // Summaries often omit minor names. Read their actual sentence and adjacent
        // context from the existing chapter reader rather than guessing identity.
        const sentences = (chapterTexts.get(number) ?? "").split(/(?<=[。！？\n])/u);
        const selected = new Set<number>();
        sentences.forEach((sentence, index) => {
          if (names.some(name => sentence.includes(name))) {
            for (const neighbor of [index - 1, index, index + 1]) {
              if (neighbor >= 0 && neighbor < sentences.length) selected.add(neighbor);
            }
          }
        });
        const excerpts = [...selected].sort((a, b) => a - b).map(index => sentences[index]!);
        return { number, summary: chapterSummary.get(number) ?? "", ...(excerpts.length ? { excerpts } : {}) };
      })
      .filter((e) => e.summary || e.excerpts?.length);
    return analyzer.aliasGroups!({
      entities: names.map((name) => ({
        name,
        type: candidates.find((c) => c.name === name)?.type ?? "Character",
        summary: summaryByName.get(name) ?? "",
        appearanceCount: chaptersByName.get(name)?.size ?? 0,
        chapters: [...(chaptersByName.get(name) ?? [])].sort((a, b) => a - b).slice(0, 40),
      })),
      evidence,
    }).catch((error: unknown) => {
      console.warn(`[拆书·设定师] ${slug}：一簇别名判定失败，其余不受影响——${error instanceof Error ? error.message : String(error)}`);
      return [] as Awaited<ReturnType<NonNullable<AnalyzerPort["aliasGroups"]>>>;
    });
  })).flat();
  if (proposals.length === 0) return aliasOf;

  const { plans, rejected } = planAliasMerges(candidates, proposals);

  for (const plan of plans) {
    for (const alias of plan.aliases) {
      // Copy chapter edges, profile fields and aliases in the same transaction as removal.
      // A retry after a DB failure must still resolve every previously observed name.
      await graph.executeWrite(
        `MATCH (canon:Entity {graph_id: $graphId, name: $canonical})
         MATCH (alias:Entity {graph_id: $graphId, name: $alias})
         OPTIONAL MATCH (c:Chapter {graph_id: $graphId})-[:FEATURES]->(alias)
         WITH canon, alias, collect(c) AS chapters
         FOREACH (chapter IN chapters | MERGE (chapter)-[:FEATURES]->(canon))
         SET ${MERGEABLE_PROFILE_FIELDS.map((f) =>
           `canon.${f} = CASE WHEN coalesce(trim(canon.${f}),'') <> '' THEN canon.${f} ELSE coalesce(alias.${f}, canon.${f}) END`,
         ).join(", ")},
             canon.aliases = reduce(names = coalesce(canon.aliases, []), name IN coalesce(alias.aliases, []) + [alias.name] |
               CASE WHEN name IN names OR name = canon.name THEN names ELSE names + name END),
             canon.appearance_count = coalesce(canon.appearance_count, 0) + coalesce(alias.appearance_count, 0),
             canon.first_chapter = CASE WHEN canon.first_chapter IS NULL THEN alias.first_chapter
               WHEN alias.first_chapter < canon.first_chapter THEN alias.first_chapter ELSE canon.first_chapter END
         DETACH DELETE alias`,
        { graphId, canonical: plan.canonical, alias },
      );
      aliasOf.set(alias, plan.canonical);
      input.onMerged?.();
    }

    // 出场次数与首次登场用**算好的合并值**回写，不靠边数重数——
    // 本体和别名同章出场时边会去重，重数会比真实出场次数少。
    await graph.executeWrite(
      `MATCH (canon:Entity {graph_id: $graphId, name: $canonical})
       SET canon.aliases = $aliases,
           canon.appearance_count = $count,
           canon.first_chapter = $first,
           canon.alias_merged_at = datetime()`,
      {
        graphId, canonical: plan.canonical,
        aliases: [...new Set([...(aliasesByName.get(plan.canonical) ?? []), ...plan.aliases,
          ...plan.aliases.flatMap(alias => aliasesByName.get(alias) ?? [])])].filter(name => name !== plan.canonical),
        count: plan.mergedAppearanceCount,
        first: plan.mergedFirstChapter,
      },
    );
  }

  if (plans.length > 0) {
    console.log(
      `[拆书·设定师] ${slug}：别名归并 ${plans.length} 组——`
      + plans.slice(0, 3).map((p) => `${p.aliases.join("/")}→${p.canonical}`).join("，")
      + (plans.length > 3 ? " 等" : ""),
    );
  }
  if (rejected.length > 0) {
    // 拒绝要上报。静默丢弃就等于骗自己"归并做过了"。
    console.warn(
      `[拆书·设定师] ${slug}：${rejected.length} 组别名提议被拒——`
      + rejected.slice(0, 3).map((r) => `${r.names.join("/")}（${r.why}）`).join("；"),
    );
  }
  return aliasOf;
}

/** 一条章节事实压成一句简介：带章号，截到 150 字以内。 */
function briefFact(fact: { chapter: number; text: string } | undefined): string {
  const text = fact?.text?.trim() ?? "";
  if (!text) return "";
  const clipped = text.length > 150 ? `${text.slice(0, 150)}…` : text;
  return fact!.chapter ? `（第${fact!.chapter}章）${clipped}` : clipped;
}

export function loremasterHandler(deps: MasterHandlerDeps): MasterHandler {
  return async (ctx: MasterContext): Promise<void> => {
    const { graph, graphId } = deps;
    if (await ctx.shouldStop()) return;
    const [rawCheckpoint]=await graph.executeRead<{ready:boolean}>(
      `MATCH (g:Graph {graph_id:$graphId}) RETURN g.relation_observations_revision=$sourceRevision
       AND coalesce(g.relation_observations_scope,'')=coalesce(g.deconstruction_resume_key,'') AS ready`,
      {graphId,sourceRevision:deps.sourceRevision});
    const resumeProfiling = (deps.resumeProfiling && ctx.resumeStage !== null)
      || (Boolean(ctx.resumeStage) && rawCheckpoint?.ready===true);
    let incomingRelations: readonly ExtractedRelation[] = [];
    if (!resumeProfiling) {
    const assets = await deps.loadAssets(ctx.slug);

    /* ── 实体入图 ── */
    const total = assets.entities.length;
    const identities = await readEntityIdentities(graph,graphId);
    let done = 0;
    const known = new Set<string>();
    for (const entity of assets.entities) {
      if (!entity.name?.trim()) continue;
      const name = entity.name.trim();
      known.add(name);
      const id = entity.id && entity.id !== name ? entity.id : identities.get(name) ?? randomUUID();
      if (entity.id === name && identities.has(name) && identities.get(name) === null) throw new Error(`实体名称存在歧义，需要稳定 ID：${name}`);
      identities.set(name,id);
      await graph.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         MERGE (e:Entity {graph_id: $graphId, entity_uid: $id})
         SET e.name = $name, e.type = $type, e.summary = $summary, e.plot_weight = $weight,
             e.entity_id = $id, e.updated_at = datetime()
         MERGE (g)-[:HAS_ENTITY]->(e)`,
        {
          graphId, name, type: entity.type ?? "Character",
          summary: entity.summary ?? "", weight: entity.plotWeight ?? 0,
          id,
        },
      );
      done += 1;
      if (done % 10 === 0 || done === total) await ctx.report(done, total);
    }

    /* ── 别名归并（净化）── */
    /*
     * 到这里为止，「朱慈」「朱慈烺」「太子」是三个 Entity，各带一份残缺档案，
     * 出场次数被摊薄成 40/25/15——主角的 plot_weight 因此不够高，
     * 问「主角是谁」根本排不到他。
     *
     * 必须在关系成边**之前**做：并完之后关系两端要重写到代表名上，
     * 否则「太子 → 贾府」这条边会因为「太子」已经不存在而落空。
     */
    const aliasOf = await mergeAliases({
      graph, graphId, slug: ctx.slug, analyzer: deps.analyzer, known,
      concurrency: deps.llmConcurrency ?? 5,
      readChapterTexts: deps.readChapterTexts,
    });

    /* ── 关系抽取（归并之后）── */
    /*
     * 顺序是这次修的重点之一：关系抽取必须排在别名归并**之后**。
     *
     * 原来 `loadAssets` 在一进门就把关系抽完了——那时「朱慈烺 / 太子 / 殿下」
     * 还是三个 Entity，于是这三份碎片各自被问了一遍关系，抽完再把端点重写回
     * 代表名。等于按碎片化后的实体数计费，而长篇里碎片化率有 20~30%。
     * 归并先做，抽取就按真实人数走；顺带地，喂给模型的名单也不再有
     * 三个指向同一个人的名字互相干扰。
     */
    for (const alias of aliasOf.keys()) known.delete(alias);
    const survivors = assets.entities.filter((entity) => known.has(entity.name.trim()));
    const relations = deps.loadRelations
      ? await deps.loadRelations({
          slug: ctx.slug,
          entities: survivors,
          report: (done, total) => ctx.report(done, total),
          shouldStop: () => ctx.shouldStop(),
          onProgress: (message) => reportActivity(deps, message),
        })
      : assets.relations;

    incomingRelations = relations.map(raw => ({...raw,
      originalSource:raw.source, originalTarget:raw.target,
      source:aliasOf.get(raw.source) ?? raw.source, target:aliasOf.get(raw.target) ?? raw.target}));
    }
    await governBookRelations({graph,graphId,sourceRevision:deps.sourceRevision,
      relations:incomingRelations,extractionComplete:!resumeProfiling,shouldStop:()=>ctx.shouldStop(),
      ...(deps.index?.searchRelationLexicon ? {lexiconSearch:deps.index.searchRelationLexicon.bind(deps.index)} : {})});

    if (await ctx.shouldStop()) return;
    await syncBookVocabulary(graph,graphId);
    await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) SET g.extracted_at=datetime()`, {graphId});

    /* ── profiling：允许简明档案和原文未交代字段 ── */
    // 阶段先推过去，前端进度条要如实反映「实体已入库，正在生成档案」。
    await ctx.enterStage("profiling");

    /*
     * 档案不是一次性快照，是**随剧情累积出来的**。
     *
     * 第 3 章的朱慈和第 90 章的朱慈不是一个人：前者只是个南下的皇子，
     * 后者已经裂土封王。所以生成档案时要带上这个角色**实际出场的那些章**的
     * 剧情，而不是只给一个名字让模型凭空编——凭空编出来的档案对谁都像。
     *
     * 出场轨迹是纪事师逐章攒下来的（FEATURES 边）。这一步是那些边的第一个消费者。
     */
    /*
     * ── 重算剧情权重 ── 关系边已经落完，现在才算得出「影响力」。
     *
     * 放在这里而不是实体入库时：影响力要看关系结构（度、滞后），
     * 而关系是刚才那一步才落的。档案生成排在下面，用的就是这一版权重。
     */
    if (resumeProfiling && !await ctx.shouldStop()) {
      // The preceding projection durably saved relation observations, including legacy edges.
      // A completed book can repair spelling fragments without re-extracting chapters or relations.
      const repaired = await mergeAliases({ graph, graphId, slug: ctx.slug, analyzer: deps.analyzer,
        known: new Set(), spellingOnly: true, concurrency: deps.llmConcurrency ?? 5, onMerged: deps.onAliasMerged,
        readChapterTexts: deps.readChapterTexts });
      if (repaired.size) await governBookRelations({ graph, graphId, sourceRevision: deps.sourceRevision,
        relations: [], shouldStop: () => ctx.shouldStop(),
        ...(deps.index?.searchRelationLexicon ? { lexiconSearch: deps.index.searchRelationLexicon.bind(deps.index) } : {}) });
    }
    await rescorePlotWeights({ graph, graphId, slug: ctx.slug, sourceRevision:deps.sourceRevision });

    const withContext = await graph.executeRead<{
      name: string; nodeId?: string; type: string; count: unknown; first: unknown; summaries: string[]; chapters?: Array<{number: unknown; summary: string}>; profile?: Record<string, unknown>;
    }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
       OPTIONAL MATCH (c:Chapter {graph_id: $graphId})-[:FEATURES]->(e)
       WITH e, c ORDER BY c.number
       RETURN e.name AS name, elementId(e) AS nodeId, properties(e) AS profile, coalesce(e.type,'Character') AS type,
              count(c) AS count, min(c.number) AS first,
              collect(c.summary) AS summaries, collect({number:c.number, summary:c.summary}) AS chapters`,
      { graphId },
    );
    const num = (v: unknown): number =>
      typeof v === "object" && v ? (v as { toNumber(): number }).toNumber() : Number(v ?? 0);

    /*
     * 出场多的先生成。
     *
     * 一本 1440 章的书能抽出几百个实体，全部生成完整档案既贵又没必要——
     * 只露一面的路人不需要 14 字段。按出场次数排序，预算不够时先保主要角色，
     * 而不是按图谱返回的任意顺序砍。
     */
    const relationFacts=await graph.executeRead<{nodeId:string;facts:string[]}>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity)-[r]-(other:Entity {graph_id:$graphId})
       WHERE r.governance_version=$version AND r.source_revision=$sourceRevision
       WITH e,r,other ORDER BY r.kind,other.name
       RETURN elementId(e) AS nodeId,collect(DISTINCT startNode(r).name+' -['+r.kind+']-> '+endNode(r).name+'：'+coalesce(r.summary,'')) AS facts`,
      {graphId,sourceRevision:deps.sourceRevision,version:RELATION_GOVERNANCE_VERSION});
    const relationsById=new Map(relationFacts.map(row=>[row.nodeId,row.facts]));
    const ranked = withContext
      .map((r) => ({
        name: r.name, nodeId: r.nodeId, type: r.type, profile: r.profile ?? {},
        inputHash: createHash("sha256").update(JSON.stringify([deps.sourceRevision, r.summaries, num(r.count),...(relationsById.get(r.nodeId ?? "")?.length ? [relationsById.get(r.nodeId ?? "")] : [])])).digest("hex"),
        appearances: num(r.count),
        plotWeight: clampPlotWeight(num(r.profile?.plot_weight)) ?? 0,
        chapters: r.chapters ?? [],
        summaries: (r.summaries ?? []) as string[],
        firstChapter: num(r.first),
        context: profileContext(
          profileContext(typeof r.profile?.summary === "string" ? r.profile.summary : "",
            relationsById.get(r.nodeId ?? "") ?? [], 1500),
          r.summaries ?? [],
        ),
      }))
      .sort((a, b) => b.plotWeight - a.plotWeight || b.appearances - a.appearances);

    // Every entity has an archive. Only eligible core entities may request model analysis.
    const targeted = ranked;
    const isThin = (r: typeof ranked[number]) =>
      !canAnalyzeEntityProfile(r.plotWeight) || (r.appearances <= 3 && r.context.length <= 200);

    const reusable = (r: typeof ranked[number]) => r.profile.profile_input_hash === r.inputHash;
    const thin = targeted.filter(r => !reusable(r) && isThin(r));
    if (thin.length > 0) {
      console.log(
        `[拆书·设定师] ${ctx.slug}：${thin.length} 个未满足模型准入的实体从本地事实生成档案（不调模型），`
        + `${targeted.filter(r => !reusable(r) && !isThin(r)).length} 个走模型生成完整档案`,
      );
    }
    const pending = targeted.filter(r => !reusable(r) && !isThin(r));
    /*
     * 起点只算**复用**的那些（上次已生成、输入没变）。
     * thin 那批下面要走 persist，persist 自己会计数——把它们算进起点会重复计，
     * 实测打出过「2/1 份已保存档案」这种分子大于分母的日志。
     */
    let profiled = targeted.length - pending.length - thin.length;
    await ctx.report(profiled, targeted.length);
    const saved = new Set<string>();
    let streamed = false;
    let profileError = "";
    const persist = async (profile: AgentProfile | null, usage: WorkflowUsage): Promise<void> => {
      await ctx.reportUsage(usage);
      if (!profile) return;
      // 两批都认：模型生成的在 pending 里，派生的在 thin 里。
      const target = [...pending, ...thin]
        .find(r => (r.nodeId || r.name) === (profile.entityId || profile.name));
      if (!target) throw new Error(`档案没有对应的输入实体：${profile.name}`);
      const key = target.nodeId || target.name;
      if (saved.has(key)) return;
      let previousExtra:Record<string,unknown> = {};
      try { previousExtra=JSON.parse(String(target.profile.profile_extra ?? "{}")); } catch { /* legacy column absent */ }
      const mergedExtra={...previousExtra,...Object.fromEntries(Object.entries({...profile,plotWeight:target.plotWeight}).filter(([,value])=>value!==undefined && value!==null && value!==""))};
      await graph.executeWrite(
        withWritingKnowledge(`MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity {graph_id: $graphId})
         WHERE ($nodeId <> '' AND elementId(e)=$nodeId) OR ($nodeId='' AND e.name=$name)
         SET e.tier = $tier, e.agent_type = $type,
             e.persona = $persona, e.appearance = $appearance, e.bio = $bio,
             e.goal = $goal, e.conflict = $conflict, e.abilities = $abilities,
             e.relationships = $relationships, e.growth = $growth,
             e.plot_weight = $plotWeight, e.flow_tags = $flowTags,
             e.profile_input_hash = $inputHash, e.profile_extra = $profileExtra, e.profiled_at = datetime()`),
        {
          graphId, nodeId: target.nodeId || "", name: target.name, inputHash: target.inputHash,
          sourceRevision: deps.sourceRevision,
          knowledgeRows: knowledgeRows(graphId, deps.sourceRevision, profileKnowledge({...profile,plotWeight:target.plotWeight} as unknown as Record<string, unknown>, target.nodeId || target.name)),
          profileExtra: JSON.stringify(mergedExtra),
          tier: profile.tier ?? "minor", type: profile.type ?? "",
          persona: profile.persona || String(target.profile.persona ?? ""), appearance: profile.appearance || String(target.profile.appearance ?? ""),
          bio: profile.bio || String(target.profile.bio ?? ""), goal: profile.goal || String(target.profile.goal ?? ""), conflict: profile.conflict || String(target.profile.conflict ?? ""),
          abilities: profile.abilities || String(target.profile.abilities ?? ""), relationships: profile.relationships || String(target.profile.relationships ?? ""), growth: profile.growth || String(target.profile.growth ?? ""),
          plotWeight: target.plotWeight, flowTags: [...(profile.flowTags ?? [])],
        },
      );
      saved.add(key);
      profiled += 1;
      await ctx.report(profiled, targeted.length);
    };
    /*
     * 先把材料稀薄的那批派生掉 —— 不调模型，字段全部来自图谱里已有的数据。
     *
     * 只填**有依据**的字段：bio 用实体摘要，abilities/goal/conflict 这些
     * 需要归纳的一律留空——留空是诚实，编内容是污染。
     * tier 一律 minor：材料这么少的实体不可能是核心。
     */
    if (thin.length > 0 && !await ctx.shouldStop()) {
      // 检索沿用档案生成的 5 路并发；每小批读完后按序落盘，暂停可从已存档案接续。
      for (let offset = 0; offset < thin.length; offset += 5) {
        if (await ctx.shouldStop()) return;
        const profiles = await mapWithConcurrency(thin.slice(offset, offset + 5), 5, async r => {
          const summary = typeof r.profile.summary === "string" ? r.profile.summary.trim() : "";
          let evidence: Array<{chapter: number; text: string}> = [];
          try {
            const hits = await deps.index?.searchCollection?.(bookCollections(graphId).chapters, r.name, 8) ?? [];
            const current = new Map(r.chapters.map(ch => [`${graphId}:chapter:${num(ch.number)}`, {chapter:num(ch.number),text:ch.summary}]));
            evidence = hits.flatMap(hit => current.has(hit.id) ? [current.get(hit.id)!] : []);
          } catch (error) {
            console.warn(`[拆书·本地档案] ${r.name} 检索待补：${(error as Error).message}`);
          }
          return {
            entityId: r.nodeId || r.name,
            name: r.name,
            type: r.type,
            tier: "minor",
            // 有简介用简介；没有就取一条本书章节事实（带章号、截短）。原来会把喂模型的原始材料
            // （关系事实 + 全部章节摘要）整段写进来，档案顶部成了一大坨；章节与关系另有结构化展示。
            bio: summary || briefFact(evidence[0]
              ?? (r.chapters[0] ? { chapter: num(r.chapters[0].number), text: String(r.chapters[0].summary ?? "") } : undefined)
              ?? (r.summaries[0] ? { chapter: 0, text: r.summaries[0] } : undefined)),
            localEvidence: evidence,
            profileSource: evidence.length ? "local-rag" : "local-facts",
            persona: "",
            plotWeight: r.plotWeight,
          } as unknown as AgentProfile;
        });
        for (const profile of profiles) {
          if (await ctx.shouldStop()) return;
          await persist(profile, { tokens: 0, costUsd: 0 });
        }
      }
    }

    if (pending.length && !await ctx.shouldStop()) {
      try {
      const result = await deps.analyzer.agentProfiles({
        entities: pending.map(r => ({id: r.nodeId || r.name,name:r.name,type:r.type,summary:r.context,plotWeight:r.plotWeight})),
        shouldStop: () => ctx.shouldStop(),
        onResult: async (profile, usage) => { streamed = true; await persist(profile,usage); },
      });
      // 保留非流式端口兼容；真实运行端口每份返回即落库。
      if (!streamed) {
        await ctx.reportUsage(result.usage);
        for (const profile of result.profiles) await persist(profile,{tokens:0,costUsd:0});
      }
      } catch (error) {
        profileError = error instanceof Error ? error.message : String(error);
      }
    }
    if (await ctx.shouldStop()) return;
    /*
     * 内容没凑齐是 `partial`，不是 `pending`。
     *
     * 这两个状态原来是一个：只要有一份档案没生成出来就写 pending，而验收师
     * 那道硬门禁不接受 pending——200 份档案里 1 份模型质量不达标，整本书判失败。
     * 那份档案是可选增强，既不影响图谱完整性，也不影响问答，却能废掉几小时的拆解。
     *
     * 现在分开：`partial` = 这一关跑完了、已生成的都落了库，只是没凑齐
     * （硬门禁放行，软门禁照报）；`pending` 只留给**同步/落库真的失败**
     * （见下面 syncExpertTeam 的 catch），那种重试才有意义。
     */

    await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId})
      SET g.experts_state=$status, g.experts_stored=$stored, g.experts_total=$total, g.experts_error=$error`,
      {graphId,status:profiled === targeted.length && !profileError ? "ready" : "partial",stored:profiled,total:targeted.length,error:profileError});
    try { await deps.syncExpertTeam?.(); } catch (error) {
      await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) SET g.experts_state='pending', g.experts_error=$error`,
        {graphId,error:error instanceof Error ? error.message : String(error)});
    }
    // 档案入索引：14 个字段拼成可检索文本。问「谁擅长权谋」这类问题靠它召回——
    // 图谱结构查询答不了「擅长」这种模糊条件。
    const profiledRows = await graph.executeRead<Record<string, unknown>>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
       WHERE e.profiled_at IS NOT NULL
       RETURN coalesce(e.agent_uid,e.entity_uid,elementId(e)) AS identity, e.name AS name, coalesce(e.type,'') AS type, coalesce(e.tier,'') AS tier,
              coalesce(e.summary,'') AS summary, coalesce(e.persona,'') AS persona,
              coalesce(e.goal,'') AS goal, coalesce(e.conflict,'') AS conflict,
              coalesce(e.abilities,'') AS abilities, coalesce(e.growth,'') AS growth,
              coalesce(e.relationships,'') AS relationships, coalesce(e.type_label,'') AS typeLabel,
              coalesce(e.aliases,[]) AS aliases`,
      { graphId },
    );
    await indexSafely(deps.index, bookCollections(graphId).agents, profiledRows.map((row) => {
      const get = (k: string): string => typeof row[k] === "string" ? row[k] as string : "";
      const aliases = Array.isArray(row.aliases) ? (row.aliases as unknown[]).filter((a): a is string => typeof a === "string") : [];
      return {
        id: `${graphId}:agent:${get("identity") || get("name")}`,
        title: get("name"),
        text: [
          `${get("name")}（${get("type")}·${get("tier")}）`,
          get("typeLabel") && `原始设定分类：${get("typeLabel")}`,
          aliases.length > 0 && `别名：${aliases.join("、")}`,
          get("summary"), get("persona") && `性格：${get("persona")}`,
          get("goal") && `目标：${get("goal")}`,
          get("conflict") && `冲突：${get("conflict")}`,
          get("abilities") && `能力：${get("abilities")}`,
          get("relationships") && `关系：${get("relationships")}`,
          get("growth") && `成长：${get("growth")}`,
        ].filter(Boolean).join("\n"),
        assetType: "agent-card",
        summary: get("summary") || get("persona"),
      };
    }), ctx.slug);

    console.log(
      `[拆书·设定师] ${ctx.slug}：${profiled}/${targeted.length} 份已保存档案（主要角色 ${profiledRows.filter(row => row.tier === "major").length} 位）`,
    );
  };
}

/* ══════════════════════════ 入库师 ══════════════════════════ */

/**
 * 把母本存进对象存储 —— 这一关**要真的上传**，不只是核对。
 *
 * 之前这里写成了只读核对，理由是「母本 Stage 0 之后只读」。那个理由是错的：
 * 对一本还没进过对象存储的书，"只读核对"永远等不到 manifest，门禁必然不过。
 * 实测就是这样——《红楼抄家后》起拆书，第一关直接报「manifest.json 缺失」，
 * 因为从来没有人把它传上去。
 *
 * `masters.ts` 里入库师的产出写得很清楚：`{slug}/{sourceRevision}/chapters/*.md`
 * 与 `manifest.json（含逐章 sha256）`。实现要对得上声明。
 *
 * 幂等靠 sourceRevision：它是全文指纹，同一版原文重传落在同一个前缀，
 * 换版本进新前缀，绝不覆盖旧版本。所以重跑安全。
 */
export function archivistHandler(deps: MasterHandlerDeps): MasterHandler {
  return async (ctx: MasterContext): Promise<void> => {
    const index = await deps.loadIndex(ctx.slug);
    if (index.chapters.length === 0) {
      throw new Error("索引里一章都没有：母本没入库，或切分失败");
    }

    if (!deps.uploadSource) {
      throw new Error("没有配置对象存储上传端口，母本无处可存");
    }

    const total = index.chapters.length;
    const chapters = await deps.readChapters(ctx.slug);
    if (chapters.length !== total) {
      throw new Error(`索引说有 ${total} 章，实际只读到 ${chapters.length} 章正文`);
    }

    const result = await deps.uploadSource({
      slug: ctx.slug,
      sourceRevision: deps.sourceRevision,
      chapters,
    });
    if (!result) {
      // 不允许在对象存储未配置时静默降级——磁盘删掉后必须能从对象存储重建。
      throw new Error("对象存储未配置：拒绝在没有母本备份的情况下继续拆书");
    }

    await ctx.report(total, total);
  };
}

/* ══════════════════════════ 测绘师 ══════════════════════════ */

/**
 * 量骨架：章号连续、无重复无空洞；卷结构识别不到要**显式声明**。
 *
 * 全部确定性校验，零模型调用。识别不到卷结构不是错误（很多网文就没有卷），
 * 但必须如实说出来——静默退化成「1 卷盖全书」会让后面的卷骨架对不上数，
 * 而那时候已经很难看出是这一关的问题了。
 */
export function cartographerHandler(deps: MasterHandlerDeps): MasterHandler {
  return async (ctx: MasterContext): Promise<void> => {
    const index = await deps.loadIndex(ctx.slug);
    const numbers = index.chapters.map((c) => c.number).sort((a, b) => a - b);

    const dupes = numbers.filter((n, i) => i > 0 && n === numbers[i - 1]);
    if (dupes.length > 0) {
      throw new Error(`章号重复：${[...new Set(dupes)].slice(0, 5).join("、")}`);
    }
    for (let i = 1; i < numbers.length; i += 1) {
      if (numbers[i]! !== numbers[i - 1]! + 1) {
        throw new Error(`章号不连续：${numbers[i - 1]} 之后是 ${numbers[i]}，中间有空洞`);
      }
    }
    if (index.volumes.length === 0) {
      // 软门禁的判据。不抛——没有卷结构是合法的，但要留痕。
      console.warn(`[拆书·测绘师] ${ctx.slug}：未识别到显式卷结构，按 ${numbers.length} 章单卷处理`);
    }
    await ctx.report(numbers.length, numbers.length);
  };
}

/* ══════════════════════════ 纪事师 ══════════════════════════ */

/**
 * 逐章出章纲，并**立刻写回 Chapter 节点**。
 *
 * 「立刻」是这一关的要点：每批跑完就落库并回读，不攒到最后。
 * 攒到最后的代价实测过——1440 章跑几小时，最后发现一张章卡都没进库，
 * 而中间每一步都「成功」了。
 *
 * 按 token 预算分批而不是固定章数是理想做法；这里先按固定批大小切，
 * 章长差异极大时可以调 `chapterBatchSize`。
 */

/*
 * 瞬时类批失败才值得立即补一枪（网络/限流/服务端抖动/超时）；输出超限与结构
 * 不合规属于确定性问题——analyzer 内的二分自愈已经尽力，重试同样失败，直接跳过。
 */
const TRANSIENT_BATCH_ERROR = /timeout|timed?[\s-]*out|econn|socket|network|fetch\s*failed|aborted?|429|rate[\s-]*limit|5\d{2}|限流|超时|网络|稍后重试/iu;

/**
 * 拆不出的章分两种登记（老板裁决 2026-10-20）：
 *   retryable  模型/渠道一侧的失败——批失败、空回、空摘要、批次不满额留下的悬空章。
 *              换成单章再拆一次往往就过，所以收尾补偿与页面「补拆」都只认它。
 *   permanent  原文本身没有内容——防盗章占位、请假条、广告页。再发模型也是白花钱，
 *              预判出来直接登记，不进补拆名单。
 * 老数据只有 card_unavailable 没有 kind，一律按 retryable 对待。
 */
export type ChapterUnavailableKind = "retryable" | "permanent";

/**
 * 补拆只用得到师傅依赖里的这几项。收窄成 Pick 是为了让页面「补拆」那条独立任务
 * 不必伪造 publish / loadAssets 这些与补章无关的端口；纪事师传整份 deps 照样兼容。
 */
export type ChapterRepairDeps = Pick<MasterHandlerDeps,
  "graph" | "graphId" | "analyzer" | "index" | "readChapterTexts" | "sourceRevision" | "llmConcurrency" | "onActivity">;

/** 以实际提交的章节发开始节点；主循环、已有重试和补拆共用。 */
function analyzeChapterCards(deps: ChapterRepairDeps, chapters: readonly IndexChapter[]): Promise<ReadonlyArray<ChapterCard>> {
  const chapterNumbers = chapters.map(chapter => chapter.number);
  deps.onActivity?.(`开始分析第 ${chapterNumbers.join("、")} 章`, true, { kind: "chapter.analysis.started", chapterNumbers });
  return deps.analyzer.chapterCards({ chapterNodeIds: chapters.map(chapter => chapter.id) });
}

/** 原文少于这么多字就按「无实质内容」登记（防盗占位常见几十字）。 */
const PLACEHOLDER_MIN_CHARS = Math.max(0, Number(process.env.SKOOB_DECONSTRUCT_MIN_CHAPTER_CHARS ?? 300) || 300);
/** 开头命中这些词、且全文不长于 PLACEHOLDER_MAX_CHARS 的章按占位章登记。 */
const PLACEHOLDER_KEYWORDS = (process.env.SKOOB_DECONSTRUCT_PLACEHOLDER_KEYWORDS ?? "防盗,请假,广告,更新说明,上架感言,停更,断更")
  .split(",").map((s) => s.trim()).filter(Boolean);
const PLACEHOLDER_MAX_CHARS = Math.max(PLACEHOLDER_MIN_CHARS, Number(process.env.SKOOB_DECONSTRUCT_PLACEHOLDER_MAX_CHARS ?? 1500) || 1500);

/** 原文是否属于「拆不出内容」的占位章；是就返回登记原因，否则 null。 */
function classifyPlaceholderChapter(text: string): string | null {
  const body = text.replace(/\s+/g, "");
  if (body.length < PLACEHOLDER_MIN_CHARS) return `原文仅 ${body.length} 字，无实质内容`;
  if (body.length <= PLACEHOLDER_MAX_CHARS) {
    const head = body.slice(0, 200);
    const hit = PLACEHOLDER_KEYWORDS.find((word) => head.includes(word));
    if (hit) return `原文疑为占位章（开头命中「${hit}」，共 ${body.length} 字）`;
  }
  return null;
}

async function markChaptersUnavailable(
  deps: ChapterRepairDeps, numbers: ReadonlyArray<number>, reason: string, kind: ChapterUnavailableKind,
): Promise<void> {
  if (!numbers.length) return;
  await deps.graph.executeWrite(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter)
     WHERE c.number IN $numbers
     SET c.card_unavailable = true, c.card_unavailable_reason = $reason, c.card_unavailable_kind = $kind`,
    { graphId: deps.graphId, numbers: [...numbers], reason: reason.slice(0, 300), kind });
}

/**
 * 一张章卡落库：章卡字段 → 出场实体当场 MERGE 并连到本章 → 最后才标 card_complete。
 * 纪事师主循环与补拆共用这一条路径，落库形状只有一处定义。
 */
async function persistChapterCard(
  deps: ChapterRepairDeps, identities: Map<string, string | null>, card: ChapterCard,
): Promise<void> {
  const { graph, graphId } = deps;
  /*
   * SET 子句与参数由字段登记表生成（card-contract.ts）——
   * 这里曾是「掐料」四发生点之一：手抄参数清单，登记表加字段这里就漏。
   * 现在加字段只改登记表，这里自动跟上。
   */
  const persistence = chapterCardPersistence("c");
  await graph.executeWrite(
    withWritingKnowledge(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter {graph_id: $graphId, number: $number})
     SET ${persistence.setClause}, c.card_at = datetime(), c.card_complete = false,
          c.card_unavailable = false, c.card_unavailable_reason = null, c.card_unavailable_kind = null`),
    {
      graphId, number: card.chapterNumber, sourceRevision: deps.sourceRevision,
      knowledgeRows: knowledgeRows(graphId, deps.sourceRevision, chapterKnowledge(card)),
      ...persistence.params(card as unknown as Record<string, unknown>),
    },
  );

  /*
   * 出场实体**当场入库**并连到本章。
   *
   * 这是「逐章累积」的落点：以前实体等全书读完才统一抽，于是
   * 「第 3 章谁登场」这个信息从来没被记录过。现在每章拆完就 MERGE，
   * 角色的出场轨迹自然长出来——档案进化要的正是这条轨迹。
   *
   * 这里只建节点与出场边，**不生成档案**：档案是设定师的活，
   * 而且要等循环收口时拿着完整剧情去演进，现在生成的必然是残片。
   */
  for (const who of card.appearances ?? []) {
    if (!who.name?.trim()) continue;
    const name = who.name.trim();
    if (identities.has(name) && identities.get(name) === null) throw new Error(`出场实体同名，需要稳定 ID 消歧：${name}`);
    const entityUid = identities.get(name) ?? randomUUID();
    identities.set(name, entityUid);
    await graph.executeWrite(
      `MATCH (g:Graph {graph_id: $graphId})
       MERGE (e:Entity {graph_id: $graphId, entity_uid: $entityUid})
         ON CREATE SET e.name = $name, e.type = $type, e.first_chapter = $number, e.plot_weight = 0
       SET e.appearance_count = coalesce(e.appearance_count, 0) + 1,
           e.type_label = CASE WHEN $typeLabel <> '' THEN $typeLabel ELSE coalesce(e.type_label,'') END
       MERGE (g)-[:HAS_ENTITY]->(e)
       WITH e
       MATCH (c:Chapter {graph_id: $graphId, number: $number})
       MERGE (c)-[:FEATURES]->(e)`,
      { graphId, name, entityUid, type: who.type, typeLabel: who.typeLabel ?? "", number: card.chapterNumber },
    );
  }
  // 在章卡和实体都成功保存后标记，写入失败的章节不会被续跑跳过。
  await graph.executeWrite(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter {number:$number})
     SET c.card_complete = true`, { graphId, number: card.chapterNumber },
  );
  deps.onActivity?.(`第 ${card.chapterNumber} 章章纲已保存`, true, { kind: "chapter.saved", chapterNumbers: [card.chapterNumber] });
}

/** 已落库的一批章纲并入骨架草稿（脉络师的可读材料）。 */
async function writeChapterDraft(deps: ChapterRepairDeps, cards: ReadonlyArray<ChapterCard>): Promise<void> {
  if (!cards.length) return;
  const { graph, graphId } = deps;
  const first = cards[0]!.chapterNumber, last = cards.at(-1)!.chapterNumber;
  await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId})
    MERGE (d:OutlineDraft {graph_id:$graphId, draft_id:$id})
    SET d.title=$title, d.summary=$summary, d.chapter_start=$start, d.chapter_end=$end, d.kind='章纲材料', d.current=true
    MERGE (g)-[:HAS_OUTLINE_DRAFT]->(d)`, { graphId, id:`chapters-${first}-${last}`, start:first, end:last,
      title:`第 ${first}—${last} 章 · 已读剧情`, summary:cards.map(c => `第 ${c.chapterNumber} 章：${c.summary}`).join("\n") });
}

/**
 * 产出即入索引：章纲 **+ 正文** 同块。
 *
 * 摘要是压缩过的，一章三千字压成两句话，漏掉的细节在原文里——用户问到摘要
 * 没提的东西就召回不到，"小说知识库"实际上是"摘要库"。摘要给语义骨架，
 * 正文给细节和可溯源的原话。取不到正文就只索引摘要，不拦拆书。
 */
async function indexChapterCards(deps: ChapterRepairDeps, slug: string, cards: ReadonlyArray<ChapterCard>, deferEmbeddings = false): Promise<void> {
  if (!cards.length) return;
  const bodies = await deps.readChapterTexts?.(slug, cards.map((c) => c.chapterNumber))
    .catch((error: unknown) => {
      console.warn(`[拆书·索引] ${slug} 取正文失败，本批只索引章纲：${(error as Error).message}`);
      return undefined;
    });
  await indexSafely(deps.index, bookCollections(deps.graphId).chapters, cards.map((card) => ({
    id: `${deps.graphId}:chapter:${card.chapterNumber}`,
    title: `第${card.chapterNumber}章`,
    text: [
      card.summary,
      card.events?.length ? `事件：${card.events.join("；")}` : "",
      card.hooks?.length ? `章末钩子（${card.hookType}）：${card.hooks.join("；")}` : "",
      card.appearances?.length ? `出场：${card.appearances.map((a) => a.name).join("、")}` : "",
      bodies?.get(card.chapterNumber) ? `正文：\n${bodies.get(card.chapterNumber)}` : "",
    ].filter(Boolean).join("\n"),
    assetType: "chapter-card",
    summary: card.summary,
    chapterNumber: card.chapterNumber,
  })), slug, deferEmbeddings ? { deferEmbeddings: true } : undefined);
}

export interface ChapterRepairPlan {
  /** 可补拆的章：模型侧失败（含本次对账新标记的悬空章）。 */
  readonly retryable: ReadonlyArray<IndexChapter>;
  /** 原文无实质内容、不发模型的章（含本次新预判出来的）。 */
  readonly permanent: ReadonlyArray<{ readonly chapter: number; readonly reason: string }>;
  /** 本次对账新补标记的悬空章——批次不满额时既无摘要也无标记的那些。 */
  readonly hangingMarked: ReadonlyArray<number>;
}

/**
 * 对账：范围内每一章要么有摘要，要么带着标记。
 *
 * 悬空章（批次要 10 张只回 8 张，缺的 2 章此前只有一行 console.warn）补上
 * retryable 标记；没有摘要也没标成 permanent 的章读一次原文做占位章预判，
 * 命中就登记 permanent。返回还能补拆的章。
 */
export async function reconcileUnavailableChapters(input: {
  readonly deps: ChapterRepairDeps;
  readonly slug: string;
  readonly index: DeconstructionIndex;
}): Promise<ChapterRepairPlan> {
  const { deps, slug, index } = input;
  const toNumber = (v: unknown): number =>
    typeof v === "object" && v ? (v as { toNumber(): number }).toNumber() : Number(v);
  const rows = await deps.graph.executeRead<{ chapterNumber: unknown; hasSummary: unknown; unavailable: unknown; kind: unknown; reason: unknown }>(
    `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
     RETURN c.number AS chapterNumber,
            (c.summary IS NOT NULL AND c.summary <> '') AS hasSummary,
            coalesce(c.card_unavailable, false) AS unavailable,
            c.card_unavailable_kind AS kind,
            c.card_unavailable_reason AS reason`,
    { graphId: deps.graphId },
  );
  const state = new Map(rows.map((r) => [toNumber(r.chapterNumber), {
    hasSummary: r.hasSummary === true, unavailable: r.unavailable === true,
    kind: typeof r.kind === "string" ? r.kind : null, reason: typeof r.reason === "string" ? r.reason : "",
  }]));

  const hanging: number[] = [];
  const candidates: IndexChapter[] = [];
  const permanent: Array<{ chapter: number; reason: string }> = [];
  for (const chapter of index.chapters) {
    const s = state.get(chapter.number);
    if (s?.hasSummary) continue;
    if (!s?.unavailable) { hanging.push(chapter.number); candidates.push(chapter); continue; }
    if (s.kind === "permanent") { permanent.push({ chapter: chapter.number, reason: s.reason }); continue; }
    candidates.push(chapter);
  }
  if (hanging.length) {
    await markChaptersUnavailable(deps, hanging, "批次不满额未返回这一章", "retryable");
    console.warn(`[拆书·对账] ${slug}：${hanging.length} 章既无章纲也无标记（批次不满额），已补标记：${hanging.join("、")}`);
  }

  const texts = deps.readChapterTexts && candidates.length
    ? await deps.readChapterTexts(slug, candidates.map((c) => c.number)).catch(() => undefined)
    : undefined;
  const retryable: IndexChapter[] = [];
  for (const chapter of candidates) {
    const text = texts?.get(chapter.number);
    const reason = text === undefined ? null : classifyPlaceholderChapter(text);
    if (!reason) { retryable.push(chapter); continue; }
    await markChaptersUnavailable(deps, [chapter.number], reason, "permanent");
    permanent.push({ chapter: chapter.number, reason });
  }
  return { retryable, permanent, hangingMarked: hanging };
}

export interface ChapterRepairOutcome {
  readonly repaired: ReadonlyArray<number>;
  readonly failed: ReadonlyArray<{ readonly chapter: number; readonly reason: string }>;
}

/**
 * 逐章补拆**一轮**。批大小固定 1——批内连坐是主循环漏章的主因，单章请求把它消掉。
 * 成功走与主循环同一条落库路径（自动清掉 unavailable 标记）；失败保留 retryable
 * 标记并把原因写明，页面上的「补拆」按钮能再来一次。不循环、不升级重试。
 */
export async function repairUnavailableChapters(input: {
  readonly deps: ChapterRepairDeps;
  readonly slug: string;
  readonly chapters: ReadonlyArray<IndexChapter>;
  readonly identities?: Map<string, string | null>;
  readonly shouldStop?: () => Promise<boolean>;
  readonly onProgress?: (done: number, total: number) => Promise<void>;
}): Promise<ChapterRepairOutcome> {
  const { deps, slug } = input;
  const identities = input.identities ?? await readEntityIdentities(deps.graph, deps.graphId);
  const concurrency = Math.max(1, deps.llmConcurrency ?? 5);
  const repaired: number[] = [];
  const failed: Array<{ chapter: number; reason: string }> = [];
  const queue = [...input.chapters];
  for (let i = 0; i < queue.length; i += concurrency) {
    if (await input.shouldStop?.()) break;
    const group = queue.slice(i, i + concurrency);
    const settled = await Promise.allSettled(group.map(chapter => analyzeChapterCards(deps, [chapter])));
    const saved: ChapterCard[] = [];
    let accountFailure: { error: unknown } | undefined;
    for (const [slot, chapter] of group.entries()) {
      const outcome = settled[slot]!;
      if (outcome.status === "rejected") {
        if (isTianwangAnalysisAccountError(outcome.reason)) {
          accountFailure ??= { error: outcome.reason };
          continue;
        }
        const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        await markChaptersUnavailable(deps, [chapter.number], `单章补拆仍失败：${reason}`, "retryable");
        failed.push({ chapter: chapter.number, reason });
        continue;
      }
      const card = outcome.value.find((c) => c.chapterNumber === chapter.number) ?? outcome.value[0];
      if (!card?.summary?.trim()) {
        await markChaptersUnavailable(deps, [chapter.number], "单章补拆仍失败：章纲摘要是空的", "retryable");
        failed.push({ chapter: chapter.number, reason: "章纲摘要是空的" });
        continue;
      }
      // 单章请求里只能是这一章；模型把章号写错就按请求的章号规范化，不能落到别的节点上。
      const fixed = card.chapterNumber === chapter.number ? card : { ...card, chapterNumber: chapter.number };
      await persistChapterCard(deps, identities, fixed);
      saved.push(fixed);
      repaired.push(chapter.number);
    }
    for (const card of saved) await writeChapterDraft(deps, [card]);
    await indexChapterCards(deps, slug, saved, await input.shouldStop?.());
    await input.onProgress?.(repaired.length + failed.length, queue.length);
    if (accountFailure) throw accountFailure.error;
  }
  if (repaired.length) console.log(`[拆书·补拆] ${slug}：补回 ${repaired.length} 章：${repaired.join("、")}`);
  if (failed.length) console.error(`[拆书·补拆] ${slug}：${failed.length} 章单章补拆仍失败：${failed.map((f) => `第${f.chapter}章`).join("、")}`);
  return { repaired, failed };
}

export function chroniclerHandler(deps: MasterHandlerDeps): MasterHandler {
  return async (ctx: MasterContext): Promise<void> => {
    const { graph, graphId } = deps;
    const identities = await readEntityIdentities(graph,graphId);
    const index = await (deps.loadAnalysisIndex ?? deps.loadIndex)(ctx.slug);
    const size = Math.max(1, deps.chapterBatchSize ?? 10);
    const concurrency = Math.max(1, deps.llmConcurrency ?? 5);
    const total = index.chapters.length;

    // 已完成写入的章直接复用；空实体/空钩子也是有效提取结果。
    // 老数据没有完成标记时，仍沿用摘要、实体和钩子齐全的兼容判据。
    const doneRows = await graph.executeRead<{ number: unknown }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
       WHERE c.summary IS NOT NULL AND c.summary <> ''
         AND (c.card_complete = true OR (c.card_complete IS NULL AND c.hooks IS NOT NULL AND size(c.hooks) > 0
         AND (c)-[:FEATURES]->(:Entity)))
       RETURN c.number AS number`,
      { graphId },
    );
    const already = new Set(doneRows.map((r) => Number(
      typeof r.number === "object" && r.number
        ? (r.number as { toNumber(): number }).toNumber()
        : r.number,
    )));
    let done = already.size;
    if (done > 0) {
      console.log(`[拆书·纪事师] ${ctx.slug}：已有 ${done}/${total} 章章纲，只补缺的`);
      await ctx.report(done, total);
    }
    const pending = index.chapters.filter((c) => !already.has(c.number));

    /*
     * 批次优先用 runtime 按 **token 预算** 算好的切分；没传才回退到固定章数。
     *
     * 固定 10 章一批在章长不均的书上必然超窗：网文的章长能差十倍，长章批
     * 撞上 `finishReason=length` 后走二分重试，同一批原文被重复发送 2~3 次。
     * 《神秘复苏》1605 章理论 161 批、实际 346 次计费请求，差的就是这一层。
     */
    const byNumber = new Map(pending.map((c) => [c.number, c]));
    const planned = deps.chapterBatches
      ?.map((numbers) => numbers.map((n) => byNumber.get(n)).filter((c): c is IndexChapter => Boolean(c)))
      .filter((batch) => batch.length > 0);
    const batches: IndexChapter[][] = planned?.length
      ? planned.map((batch) => [...batch])
      : Array.from({ length: Math.ceil(pending.length / size) },
        (_, i) => pending.slice(i * size, i * size + size));

    /*
     * 跳过与标记（老板裁决 2026-10-14：失败分析后能跳过就跳过，别连累整本书）：
     * 批重试尽仍失败 → 图上登记 card_unavailable + 原因（软门禁曝光、硬门禁容忍），
     * 续跑只补这些章，单章"再拆一次"走既有 resume。跳过头太多 = 模型/渠道整体失效，照旧判失败。
     */
    const skipped: { chapter: number; reason: string }[] = [];
    const maxSkips = Math.max(2, Math.ceil(total * 0.2));
    const failureVerdicts = new Map<string, { verdict: "transient" | "deterministic"; rootCause: string; advice: string }>();
    /** 异常分析智能体：模型定位根因；按错误消息缓存，同一类失败至多分析一次。分析器缺席回退正则分类。 */
    const diagnoseBatchFailure = async (reason: string) => {
      const cached = failureVerdicts.get(reason);
      if (cached) return cached;
      const fallback = {
        verdict: TRANSIENT_BATCH_ERROR.test(reason) ? ("transient" as const) : ("deterministic" as const),
        rootCause: reason, advice: "",
      };
      const analysis = (await deps.analyzer.analyzeFailure?.({
        stage: "chronicler",
        error: reason.slice(0, 600),
        attempted: "批内二分自愈（章数/证据/摘要逐级减半）",
      }).catch(error => {
        if (isTianwangAnalysisAccountError(error)) throw error;
        return undefined;
      })) ?? fallback;
      failureVerdicts.set(reason, analysis);
      return analysis;
    };
    const markUnavailable = async (numbers: number[], failure: unknown) => {
      if (!numbers.length) return;
      const reason = (failure instanceof Error ? failure.message : String(failure)).slice(0, 300);
      // 主循环里的失败都是模型/渠道一侧的，先按 retryable 登记；收尾对账再把原文无内容的改成 permanent。
      await markChaptersUnavailable(deps, numbers, reason, "retryable");
      for (const chapter of numbers) skipped.push({ chapter, reason });
      console.error(`[拆书·纪事师] ${ctx.slug}：第 ${numbers[0]}-${numbers.at(-1)} 章（${numbers.length} 章）重试后仍失败，已跳过并标记——${reason}`);
    };
    const skipBatch = async (batch: IndexChapter[], failure: unknown) =>
      markUnavailable(batch.map((c) => c.number), failure);


    /*
     * 并发拉取、串行落库。
     *
     * 原来是一个串行 for：1605 章跑了七个小时，而瓶颈全程是在等网络——
     * 每一批之间没有任何依赖。现在一次放 `concurrency` 批出去，
     * 拿回来仍按原顺序逐批写库：实体身份分配（identities）、进度计数、
     * 每批的回读断言都还是单线程语义，不必考虑竞态。
     */
    for (let group = 0; group < batches.length; group += concurrency) {
      // 每组之前查一次暂停：拆 1440 章要几十分钟，不查的话「暂停」
      // 得等这一整关跑完才生效，那就不叫暂停了。
      if (await ctx.shouldStop()) {
        console.log(`[拆书·纪事师] ${ctx.slug}：收到暂停，停在 ${done}/${total}`);
        return;
      }
      const inFlight = batches.slice(group, group + concurrency);
      await reportActivity(deps,
        `正在并发拆解 ${inFlight.length} 批共 ${inFlight.reduce((n, b) => n + b.length, 0)} 章；`
        + `已保存 ${done}/${total} 章章纲`);
      /*
       * 并发拿，但**不能因为一批失败就丢掉同组已经拿到的**。
       *
       * 这一关最贵的就是读原文；一组四批里第四批超时，前三批的章纲已经生成
       * 并且花过钱了，直接连坐等于下次续跑重买一遍。所以用 allSettled：
       * 成功的按序落库，整组保存完再抛第一个失败；续跑只补未完成章节。
       */
      const settled = await Promise.allSettled(inFlight.map(batch => analyzeChapterCards(deps, batch)));
      const rejectedByAccount = settled.find(outcome => outcome.status === "rejected" && isTianwangAnalysisAccountError(outcome.reason));
      let accountFailure = rejectedByAccount?.status === "rejected" ? { error: rejectedByAccount.reason } : undefined;

      for (const [slot, batch] of inFlight.entries()) {
        let outcome = settled[slot]!;
        const start = batches.slice(0, group + slot).reduce((n, b) => n + b.length, 0);

        /*
         * 批失败的两条路（老板裁决 2026-10-14）：
         *   瞬时故障（网络/限流/5xx/超时）→ 立即补一枪，修好了走下方共同落库，仍败才跳过；
         *   确定性失败（输出超限/结构不合规——二分自愈已在 analyzer 内尽力）→ 重试没有意义，直接跳过。
         * 跳过 = 图上登记 card_unavailable + 原因，**不连累整本书**；
         * 硬门禁按"已处理"容忍、软门禁把名单报出来，续跑会自动重试这些章。
         * 跳过头太多（>20%）说明是模型/渠道整体失效，不是零星坏章——照旧判失败。
         */
        if (outcome.status === "rejected") {
          // This entire group has already settled. Save its successful cards before reporting the account error.
          if (accountFailure) continue;
          const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
          let diagnosis: Awaited<ReturnType<typeof diagnoseBatchFailure>>;
          try {
            diagnosis = await diagnoseBatchFailure(reason);
          } catch (error) {
            accountFailure = { error };
            continue;
          }
          let failure: unknown = outcome.reason;
          if (diagnosis.verdict === "transient") {
            const retried = await Promise.allSettled([analyzeChapterCards(deps, batch)]).then((r) => r[0]);
            if (retried.status === "fulfilled") outcome = retried;
            else failure = retried.reason;
          }
          if (outcome.status === "rejected") {
            if (isTianwangAnalysisAccountError(failure)) {
              accountFailure = { error: failure };
              continue;
            }
            const advice = diagnosis.advice ? `；处理建议：${diagnosis.advice}` : "";
            await skipBatch(batch, new Error(`${diagnosis.rootCause || reason}${advice}（原始错误：${reason.slice(0, 200)}）`));
            continue;
          }
        }
        const cards = outcome.value;

        /*
         * 不满额：**告警放行**，不再整批抛。
         *
         * 「不许静默少写」这条底线没有变，但守它的不是这个 throw——是
         * 100% 覆盖的硬门禁 + 续跑只补缺。整批抛的代价实测过：一张坏卡
         * 连累九张好卡全部重做。0 张按批失败走跳过/重试，不再直接判死。
         */
        if (cards.length === 0) {
          await skipBatch(batch, new Error(`第 ${start + 1}-${start + batch.length} 章这一批一张章卡都没回来`));
          continue;
        }
        if (cards.length !== batch.length) {
          console.warn(
            `[拆书·纪事师] ${ctx.slug}：第 ${start + 1}-${start + batch.length} 章`
            + `要 ${batch.length} 张只到 ${cards.length} 张，缺的由重试补——好卡先落库`,
          );
        }

        const savedCards: Array<typeof cards[number]> = [];
        for (const card of cards) {
          if (!card.summary?.trim()) {
            // 一张坏卡不再连坐整批（旧实现直接抛，九张好卡全部重做）：标记跳过，续跑补。
            await markUnavailable([card.chapterNumber], "章纲摘要是空的");
            continue;
          }
          savedCards.push(card);
          await persistChapterCard(deps, identities, card);
        }

        done += savedCards.length;
        await ctx.report(done, total);
        if (savedCards.length) {
          const first = savedCards[0]!.chapterNumber, last = savedCards.at(-1)!.chapterNumber;
          await writeChapterDraft(deps, savedCards);
          await reportActivity(deps, `已保存 ${done}/${total} 章章纲；第 ${first}—${last} 章剧情已加入骨架草稿`);
        }

        // 产出即入索引：这一批的章纲立刻可被语义检索到。
        // 逐批写而不是攒到最后——1440 章要跑几小时，最后一步失败等于全白跑。
        // 暂停仍保存同组结果和检索块；只延后向量计算，由既有索引恢复补齐。
        await indexChapterCards(deps, ctx.slug, savedCards, await ctx.shouldStop());

        // 每批回读校验，不攒到最后。
        const [{ n: landed }] = await graph.executeRead<{ n: number }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
           WHERE c.summary IS NOT NULL AND c.summary <> '' RETURN count(c) AS n`,
          { graphId },
        );
        if (Number(landed) < done) {
          console.error(`[DEBUG-readback] done=${done} landed=${landed} savedCards=${savedCards.length} batch=[${batch.map(c=>c.number)}]`);
          throw new Error(`已出 ${done} 章章纲，回读只有 ${landed} 章落库——写库没成功`);
        }
      }
      if (accountFailure) throw accountFailure.error;
      // 跳过头太多 = 模型/渠道整体失效，不是零星坏章——如实判失败，不硬凑"已完成"。
      if (skipped.length > maxSkips) {
        throw new Error(`纪事师跳过的章超过预算（${skipped.length} > ${maxSkips}）：模型或渠道整体失效。首个原因：${skipped[0]?.reason}`);
      }
    }
    /*
     * 收尾补偿（老板裁决 2026-10-20）：主循环里跳过的章不能就这么放过去。
     * 先对账——批次不满额留下的悬空章补上标记、原文本身没内容的（防盗章/请假条）
     * 登记为 permanent 不发模型——再对可补拆的章逐章补拆**一轮**。批大小 1 消除
     * 批内连坐；仍失败的保留 retryable 标记，页面上的「补拆」按钮能再试。
     * 只跑这一轮，不循环。补回来的章纲紧接着就被脉络师读到，循环与大纲不另花钱。
     */
    if (await ctx.shouldStop()) {
      console.log(`[拆书·纪事师] ${ctx.slug}：收到暂停，停在 ${done}/${total}（收尾补偿未跑）`);
      return;
    }
    const plan = await reconcileUnavailableChapters({ deps, slug: ctx.slug, index });
    let repair: ChapterRepairOutcome = { repaired: [], failed: [] };
    if (plan.retryable.length) {
      await reportActivity(deps, `主循环完成 ${done}/${total} 章；${plan.retryable.length} 章失败，正在逐章补拆`);
      repair = await repairUnavailableChapters({
        deps, slug: ctx.slug, chapters: plan.retryable, identities,
        shouldStop: () => ctx.shouldStop(),
        onProgress: async (finished, pending) => {
          await reportActivity(deps, `逐章补拆 ${finished}/${pending}；已保存 ${done}/${total} 章章纲`);
        },
      });
      done += repair.repaired.length;
      await ctx.report(done, total);
    }
    const names = (items: ReadonlyArray<{ readonly chapter: number }>) => items.map((s) => `第${s.chapter}章`).join("、");
    const parts = [`${done}/${total} 章章纲完成`];
    if (repair.repaired.length) parts.push(`补拆回收 ${repair.repaired.length} 章`);
    if (repair.failed.length) parts.push(`${repair.failed.length} 章补拆仍失败（${names(repair.failed)}），可在页面「补拆」再试`);
    if (plan.permanent.length) parts.push(`${plan.permanent.length} 章原文无实质内容已登记（${names(plan.permanent)}）`);
    if (repair.repaired.length || repair.failed.length || plan.permanent.length) {
      (repair.failed.length || plan.permanent.length ? console.error : console.log)(`[拆书·纪事师] ${ctx.slug}：${parts.join("；")}`);
      await reportActivity(deps, parts.join("；"));
    }
    if (!await ctx.shouldStop()) await repairIndexSafely(deps);
  };
}

/**
 * 档案上下文的**代表性采样**，不是全量拼接。
 *
 * 原来是把这个角色出过场的**每一章**摘要首尾相接喂进去。一个出现在 800 章的
 * 主角，拼出来十几万字符——而 `agent-sync` 对超过 6000 字符的上下文会切片，
 * 每片单独调一次模型再合并。于是一个主角要二十多次调用，一本书的档案阶段
 * 因此膨胀成几千次。
 *
 * 更关键的是这么做并不会让档案更准：第 300 章和第 301 章的摘要对
 * 「这个人是谁」几乎提供同一份信息，冗余的部分挤掉的恰恰是跨度。
 * 档案要的是**弧线**——他一开始什么样、中间怎么变、最后什么样。
 * 所以按出场顺序均匀采样，首末两章必留，总量压在单次调用的预算内：
 * 一次调用、看得见全程，比二十次调用各看一小段更接近「随剧情进化」。
 */
export function profileContext(
  summary: string,
  chapterSummaries: ReadonlyArray<string>,
  budget = 5_500,
): string {
  const parts = [summary, ...chapterSummaries].filter((text) => Boolean(text?.trim()));
  if (parts.length === 0) return "";
  const joined = parts.join("\n");
  if (joined.length <= budget) return joined;

  const head = summary?.trim() ? summary.trim() : "";
  const body = chapterSummaries.filter((text) => Boolean(text?.trim()));
  if (body.length === 0) return head.slice(0, budget);

  // 先按预算估能放几段，再均匀取；首末必留，保住「开头什么样、最后什么样」。
  const average = Math.max(1, Math.round(body.reduce((n, t) => n + t.length, 0) / body.length));
  const room = Math.max(1, budget - head.length);
  const slots = Math.max(2, Math.min(body.length, Math.floor(room / (average + 1))));
  const picked: string[] = [];
  for (let i = 0; i < slots; i += 1) {
    const index = slots === 1 ? 0 : Math.round((i * (body.length - 1)) / (slots - 1));
    const text = body[index]!;
    if (picked[picked.length - 1] !== text) picked.push(text);
  }
  const sampled = [head, ...picked].filter(Boolean).join("\n");
  return sampled.length <= budget ? sampled : sampled.slice(0, budget);
}

export async function reportActivity(deps: ChapterRepairDeps, message: string, force = false): Promise<void> {
  await deps.graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) SET g.activity_message=$message, g.activity_at=$at`,
    { graphId: deps.graphId, message, at: Date.now() });
  deps.onActivity?.(message, force);
}

/* ══════════════════════════ 脉络师 ══════════════════════════ */

/**
 * 把章纲归并成叙事单元，再提炼逆向大纲。
 *
 * 两条硬约束：叙事单元必须**覆盖全部章号**（每章恰好被一个循环覆盖）；
 * 逆向大纲 5 类每类至少 1 条，且必须落图谱——它是全书密度最高的提炼，
 * 只留在磁盘上等于没做。
 */
export function weaverHandler(deps: MasterHandlerDeps): MasterHandler {
  return async (ctx: MasterContext): Promise<void> => {
    const { graph, graphId } = deps;
    const analysisIndex = await deps.loadAnalysisIndex?.(ctx.slug);
    const selectedNumbers = analysisIndex ? new Set(analysisIndex.chapters.map(chapter => chapter.number)) : undefined;
    const fullIndex = analysisIndex ? await deps.loadIndex(ctx.slug) : undefined;
    const partialScope = Boolean(fullIndex?.chapters.some(chapter => !selectedNumbers!.has(chapter.number)));
    const cycleConcurrency = Math.max(1, deps.llmConcurrency ?? 5);
    const analyze = async <Result,>(stage: string, attempted: unknown, execute: (guidance?: string) => Promise<Result>): Promise<Result> => {
      try { return await execute(); }
      catch (error) {
        if (!deps.analyzer.recoverAnalysis) throw error;
        await reportActivity(deps, `${stage}正在纠正当前单元，已保存的章卡、循环与卷纲继续保留`);
        return deps.analyzer.recoverAnalysis({ stage, error, attempted, execute, shouldStop: ctx.shouldStop, reportUsage: ctx.reportUsage });
      }
    };

    /* ── 1. 章纲连同信号一起回读 ──
       从图谱读而不是从内存传：顺带验证上一关真的落库了。 */
    /*
     * 把章纲**整张**取回来，不只是摘要——列清单由字段登记表生成
     * （card-contract.ts），这里曾是「掐料」四发生点之一：手抄 SELECT，
     * 登记表加字段这里就漏。现在自动跟上，行对象的键与登记表同名。
     */
    const rows = await graph.executeRead<Record<string, unknown>>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
       WHERE c.summary IS NOT NULL AND c.summary <> ''
       OPTIONAL MATCH (c)-[:FEATURES]->(e:Entity)
       RETURN c.chapter_id AS chapterNodeId, c.number AS chapterNumber,
              coalesce(c.title,'') AS title,
              collect(DISTINCT e.name) AS cast,
              coalesce(c.emotion_intensity, 0) AS intensity,
              (coalesce(c.emotion_scored,false) OR coalesce(c.emotion_intensity,0) <> 0 OR coalesce(c.emotion_valence,0) <> 0) AS emotionKnown,
              ${chapterCardReadColumns("c")}
       ORDER BY c.number`,
      { graphId },
    );
    if (rows.length === 0) throw new Error("图谱里一张章纲都没有，无法归并");
    const num = (v: unknown): number =>
      typeof v === "object" && v ? (v as { toNumber(): number }).toNumber() : Number(v);
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    const list = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && Boolean(x)) : [];
    // 行对象 → 典型章卡。键名与登记表一致，coerce 只做类型收窄不做改名。
    const readPayload = (value:unknown):Record<string,unknown> => {
      if(typeof value!=="string") return {};
      try { const parsed=JSON.parse(value);return parsed && typeof parsed==="object" && !Array.isArray(parsed)?parsed:{}; } catch {return {};}
    };
    const cards0 = rows.map((r) => ({
      ...readPayload(r.cardPayloadJson),
      chapterNodeId: str(r.chapterNodeId),
      chapterNumber: num(r.chapterNumber),
      title: str(r.title),
      summary: str(r.summary),
      events: list(r.events),
      stateChanges: list(r.stateChanges),
      purpose: str(r.purpose),
      nextChapterBridge: str(r.nextChapterBridge),
      hooks: list(r.hooks),
      readerRewards: list(r.readerRewards),
      signatureLines: list(r.signatureLines),
      rhythmPosition: str(r.rhythmPosition),
      hookType: str(r.hookType),
      climaxLevel: str(r.climaxLevel),
      place: str(r.place),
      timeJump: r.timeJump === true,
      cast: list(r.cast),
      foreshadowPlanted: list(r.foreshadow_planted),
      foreshadowPaid: list(r.foreshadow_paidOff),
      intensity: num(r.intensity),
      emotionKnown: r.emotionKnown === true,
    })).filter(card => !selectedNumbers || selectedNumbers.has(card.chapterNumber));
    if (cards0.length === 0) throw new Error("本次范围里一张章纲都没有，无法归并");

    // Backfill readable material for books processed before incremental drafts existed.
    // This uses saved chapter facts only, before any model request can block the run.
    const drafts = [];
    for (let i = 0; i < cards0.length; i += 10) {
      const part = cards0.slice(i, i + 10), start = part[0]!.chapterNumber, end = part.at(-1)!.chapterNumber;
      drafts.push({ id: `chapters-${start}-${end}`, start, end, title: `第 ${start}—${end} 章 · 已读剧情`,
        summary: part.map(c => `第 ${c.chapterNumber} 章：${c.summary}`).join("\n") });
    }
    // 不预先作废旧草稿（程序内部不重置）；同 draft_id 的 MERGE 直接更新，旧批留作兜底。
    await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId})
      WITH DISTINCT g UNWIND $drafts AS draft
      MERGE (d:OutlineDraft {graph_id:$graphId, draft_id:draft.id})
      SET d.title=draft.title, d.summary=draft.summary, d.chapter_start=draft.start, d.chapter_end=draft.end,
        d.kind='章纲材料', d.current=true MERGE (g)-[:HAS_OUTLINE_DRAFT]->(d)`, { graphId, drafts });

    /*
     * 补情绪信号 —— 先按预算把批次切好，再**并发**问，最后串行落库。
     *
     * 只补 `emotionKnown` 为假的章：章卡已经打过分的直接复用。
     * 打分本身是给循环边界判定用的（情绪断崖是候选边界信号之一），
     * 失败不致命——丢的是一个信号，不是整关。
     */
    const emotionBatches: Array<Array<{ number: number; summary: string }>> = [];
    {
      let batch: Array<{ number: number; summary: string }> = [];
      let size = 0;
      for (const row of cards0.filter(c => !c.emotionKnown)) {
        const chapter = { number: row.chapterNumber, summary: row.summary };
        const length = JSON.stringify(chapter).length;
        // Preserve oversized source text; do not silently truncate it into false evidence.
        if (length > 12000) { console.warn(`[拆书·脉络师] 第 ${row.chapterNumber} 章摘要超出单批预算，使用已有非情绪信号`); continue; }
        if (batch.length >= 32 || size + length > 12000) { emotionBatches.push(batch); batch = []; size = 0; }
        batch.push(chapter); size += length;
      }
      if (batch.length) emotionBatches.push(batch);
    }
    const scores: Array<{ number: number; intensity: number; valence: number }> = [];
    if (emotionBatches.length > 0) {
      await reportActivity(deps, `正在并发补充 ${emotionBatches.length} 批共 ${emotionBatches.reduce((n, b) => n + b.length, 0)} 章的节奏信号`);
    }
    // 一组并发、一组落库：暂停在**组与组之间**生效，已打好的分先入库，
    // 续跑时 `emotionKnown` 会把它们认出来，不会重打。
    for (let group = 0; group < emotionBatches.length; group += cycleConcurrency) {
      if (await ctx.shouldStop()) return;
      const inFlight = emotionBatches.slice(group, group + cycleConcurrency);
      const scored = await mapWithConcurrency(inFlight, cycleConcurrency, async (batch) => {
        try {
          const expected = new Set(batch.map(c => c.number));
          return (await analyze(`第 ${batch[0]?.number}—${batch.at(-1)?.number} 章节奏信号`, { chapters: batch },
            guidance => deps.analyzer.scoreEmotion({ chapters: batch, ...(guidance ? { guidance } : {}) }))).filter(r => expected.has(r.number));
        } catch (error) {
          // A real recovery session only exits for pause/account/executor boundaries.
          if (deps.analyzer.recoverAnalysis) throw error;
          // 情绪分只是循环边界的候选信号之一，缺了不致命——丢一个信号，不是丢一关。
          console.warn(`[拆书·脉络师] ${ctx.slug}：局部情绪打分失败，保留章卡其他信号——${String(error)}`);
          return [];
        }
      });
      for (const accepted of scored) {
        // 和循环一样：暂停停在批与批之间，已打好的分先落库，未落库的靠响应检查点复用。
        if (await ctx.shouldStop()) return;
        for (const score of accepted) {
          await graph.executeWrite(
            `MATCH (c:Chapter {graph_id: $graphId, number: $number})
             SET c.emotion_intensity = $intensity, c.emotion_valence = $valence, c.emotion_scored=true`,
            { graphId, number: score.number, intensity: score.intensity, valence: score.valence },
          );
        }
        scores.push(...accepted);
      }
    }
    if (await ctx.shouldStop()) return;
    const byNumber = new Map(scores.map((s) => [s.number, s]));

    /* ── 3. 确定性划分循环 ──
       模型不参与划分：它不擅长在长序列里数数定位。这里用信号算出边界，
       模型只负责给已经划好的循环起名和概括。 */
    const signals: ChapterSignal[] = cards0.map((r) => ({
      number: r.chapterNumber,
      cast: r.cast,
      intensity: byNumber.get(r.chapterNumber)?.intensity ?? r.intensity,
      climax: r.climaxLevel,
      place: r.place || undefined,
      timeJump: r.timeJump,
      foreshadowPaid: r.foreshadowPaid.length,
    }));

    const strategy = getCycleStrategy(deps.cycleStrategyId);
    const spans = segmentCycles(strategy.score({ chapters: signals }), { chapters: signals });
    console.log(
      `[拆书·脉络师] ${ctx.slug}：按「${strategy.label}」策略切出 ${spans.length} 个循环`,
    );

    /* ── 4. 逐循环收口 ──
       一个循环一次调用，不是全书一次。每次的输入都在窗口内，也便于单独重试。 */
    const cardByNumber = new Map(cards0.map((r) => [r.chapterNumber, r]));
    const cycleSummaries: CycleSummary[] = [];
    const cycleBriefs = new Map<string, CycleBrief>();
    const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify([deps.sourceRevision, deps.cycleStrategyId ?? "general", value])).digest("hex");
    const scopeNumbers = [...selectedNumbers ?? cards0.map(card => card.chapterNumber)].sort((a, b) => a - b);
    const scopeKey = `scope-${fingerprint(scopeNumbers)}`;
    const [previousStructure] = await graph.executeRead<{ revision?: string; summary?: string; storyFrame?: string; worldviewJson?: string;
      worldviewChapterNumbers?: unknown[]; worldviewSourceRevision?: string }>(
      `MATCH (g:Graph {graph_id:$graphId}) RETURN g.structure_source_revision AS revision,
        g.summary AS summary, g.story_frame AS storyFrame, g.worldview_json AS worldviewJson,
        g.worldview_chapter_numbers AS worldviewChapterNumbers, g.worldview_source_revision AS worldviewSourceRevision`, { graphId });
    const canUpdateGlobalSummary = !partialScope || !(previousStructure?.summary || previousStructure?.storyFrame || previousStructure?.worldviewJson)
      || (previousStructure.worldviewSourceRevision === deps.sourceRevision && previousStructure.worldviewChapterNumbers?.length
        && previousStructure.worldviewChapterNumbers.every(number => selectedNumbers?.has(num(number))));
    const legacyCompatible = !previousStructure?.revision || previousStructure.revision === deps.sourceRevision;
    const savedCycles = await graph.executeRead<{ id: string; inputHash: string; cachedBrief: unknown; briefJson?:string }>(
      `MATCH (c:Cycle {graph_id:$graphId}) RETURN c.cycle_id AS id, c.input_hash AS inputHash, c.brief_json AS briefJson,
       {title:c.title, summary:c.summary, goal:c.goal, coreConflict:c.core_conflict, startState:c.start_state,
        endState:c.end_state, escalations:c.escalations, midpointReversal:c.midpoint_reversal,
        climax:c.climax, settlement:c.settlement, nextHook:c.next_hook} AS cachedBrief`, { graphId });
    const savedVolumeRows = await graph.executeRead<{ id: string; inputHash: string; briefJson: string }>(
      `MATCH (v:Arc {graph_id:$graphId}) RETURN v.arc_id AS id, v.input_hash AS inputHash, v.brief_json AS briefJson`, { graphId });
    const savedVolumes = savedVolumeRows.flatMap(row => { try { return [{ ...row, brief: JSON.parse(row.briefJson) }]; } catch { return []; } });
    const boundaries: CycleSummary[] = spans.map(span => {
      const inSpan = signals.filter(c => c.number >= span.start && c.number <= span.end);
      const rank:Record<string,number> = { none: 0, small: 1, medium: 2, large: 3 };
      return { id: `cycle-${span.start}-${span.end}`, title: "", summary: "", goal: "",
        chapterStart: span.start, chapterEnd: span.end, boundaryReason: span.boundaryReason,
        place: inSpan.find(c => c.place)?.place,
        climax: inSpan.reduce<ChapterSignal["climax"]>((best,c) => (rank[c.climax] ?? -1) > (rank[best] ?? -1) ? c.climax : best, "") };
    });
    const volumeSpans = groupIntoVolumes({ cycles: boundaries });
    const byId = new Map<string, CycleSummary>();
    const volumeBriefs: Array<CycleBrief & { chapterRange: string; chapterStart: number; chapterEnd: number }> = [];
    const asStory = (brief: VolumeBrief): CycleBrief => ({
      ...brief,
      title: brief.title, summary: [brief.goal, brief.stageGoal, brief.coreConflict, brief.startState,
        brief.turningPoint, brief.endState, brief.remainingGoal].filter(Boolean).join("\n"),
      goal: brief.goal, coreConflict: brief.coreConflict ?? "", startState: brief.startState ?? "",
      endState: brief.endState ?? "", escalations: brief.stageGoal ?? "", midpointReversal: brief.turningPoint ?? "",
      climax: "", settlement: brief.endState ?? "", nextHook: brief.remainingGoal ?? "",
    });
    /*
     * 不预先清空旧结构（2026-10-18 用户裁决：拆完的数据就让它存在，程序内部不重置）。
     *
     * 以前这里先把全部 Cycle/Arc/Outline/卷纲草稿打成 current=false 再逐条重建，
     * 中途失败（额度耗尽/429/中断）时旧数据虽然还在库里，页面却只剩半套——
     * 女巫书事故现场：54 个循环被打到只剩 6 个 current。
     * 现在边写边落库，等本批结构全部写完再统一切换（见下方「结构切换」）。
     */
    await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) SET g.structure_source_revision=$revision`,
      { graphId, revision: deps.sourceRevision });
    // Candidate nodes have no COVERS edges and cannot satisfy completion gates.
    await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId})
      UNWIND $plans AS plan MERGE (p:CyclePlan {graph_id:$graphId, cycle_id:plan.id})
      SET p.chapter_start=plan.start, p.chapter_end=plan.end, p.reason=plan.reason, p.position=plan.position, p.current=true
      MERGE (g)-[:HAS_CYCLE_PLAN]->(p)`, { graphId, plans: spans.map((span,i) => ({ id:`cycle-${span.start}-${span.end}`, start:span.start, end:span.end, reason:span.boundaryReason, position:i })) });
    const persistVolume = async (vs: (typeof volumeSpans)[number], i: number) => {
      const members = vs.cycleIds.map((id) => byId.get(id)!).filter(Boolean);
      // 喂完整的循环故事结构，不是三个字段——卷级的起止状态和转折点
      // 是从循环级的 startState/endState/climax 收上来的，只给摘要收不出来。
      const volumeInput = {
        cycles: members.map((m) => {
          const full = cycleBriefs.get(m.id);
          return {
            ...full,
            title: m.title, summary: m.summary, goal: m.goal,
            coreConflict: full?.coreConflict ?? "",
            startState: full?.startState ?? "", endState: full?.endState ?? "",
            escalations: full?.escalations ?? "",
            midpointReversal: full?.midpointReversal ?? "",
            climax: full?.climax ?? "", settlement: full?.settlement ?? "",
            nextHook: full?.nextHook ?? "",
            chapterRange: formatChapterRange(m.chapterStart, m.chapterEnd),
          };
        }),
      };
      const volumeHash = fingerprint(volumeInput);
      const prior = savedVolumes.find(v => v.id === `arc-${vs.chapterStart}-${vs.chapterEnd}` && v.inputHash === volumeHash);
      await reportActivity(deps, `正在汇总第 ${vs.chapterStart}—${vs.chapterEnd} 章的卷纲`);
      const brief = prior ? VolumeBriefSchema.parse(prior.brief) : await analyze(`第 ${vs.chapterStart}—${vs.chapterEnd} 章卷纲`, volumeInput,
        guidance => deps.analyzer.summarizeVolume({ ...volumeInput, ...(guidance ? { guidance } : {}) }));
      volumeBriefs.push({ ...asStory(brief), chapterRange: formatChapterRange(vs.chapterStart, vs.chapterEnd),
        chapterStart: vs.chapterStart, chapterEnd: vs.chapterEnd });
      const volumeId = `arc-${vs.chapterStart}-${vs.chapterEnd}`;
      /*
       * 语义大卷用 `Arc`，不用 `Volume`。
       *
       * `Volume` 已经被本体师占了，装的是**书自己声明的物理卷**（索引里读出来的）。
       * 这里是我们从循环推导出的「大地图」，两者可能不一致：书分了 4 卷，
       * 但语义上可能是 7 张地图。混用一个标签会让本体师的卷门禁数出错的数
       * ——实测就是这么撞上的（期望 2 卷，实际 3 卷）。
       *
       * 待定：书有物理卷时，是否该以物理卷为准而不再推导。现在两者并存，
       * 前端展示时优先用 Arc（语义的更贴合阅读体验）。
       */
      await graph.executeWrite(
        withWritingKnowledge(`MATCH (g:Graph {graph_id: $graphId})
         MERGE (v:Arc {graph_id: $graphId, arc_id: $id})
         SET v.name = $name, v.title = $title, v.goal = $goal,
             v.stage_goal = $stageGoal, v.core_conflict = $coreConflict,
             v.start_state = $startState, v.end_state = $endState,
             v.turning_point = $turningPoint, v.remaining_goal = $remainingGoal,
             v.chapter_range = $range, v.region = $region, v.factions = $factions,
             v.constraints = $constraints, v.position = $position,
             v.boundary_reason = $reason, v.input_hash=$inputHash, v.brief_json=$briefJson, v.current=true
         MERGE (g)-[:HAS_ARC]->(v)`),
        {
          graphId, sourceRevision:deps.sourceRevision,
          knowledgeRows:knowledgeRows(graphId,deps.sourceRevision,structureKnowledge("volume",volumeId,brief,vs.chapterStart,vs.chapterEnd)),
          inputHash: volumeHash, briefJson: JSON.stringify(brief), id: volumeId, name: brief.volume.name, title: brief.title,
          goal: brief.goal,
          stageGoal: brief.stageGoal ?? "", coreConflict: brief.coreConflict ?? "",
          startState: brief.startState ?? "", endState: brief.endState ?? "",
          turningPoint: brief.turningPoint ?? "", remainingGoal: brief.remainingGoal ?? "",
          range: formatChapterRange(vs.chapterStart, vs.chapterEnd),
          region: brief.volume.region ?? "", factions: brief.volume.factions ?? "",
          constraints: brief.volume.constraints ?? "", position: i,
          reason: vs.boundaryReason,
        },
      );
      for (const cycleId of vs.cycleIds) {
        await graph.executeWrite(
          `MATCH (v:Arc {graph_id: $graphId, arc_id: $vid})
           MATCH (c:Cycle {graph_id: $graphId, cycle_id: $cid})
           MERGE (v)-[:HAS_CYCLE]->(c)`,
          { graphId, vid: volumeId, cid: cycleId },
        );
      }
      await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId})
        MERGE (d:OutlineDraft {graph_id:$graphId, draft_id:$id})
        SET d.title=$title, d.summary=$summary, d.chapter_start=$start, d.chapter_end=$end, d.kind='卷纲草稿', d.current=true
        MERGE (g)-[:HAS_OUTLINE_DRAFT]->(d)`, {
          graphId, id: volumeId, title: brief.title,
          summary: [brief.goal, brief.stageGoal, brief.coreConflict, brief.startState, brief.endState, brief.turningPoint, brief.remainingGoal].filter(Boolean).join("\n"),
          start: vs.chapterStart, end: vs.chapterEnd,
        });
      await reportActivity(deps, `已保存第 ${i + 1} 卷：${brief.title}（${vs.chapterStart}—${vs.chapterEnd} 章）`);
      await indexSafely(deps.index, bookCollections(graphId).structure, [{ id: `${graphId}:${volumeId}`, title: brief.title,
        text: JSON.stringify(brief), assetType: "volume", summary: brief.goal, chapterNumber: vs.chapterStart }], ctx.slug);
    };
    /*
     * 每个循环要喂给模型的材料 —— 先全部算好，再并发去问。
     *
     * 把整张章纲喂进去：这里原来把 events / hooks / appearances / foreshadow
     * 全部清成空数组，只留了摘要——「还原一个完整的故事」这件事，材料被自己
     * 掐掉了大半。起止状态、升级过程、高潮、结算全要靠这些字段才写得出来。
     */
    const cycleInputs = spans.map((span) => {
      const inSpan = signals.filter((c) => c.number >= span.start && c.number <= span.end);
      const cards = inSpan.map((c) => {
        const row = cardByNumber.get(c.number)!;
        return {
          ...row,
          chapterNodeId: row.chapterNodeId, chapterNumber: c.number,
          title: row.title,
          summary: row.summary,
          events: row.events,
          stateChanges: row.stateChanges,
          purpose: row.purpose,
          nextChapterBridge: row.nextChapterBridge,
          hooks: row.hooks,
          rhythmPosition: row.rhythmPosition,
          appearances: row.cast.map((name) => ({
            name, type: "Character", firstAppearance: false,
          })),
          hookType: row.hookType,
          climaxLevel: c.climax,
          emotionIntensity: byNumber.get(c.number)?.intensity ?? row.intensity,
          place: c.place ?? "", timeJump: row.timeJump,
          foreshadow: { planted: row.foreshadowPlanted, paidOff: row.foreshadowPaid },
        };
      });
      const id = `cycle-${span.start}-${span.end}`;
      const inputHash = fingerprint({ chapters: cards, boundaryReason: span.boundaryReason });
      const cached = savedCycles.find(c => {
        if (c.id !== id) return false;
        if (c.inputHash) return c.inputHash === inputHash;
        // Adopt schema-valid legacy results for the same source and exact chapter span.
        const parsed = CycleBriefSchema.safeParse(c.cachedBrief);
        return legacyCompatible && parsed.success;
      });
      return { span, inSpan, cards, id, inputHash, cached };
    });

    /*
     * 循环收口**并发**跑 —— 原来是一个串行 for。
     *
     * 每个循环的输入已经各自算好，彼此没有依赖；串行只是在轮流等网络。
     * 复用命中的循环不发请求，直接返回已保存的简报。
     * 拿回来仍按原顺序逐个落库，卷的边界判定因此还是单线程语义。
     */
    const pendingCycles = cycleInputs.filter((c) => !c.cached).length;
    if (pendingCycles > 0) {
      await reportActivity(deps,
        `正在并发概括 ${pendingCycles} 个循环（共 ${spans.length} 个，${spans.length - pendingCycles} 个复用已保存）`);
    }
    const briefFor = async (entry: (typeof cycleInputs)[number]): Promise<CycleBrief> => {
      if (entry.cached) {
        return CycleBriefSchema.parse(entry.cached.briefJson ? JSON.parse(entry.cached.briefJson) : entry.cached.cachedBrief);
      }
      try {
        const input = { chapters: entry.cards, boundaryReason: entry.span.boundaryReason };
        return await analyze(`第 ${entry.span.start}—${entry.span.end} 章循环`, input,
          guidance => deps.analyzer.summarizeCycle({ ...input, ...(guidance ? { guidance } : {}) }));
      } catch (error) {
        await reportActivity(deps, `第 ${entry.span.start}—${entry.span.end} 章循环概括中断，已保存内容保留`);
        throw new Error(`循环（${entry.span.start}—${entry.span.end} 章）：${error instanceof Error ? error.message : String(error)}`);
      }
    };

    /*
     * 一组一组地跑：**并发拿回来，按序落库，失败前的照落不误**。
     *
     * 不能写成「全部并发拿回来再统一落库」——那样第 8 个循环失败会连带丢掉
     * 前 7 个已经概括好的结果，下次续跑得重新花钱。「边拆边存」是这条链路的
     * 底线（老流程「跑几小时、全绿、空库」正是栽在攒到最后），并发不能用它来换。
     *
     * 所以每组内并发调用，回来后按顺序落库，遇到第一个失败就停在那里并抛：
     * 它之前的都已入库，它之后的这一组结果宁可丢掉也不能乱序落库——
     * 卷的边界判定依赖循环的顺序。
     */
    for (let group = 0; group < cycleInputs.length; group += cycleConcurrency) {
      if (await ctx.shouldStop()) {
        console.log(`[拆书·脉络师] ${ctx.slug}：收到暂停，停在第 ${group}/${spans.length} 个循环`);
        return;
      }
      const inFlight = cycleInputs.slice(group, group + cycleConcurrency);
      const settled = await Promise.allSettled(inFlight.map(briefFor));
      let failure: unknown;
      for (const [slot, entry] of inFlight.entries()) {
        const outcome = settled[slot]!;
        if (outcome.status === "rejected") { failure = outcome.reason; break; }
        /*
         * 落库前再查一次暂停 —— 暂停仍然停在**循环与循环之间**，和并发之前一样。
         *
         * 本组里还没落库的简报会被丢掉，但不会造成重复开销：模型响应在
         * `complete()` 那一层按输入哈希存了检查点，续跑时原样复用，不再发请求。
         */
        if (await ctx.shouldStop()) {
          console.log(`[拆书·脉络师] ${ctx.slug}：收到暂停，停在第 ${group + slot}/${spans.length} 个循环`);
          return;
        }
        const i = group + slot;
        const brief = outcome.value;
        const { span, inSpan } = entry;
        const id = entry.id, inputHash = entry.inputHash;
      // 本循环的最高爽点级别——大卷判定要用它。
      const rank:Record<string,number> = { none: 0, small: 1, medium: 2, large: 3 };
      const peak = inSpan.reduce<ChapterSignal["climax"]>(
        (best, c) => ((rank[c.climax] ?? -1) > (rank[best] ?? -1) ? c.climax : best), "",
      );

      await graph.executeWrite(
        withWritingKnowledge(`MATCH (g:Graph {graph_id: $graphId})
         MERGE (c:Cycle {graph_id: $graphId, cycle_id: $id})
         SET c.title = $title, c.summary = $summary, c.goal = $goal,
             c.core_conflict = $coreConflict, c.start_state = $startState,
             c.end_state = $endState, c.escalations = $escalations,
             c.midpoint_reversal = $midpointReversal, c.climax = $climax,
             c.settlement = $settlement, c.next_hook = $nextHook,
             c.position = $position, c.chapter_start = $start, c.chapter_end = $end,
             c.boundary_reason = $reason, c.climax_level = $peak, c.input_hash = $inputHash, c.brief_json=$briefJson, c.current = true
         MERGE (g)-[:HAS_CYCLE]->(c)`),
        {
          graphId, id, inputHash, sourceRevision:deps.sourceRevision,briefJson:JSON.stringify(brief),
          knowledgeRows:knowledgeRows(graphId,deps.sourceRevision,structureKnowledge("cycle",id,brief,span.start,span.end)),
          title: brief.title, summary: brief.summary, goal: brief.goal,
          coreConflict: brief.coreConflict ?? "", startState: brief.startState ?? "",
          endState: brief.endState ?? "", escalations: brief.escalations ?? "",
          midpointReversal: brief.midpointReversal ?? "", climax: brief.climax ?? "",
          settlement: brief.settlement ?? "", nextHook: brief.nextHook ?? "",
          position: i, start: span.start, end: span.end,
          reason: span.boundaryReason, peak,
        },
      );
      await graph.executeWrite(
        `MATCH (cy:Cycle {graph_id: $graphId, cycle_id: $id})
         MATCH (ch:Chapter {graph_id: $graphId}) WHERE ch.number >= $start AND ch.number <= $end AND ch.number IN $chapterNumbers
         MERGE (cy)-[:COVERS]->(ch)`,
        { graphId, id, start: span.start, end: span.end, chapterNumbers: cards0.map(card => card.chapterNumber) },
      );

      cycleSummaries.push({
        id, title: brief.title, summary: brief.summary, goal: brief.goal,
        chapterStart: span.start, chapterEnd: span.end,
        boundaryReason: span.boundaryReason,
        place: inSpan.find((c) => c.place)?.place,
        climax: peak,
      });
      // 归卷时要看各循环的完整故事结构，不能只看标题和摘要——
      // 卷级的「起止状态」「转折点」是从循环级的这些字段收上来的。
      cycleBriefs.set(id, brief);
      byId.set(id, cycleSummaries.at(-1)!);
      await ctx.report(i + 1, spans.length);
      await reportActivity(deps, `已保存循环 ${i + 1}/${spans.length}：${brief.title}（${span.start}—${span.end} 章）`);
      await indexSafely(deps.index, bookCollections(graphId).structure, [{ id: `${graphId}:cycle:${id}`, title: brief.title,
        text: JSON.stringify(brief), assetType: "cycle", summary: brief.summary, chapterNumber: span.start }], ctx.slug);
      const volumeIndex = volumeSpans.findIndex(v => v.chapterEnd === span.end);
      if (volumeIndex >= 0) await persistVolume(volumeSpans[volumeIndex]!, volumeIndex);
      }
      // 失败前的循环已全部入库，这里才抛——续跑只需补剩下的。
      if (failure) throw failure;
    }

    console.log(`[拆书·脉络师] ${ctx.slug}：${spans.length} 个循环归成 ${volumeSpans.length} 卷`);

    // Full cycle detail stays in the graph. Long-book conclusions consume hierarchical
    // summaries of every span, instead of silently cutting off the end of the book.
    let storyUnits = cycleSummaries.map(c => ({ ...CycleBriefSchema.parse(cycleBriefs.get(c.id)),
      chapterStart: c.chapterStart, chapterEnd: c.chapterEnd, chapterRange: formatChapterRange(c.chapterStart, c.chapterEnd) }));
    if (JSON.stringify(storyUnits).length > 24_000) storyUnits = volumeBriefs;
    while (JSON.stringify(storyUnits).length > 24_000) {
      const next: typeof storyUnits = [];
      for (let i = 0; i < storyUnits.length;) {
        if (await ctx.shouldStop()) return;
        const group: typeof storyUnits = [];
        while (i < storyUnits.length && group.length < 6 &&
          (!group.length || JSON.stringify([...group, storyUnits[i]]).length < 24_000)) group.push(storyUnits[i++]!);
        const first = group[0]!, last = group.at(-1)!;
        if (group.length === 1) { next.push(first); continue; }
        const hash = fingerprint(group);
        const [saved] = await graph.executeRead<{ json: string }>(
          `MATCH (r:StructureRollup {graph_id:$graphId, input_hash:$hash}) RETURN r.brief_json AS json`, { graphId, hash });
        await reportActivity(deps, `正在汇总第 ${first.chapterStart}—${last.chapterEnd} 章的全书骨架`);
        const brief = saved ? VolumeBriefSchema.parse(JSON.parse(saved.json)) : await analyze(`第 ${first.chapterStart}—${last.chapterEnd} 章全书骨架`, { cycles: group },
          guidance => deps.analyzer.summarizeVolume({ cycles: group, ...(guidance ? { guidance } : {}) }));
        await graph.executeWrite(`MERGE (r:StructureRollup {graph_id:$graphId, input_hash:$hash}) SET r.brief_json=$json`,
          { graphId, hash, json: JSON.stringify(brief) });
        next.push({ ...asStory(brief), chapterStart: first.chapterStart, chapterEnd: last.chapterEnd,
          chapterRange: formatChapterRange(first.chapterStart, last.chapterEnd) });
      }
      if (JSON.stringify(next).length >= JSON.stringify(storyUnits).length) {
        throw new Error("全书骨架汇总仍超出单次输入预算；已保存循环与卷纲，待重新汇总");
      }
      storyUnits = next;
    }
    const narrativeUnits = storyUnits.map((c, i) => ({ ...c, id: `structure-${i + 1}`, title: c.title,
      summary: c.summary, chapterNumbers: [c.chapterStart, c.chapterEnd] }));

    /* ── 6. 逆向大纲 ── */
    await reportActivity(deps, "循环与卷纲已保存，正在提炼全书逆向大纲");
    const outline = (await analyze("全书逆向大纲", { cycles: narrativeUnits },
      guidance => deps.analyzer.reverseOutline({ cycles: narrativeUnits, ...(guidance ? { guidance } : {}) })))
      .map(conclusion => ({ ...conclusion, id: partialScope ? `${scopeKey}:${conclusion.id}` : conclusion.id }));
    for (const conclusion of outline) {
      await graph.executeWrite(
        withWritingKnowledge(`MATCH (g:Graph {graph_id: $graphId})
         MERGE (o:Outline {graph_id: $graphId, outline_id: $id})
         SET o.kind = $kind, o.title = $title, o.summary = $summary, o.payload_json=$payloadJson, o.current=true,
           o.chapter_numbers=$chapterNumbers, o.source_revision=$sourceRevision
         MERGE (g)-[:HAS_OUTLINE]->(o)`),
        {
          graphId, id: conclusion.id, kind: conclusion.kind, chapterNumbers: scopeNumbers,
          sourceRevision: deps.sourceRevision,
          knowledgeRows: knowledgeRows(graphId, deps.sourceRevision, outlineKnowledge([conclusion as unknown as Record<string, unknown>])) ,
          title: conclusion.title, summary: conclusion.summary, payloadJson:JSON.stringify(conclusion),
        },
      );
    }

    /*
     * ── 结构切换 ──
     *
     * 本批的循环、卷、逆向大纲此刻已全部落库。这时才把**不在本批**的旧结构
     * 标成非当前——覆盖了旧切分（换了版本或范围导致 cycle_id 不同）时页面
     * 自动切到新一套；中途失败根本没走到这里，旧的一套仍然 current，页面
     * 照常可读。程序不删任何结构，只切「当前」指针。
     */
    if (!partialScope) await graph.executeWrite(`MATCH (n {graph_id:$graphId})
      WHERE (n:Cycle AND NOT coalesce(n.cycle_id,'') IN $cycleIds)
         OR (n:CyclePlan AND NOT coalesce(n.cycle_id,'') IN $cycleIds)
         OR (n:Arc AND NOT coalesce(n.arc_id,'') IN $arcIds)
         OR (n:Outline AND NOT coalesce(n.outline_id,'') IN $outlineIds)
         OR (n:OutlineDraft AND n.kind='卷纲草稿' AND NOT coalesce(n.draft_id,'') IN $arcIds)
      SET n.current=false`, {
      graphId,
      cycleIds: cycleInputs.map(entry => entry.id),
      arcIds: volumeSpans.map(vs => `arc-${vs.chapterStart}-${vs.chapterEnd}`),
      outlineIds: outline.map(conclusion => conclusion.id),
    });
    await reportActivity(deps, partialScope ? "本次范围结构已保存，原有其他范围产物继续保留" : "全书结构已切换为本次结果，旧版本保留在库里");

    /* ── 7. 伏笔 ──
     * 没有门禁盯着：不是每本书都埋伏笔，强行要求会把一批正常的书判死。
     * 但抽出来了必须落库——二创接着写时「前面埋了什么还没抖开」最该继承。
     */
    await reportActivity(deps, "逆向大纲已保存，正在归并伏笔");
    const foreshadows = ((await deps.analyzer.foreshadows?.({
      cycles: narrativeUnits,
      // 逐章埋点是归并的原材料——只给循环概述，模型只能凭空想伏笔。
      chapterMarks: cards0
        .filter((r) => r.foreshadowPlanted.length > 0 || r.foreshadowPaid.length > 0)
        .map((r) => ({
          number: r.chapterNumber,
          planted: r.foreshadowPlanted,
          paidOff: r.foreshadowPaid,
        })),
    })) ?? []).map(foreshadow => partialScope ? { ...foreshadow, id: `${scopeKey}:${foreshadow.id}` } : foreshadow);
    for (const f of foreshadows) {
      await graph.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         MERGE (x:Foreshadow {graph_id: $graphId, foreshadow_id: $id})
         SET x.title = $title, x.setup = $setup, x.payoff = $payoff,
             x.status = $status, x.chapter_start = $start, x.chapter_end = $end
         MERGE (g)-[:HAS_FORESHADOW]->(x)`,
        {
          graphId, id: f.id, title: f.title, setup: f.setup,
          payoff: f.payoff, status: f.status,
          start: f.chapterStart ?? null, end: f.chapterEnd ?? null,
        },
      );
    }
    if (foreshadows.length > 0) {
      console.log(`[拆书·脉络师] ${ctx.slug}：梳理出 ${foreshadows.length} 条伏笔`);
    }

    /* ── 7. 世界观总纲（全书收口）──
       开卷师只读三章，给的是种子；到这里全书的循环故事和头部角色都在手上，
       才有条件补出与写书侧 WorldviewFoundationOutput 同形状的总纲。
       拆书给不出 storyFrame 和 bookRules，二创就只能对着半张地图开工。 */
    if (deps.analyzer.worldviewSummary) {
      const [openingRow] = await graph.executeRead<Record<string, unknown>>(
        `MATCH (g:Graph {graph_id: $graphId})
         RETURN coalesce(g.genre,'') AS genre, coalesce(g.era,'') AS era,
                coalesce(g.power_system,'') AS powerSystem,
                coalesce(g.gold_finger,'') AS goldFinger,
                coalesce(g.worldview_seed,'') AS seed LIMIT 1`,
        { graphId },
      );
      const majors = await graph.executeRead<Record<string, unknown>>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
         RETURN e.name AS name, coalesce(e.type,'Character') AS type,
                coalesce(e.summary,'') AS summary, coalesce(e.plot_weight,0) AS weight
         ORDER BY coalesce(e.plot_weight,0) DESC`,
        { graphId },
      );
      const asNum = (v: unknown): number => {
        if (typeof v === "number") return v;
        const maybe = v as { toNumber?: () => number } | null;
        return typeof maybe?.toNumber === "function" ? maybe.toNumber() : Number(v ?? 0);
      };
      const worldview = await deps.analyzer.worldviewSummary({
        opening: {
          genre: String(openingRow?.genre ?? ""), era: String(openingRow?.era ?? ""),
          powerSystem: String(openingRow?.powerSystem ?? ""),
          goldFinger: String(openingRow?.goldFinger ?? ""),
          worldviewSeed: String(openingRow?.seed ?? ""),
        },
        cycles: storyUnits,
        majorEntities: majors.filter(row => !partialScope || cards0.some(card => card.cast.includes(String(row.name)))).map((row) => ({
          name: String(row.name ?? ""), type: String(row.type ?? ""),
          summary: String(row.summary ?? ""), plotWeight: asNum(row.weight),
        })),
      }).catch(async (error: unknown) => {
        /* 总纲没写出来是**内容缺口**，不是落库失败——记 partial，让整本书能走完，
           错误原因留在 worldview_error 里，续跑会再试。写 pending 会让验收硬门禁
           判整本书失败，而这一项是增强，不是拆书成立的条件。 */
        if (canUpdateGlobalSummary) await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) SET g.worldview_state='partial', g.worldview_error=$error`,
          {graphId,error:error instanceof Error ? error.message : String(error)});
        return null;
      });
      if (worldview) {
        if (partialScope) await graph.executeWrite(
          `MATCH (g:Graph {graph_id:$graphId}) MERGE (o:Outline {graph_id:$graphId, outline_id:$id})
           SET o.kind=$kind, o.title=$title, o.summary=$summary, o.payload_json=$payloadJson, o.current=true,
             o.chapter_numbers=$chapterNumbers, o.source_revision=$sourceRevision MERGE (g)-[:HAS_OUTLINE]->(o)`,
          { graphId, id: `${scopeKey}:worldview`, kind: "worldview", title: "本次范围世界观总纲", summary: worldview.storyFrame,
            payloadJson: JSON.stringify(worldview), chapterNumbers: scopeNumbers, sourceRevision: deps.sourceRevision });
        if (canUpdateGlobalSummary) await graph.executeWrite(
          withWritingKnowledge(`MATCH (g:Graph {graph_id: $graphId})
           SET g.story_frame = $storyFrame, g.book_rules = $bookRules,
               g.world_settings = $worldSettings, g.core_conflict = $coreConflict,
               g.protagonist = $protagonist, g.antagonist = $antagonist,
               g.worldview_state = 'ready', g.worldview_error = '', g.worldview_json=$worldviewJson, g.worldview_at = datetime(),
               g.worldview_chapter_numbers=$chapterNumbers, g.worldview_source_revision=$sourceRevision`),
          { graphId, ...worldview, chapterNumbers: scopeNumbers, sourceRevision:deps.sourceRevision,worldviewJson:JSON.stringify(worldview),
            knowledgeRows:knowledgeRows(graphId,deps.sourceRevision,structureKnowledge("worldview",graphId,worldview)),goldFingerLate: undefined },
        );
        /*
         * 金手指回填 —— 开篇体检只看前三章，而很多作者把金手指放得更后面。
         * 体检如实记了「前三章未出现」，这里从全书循环里找到真实亮相位置补回去：
         * 「未亮」和「第 7 章才亮（晚于建议的第 3 章前）」对二创者是两个结论，
         * 后者才有指导意义。
         */
        if (canUpdateGlobalSummary && worldview.goldFingerLate?.trim()) {
          await graph.executeWrite(
            `MATCH (:Graph {graph_id: $graphId})-[:HAS_GOLDEN_THREE]->(t:GoldenThree)
             SET t.gold_finger_actual = $late, t.backfilled_at = datetime()`,
            { graphId, late: worldview.goldFingerLate },
          );
          console.log(`[拆书·脉络师] ${ctx.slug}：金手指回填 → ${worldview.goldFingerLate}`);
        }
        await indexSafely(deps.index, bookCollections(graphId).opening, [{
          id: canUpdateGlobalSummary ? `${graphId}:worldview` : `${graphId}:worldview:${scopeKey}`,
          title: `《${ctx.slug}》世界观总纲`,
          text: [
            `故事框架：${worldview.storyFrame}`,
            worldview.bookRules && `硬规则：${worldview.bookRules}`,
            worldview.worldSettings && `世界设定：${worldview.worldSettings}`,
            worldview.coreConflict && `核心冲突：${worldview.coreConflict}`,
            worldview.protagonist && `主角：${worldview.protagonist}`,
            worldview.antagonist && `对立面：${worldview.antagonist}`,
          ].filter(Boolean).join("\n"),
          assetType: "worldview",
          summary: worldview.storyFrame,
        }], ctx.slug);
        console.log(`[拆书·脉络师] ${ctx.slug}：世界观总纲已收口（主角：${worldview.protagonist || "未标定"}）`);
      }
    }

    /* ── 8. 境界天梯（天梯师）──
       开卷师只读三章给的力量体系是一段文本种子；到这里全书循环和头部角色都在手上，
       提炼成结构化天梯（级 · 突破 · 代价 · 主角每卷路线）。写书按它排突破节点，二创按模式继承。
       失败只记 partial，不拦整本书。 */
    if (deps.analyzer.realmLadder) {
      await reportActivity(deps, "天梯师正在提炼境界天梯");
      const ladders = await extractAndStoreRealmLadder(graph, graphId, storyUnits, (input) => deps.analyzer.realmLadder!(input), partialScope ? {
        key: scopeKey, sourceRevision: deps.sourceRevision, chapterNumbers: scopeNumbers, entityNames: [...new Set(cards0.flatMap(card => card.cast))],
      } : undefined);
      if (ladders !== undefined) {
        const main = ladders?.ladders.find((ladder) => ladder.role === "main");
        console.log(`[拆书·天梯师] ${ctx.slug}：${main ? `${main.name} ${main.tiers.length} 级` : "本书无升级线"}`);
      }
    }

    // 结构入索引：循环、大卷、逆向大纲、伏笔一次写完——它们是同一关的产出，
    // 也是问「这书怎么架的」时要一起召回的东西。
    await indexSafely(deps.index, bookCollections(graphId).structure, [
      ...cycleSummaries.map((c) => ({
        id: `${graphId}:cycle:${c.id}`,
        title: `循环 · ${c.title}（${c.chapterStart}-${c.chapterEnd}章）`,
        text: [c.summary, c.goal && `目标：${c.goal}`, `边界依据：${c.boundaryReason}`]
          .filter(Boolean).join("\n"),
        assetType: "cycle",
        summary: c.summary,
        chapterNumber: c.chapterStart,
      })),
      ...outline.map((o, i) => ({
        id: `${graphId}:outline:${o.id ?? i}`,
        title: `大纲 · ${o.kind} · ${o.title}`,
        text: o.summary,
        assetType: "outline",
        summary: o.summary,
      })),
      ...foreshadows.map((f) => ({
        id: `${graphId}:foreshadow:${f.id}`,
        title: `伏笔 · ${f.title}（${f.status}）`,
        text: [f.setup && `埋：${f.setup}`, f.payoff && `收：${f.payoff}`]
          .filter(Boolean).join("\n"),
        assetType: "foreshadow",
        ...(f.chapterStart != null ? { chapterNumber: f.chapterStart } : {}),
      })),
    ], ctx.slug);
    await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) SET g.outlining_at=datetime()`, {graphId});
  };
}

/**
 * 写检索索引，失败只告警不中断。
 *
 * 入索引是**增强**，不是拆书的成立条件：图谱才是事实源。检索挂了应该让
 * 这本书少一条语义召回路径，而不是让跑了几小时的拆书前功尽弃。
 *
 * 但失败必须响——静默吞掉的话，最后表现成「拆完了问不出来」，
 * 而那时已经没有任何线索指向是入索引这一步没做。验收师另有一道门禁数
 * 索引条数，那才是真正拦路的地方。
 */
async function indexSafely(
  index: IndexPort | undefined,
  collectionKey: string,
  items: ReadonlyArray<{
    readonly id: string; readonly title: string; readonly text: string;
    readonly assetType: string; readonly summary?: string; readonly chapterNumber?: number;
  }>,
  slug: string,
  options?: { readonly deferEmbeddings?: boolean },
): Promise<void> {
  if (!index || items.length === 0) return;
  try {
    await index.upsertCollection(collectionKey, items, options);
  } catch (error) {
    console.warn(
      `[拆书·索引] ${slug}：${collectionKey} 写入失败(${items.length} 条)——`
      + `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/* ══════════════════════════ 验收师 ══════════════════════════ */

/**
 * 发布 skill + 登记模板。
 *
 * 真正的验收（18 道门禁）由编排器在这之后统一跑——这一位只负责把
 * 「可发布的东西」发出去。顺序不能反：skill 里的专家团数量是门禁的判据之一，
 * 先发布才有得数。
 */
async function repairIndexSafely(deps: Pick<MasterHandlerDeps, "index" | "graphId">): Promise<void> {
  try { await deps.index?.repairCollections?.(Object.values(bookCollections(deps.graphId))); }
  catch (error) { console.warn(`[拆书·索引恢复] ${deps.graphId}: ${error instanceof Error ? error.message : String(error)}`); }
}

export function auditorHandler(deps: MasterHandlerDeps): MasterHandler {
  return async (ctx: MasterContext): Promise<void> => {
    if (await ctx.shouldStop()) return;
    await repairIndexSafely(deps);
    if (await ctx.shouldStop()) return;
    const agents = await deps.publish.publishSkill({ slug: ctx.slug, graphId: deps.graphId });
    await deps.publish.registerAsset({ slug: ctx.slug, graphId: deps.graphId });
    await ctx.report(agents, agents);
  };
}

/* ══════════════════════════ 组装 ══════════════════════════ */

/**
 * 七位师傅全套。
 *
 * 顺序由编排器按 `DECONSTRUCTION_MASTERS` 的 position 决定，这里只负责提供实现。
 */
export function buildMasterHandlers(
  deps: MasterHandlerDeps,
): Readonly<Record<DeconstructionMasterId, MasterHandler>> {
  return {
    archivist: archivistHandler(deps),
    cartographer: cartographerHandler(deps),
    opener: openerHandler(deps),
    ontologist: ontologistHandler(deps),
    chronicler: chroniclerHandler(deps),
    weaver: weaverHandler(deps),
    loremaster: loremasterHandler(deps),
    auditor: auditorHandler(deps),
  };
}
