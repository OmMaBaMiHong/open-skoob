import type { AgentMediaLibrary } from "../agent-media/read.js";
/**
 * 小说知识库问答 —— 图谱优先，检索兜底。
 *
 * 这是拆书的**终点**：一本书拆完，用户能直接问「朱慈是谁」「他怎么一路走过来的」
 * 「他和贾府什么关系」「这书分几卷」「第 30 章讲了啥」「埋了哪些伏笔还没收」，
 * 并且每条论断都能指回原书章节。答不出来，前面八位师傅就白干了。
 *
 * ## 为什么不能只用 RAG
 *
 * 最容易想到的做法是把拆书产物切块、embedding、丢进向量库，用户提问就做相似度检索
 * 再让模型总结。这条路对「这书讲了什么」这类模糊问题够用，但对我们真正要答的问题
 * **系统性地答不对**：
 *
 *   - 「他出现在多少章」—— 这是 count()，向量相似度算不出数。
 *   - 「他的发展过程」—— 需要按章号**有序**遍历他的出场轨迹。相似度返回的是
 *     一把无序碎片，模型只能按碎片里恰好提到的顺序猜，前后颠倒且会漏中间段。
 *   - 「他和谁是什么关系」—— 关系是图上的边。检索只能捞回**提到过两个人的段落**，
 *     捞不回「这条边存在且类型是主从」。
 *   - 「伏笔收了没」—— status 是个字段，不是语义。
 *
 * 所以主路是**结构化取数**：确定性 Cypher 打在拆书亲手落的那些节点和边上，拿回
 * 精确、有序、可计数的事实。RAG 只做一件它擅长的事——补**原文佐证**，让答案有血肉、
 * 可溯源。两路合流后再交给模型组织语言。
 *
 * ## 三条硬规矩
 *
 * 1. **实体必须在图谱里落地。** 规划器（模型）只负责猜用户问的是哪个名字，
 *    猜完一律拿去图谱里解析。解析不到就明说「这本书里没有这个角色」，
 *    **绝不把没落地的名字塞进上下文**——那是幻觉的入口。
 * 2. **按书限定。** 每一条查询都带 graph_id。少了它，问《红楼》的主角会串到
 *    另一本书的角色上，而且用户根本看不出来。
 * 3. **没有事实就不编。** 结构化和语义两路都空时直接回「知识库里没有」，
 *    不调模型硬凑。宁可答不知道，不可答错——知识库的信任一次就毁掉了。
 *
 * 本模块是纯的：图谱、检索、模型全部走注入端口，不起数据库就能把
 * 「问句 → 该查什么 → 查回来怎么组织」整条决策链单测掉。
 */

/* ══════════════════════ 问题分类 ══════════════════════ */

/**
 * 问句的类型。决定去图谱取哪些数据——这是整个模块的分诊台。
 *
 * 之所以要分类而不是「一把梭全查」：全查对 1440 章的书意味着每次提问都要拉回
 * 上万行数据，既慢又会把真正相关的事实淹没在上下文里。
 */
export type QaFacet =
  /** 他是谁 / 档案 / 什么来头 */
  | "entity-dossier"
  /** 发展过程 / 成长 / 经历了什么 —— 要按章号有序的出场轨迹 */
  | "entity-arc"
  /** 和谁什么关系 / 身边有谁 */
  | "entity-relations"
  /** 分几卷 / 循环怎么切的 / 大纲 / 整体结构 */
  | "structure"
  /** 第 N 章讲了什么 */
  | "chapter"
  /** 埋了哪些伏笔 / 收了没 */
  | "foreshadow"
  /** 兜底：说不清要什么，纯语义检索 */
  | "semantic";

/** 规划结果：这个问题要按哪个 facet 查、查哪些实体/章节。 */
export interface QaPlan {
  readonly facet: QaFacet;
  /** 规划器猜的实体名（**尚未落地**，必须经 resolveEntities 解析）。 */
  readonly entityHints: ReadonlyArray<string>;
  /** 问句里点名的章号。 */
  readonly chapterNumbers: ReadonlyArray<number>;
  /** 问的是不是「主角/主要人物」这种不点名、按权重取的问法。 */
  readonly wantsProtagonist: boolean;
}

/* ══════════════════════ 图谱数据形状 ══════════════════════ */

/** 图谱里真实存在的一个实体（已落地）。 */
export interface EntityRef {
  readonly name: string;
  readonly type: string;
  readonly tier: string;
  readonly plotWeight: number;
  readonly appearanceCount: number;
  readonly firstChapter: number | null;
  /** Stable PG Agent identity carried through the graph projection. */
  readonly agentUid?: string;
  /** Call this Agent-owned endpoint to obtain permission-checked, fresh media URLs. */
  readonly mediaRef?: { readonly agentUid: string; readonly href: string };
}

/** 完整档案——对齐写书侧 AgentCard 的 14 个字段。 */
export interface EntityDossier extends EntityRef {
  readonly profile?: Readonly<Record<string, unknown>>;
  readonly media?: AgentMediaLibrary | null;
  /** 写书侧的智能体类型（e.agent_type），空串表示设定师没标。 */
  readonly agentType: string;
  readonly summary: string;
  readonly persona: string;
  readonly appearance: string;
  readonly bio: string;
  readonly goal: string;
  readonly conflict: string;
  readonly abilities: string;
  readonly relationships: string;
  readonly growth: string;
  readonly flowTags: ReadonlyArray<string>;
  readonly aliases: ReadonlyArray<string>;
}

/** 出场轨迹上的一站。 */
export interface TimelineEntry {
  readonly chapter: number;
  readonly chapterTitle: string;
  readonly summary: string;
  readonly emotionIntensity: number | null;
  readonly climaxLevel: string;
  /** 这一章属于哪个循环（脉络师切的情节单元）。 */
  readonly cycleTitle: string | null;
}

export interface RelationEdge {
  readonly from: string;
  readonly type: string;
  readonly to: string;
  readonly description: string;
}

export interface ChapterCard {
  readonly number: number;
  readonly title: string;
  readonly summary: string;
  readonly hooks: ReadonlyArray<string>;
  readonly events: ReadonlyArray<string>;
  readonly cast: ReadonlyArray<string>;
  /** 对齐写书章节计划的 purpose / state_delta / next_chapter_bridge。 */
  readonly purpose: string;
  readonly stateChanges: ReadonlyArray<string>;
  readonly nextBridge: string;
}

export interface CycleCard {
  readonly title: string;
  readonly summary: string;
  readonly goal: string;
  readonly chapterStart: number;
  readonly chapterEnd: number;
  readonly boundaryReason: string;
  /* ── 完整故事结构，对齐写书侧 CyclePlanOutput.cycle ── */
  readonly coreConflict: string;
  readonly startState: string;
  readonly endState: string;
  readonly escalations: string;
  readonly midpointReversal: string;
  readonly climax: string;
  readonly settlement: string;
  readonly nextHook: string;
}

export interface ArcCard {
  readonly name: string;
  readonly title: string;
  readonly goal: string;
  readonly chapterRange: string;
  readonly region: string;
  readonly stageGoal: string;
  readonly coreConflict: string;
  readonly startState: string;
  readonly endState: string;
  readonly turningPoint: string;
  readonly remainingGoal: string;
}

export interface OutlineCard {
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
}

export interface ForeshadowCard {
  readonly title: string;
  readonly setup: string;
  readonly payoff: string;
  readonly status: string;
  readonly chapterStart: number | null;
  readonly chapterEnd: number | null;
}

/** 全书结构视图。 */
export interface StructureView {
  readonly genre: string;
  readonly goldFinger: string;
  readonly worldviewSeed: string;
  /* ── 世界观总纲（脉络师收口产出，对齐写书 WorldviewFoundationOutput）── */
  readonly storyFrame: string;
  readonly bookRules: string;
  readonly coreConflict: string;
  readonly protagonist: string;
  readonly antagonist: string;
  readonly chapterCount: number;
  readonly arcs: ReadonlyArray<ArcCard>;
  readonly cycles: ReadonlyArray<CycleCard>;
  readonly outlines: ReadonlyArray<OutlineCard>;
}

/* ══════════════════════ 端口 ══════════════════════ */

/**
 * 图谱端口——主路。studio 侧接真实 Neo4j，单测塞假的。
 *
 * 每个方法都收 graphId：**按书限定不是可选项**，见文件头第 2 条硬规矩。
 */
export interface KbGraphPort {
  /**
   * 把名字解析成图谱里真实的实体。
   *
   * 实现应当同时匹配 name 与 aliases（别名归并后「太子」也要能落到「朱慈烺」），
   * 并做模糊匹配兜底——用户很少打全名。
   */
  resolveEntities(graphId: string, names: ReadonlyArray<string>): Promise<ReadonlyArray<EntityRef>>;
  /** 按剧情权重取头部实体——回答「主角是谁」。 */
  topEntities(graphId: string, limit: number): Promise<ReadonlyArray<EntityRef>>;
  resolveEntityByAgentUid?(graphId: string, agentUid: string): Promise<EntityRef | null>;
  entityDossier(graphId: string, name: string, agentUid?: string): Promise<EntityDossier | null>;
  /** 出场轨迹，**必须按章号升序**——这是「发展过程」的骨架。 */
  entityTimeline(graphId: string, name: string, limit: number, agentUid?: string): Promise<ReadonlyArray<TimelineEntry>>;
  entityRelations(graphId: string, name: string, agentUid?: string): Promise<ReadonlyArray<RelationEdge>>;
  structure(graphId: string): Promise<StructureView>;
  chapters(graphId: string, numbers: ReadonlyArray<number>): Promise<ReadonlyArray<ChapterCard>>;
  /** 传了 entityName 就只回与该角色相关的伏笔。 */
  foreshadows(graphId: string, entityName?: string): Promise<ReadonlyArray<ForeshadowCard>>;
}

/** 语义检索端口——辅路，只用来补原文佐证。 */
export interface KbSemanticPort {
  search(input: {
    readonly graphId: string;
    readonly query: string;
    readonly limit: number;
  }): Promise<ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly text: string;
    readonly score: number;
    readonly chapterNumber?: number;
  }>>;
}

/** 模型端口。规划可选（有确定性兜底），合成必需。 */
export interface KbLlmPort {
  /** 返回 null 表示规划不可用，调用方退回确定性规划。 */
  plan?(question: string): Promise<QaPlan | null>;
  synthesize(input: {
    readonly question: string;
    readonly context: string;
    readonly facet: QaFacet;
  }): Promise<string>;
}

/* ══════════════════════ 确定性规划（兜底 & 单测主路） ══════════════════════ */

const PROTAGONIST_WORDS = ["主角", "主人公", "男主", "女主", "主要人物", "核心人物", "谁是主要"];
const ARC_WORDS = ["发展", "成长", "经历", "变化", "轨迹", "弧线", "怎么一路", "历程", "转变"];
const RELATION_WORDS = ["关系", "身边", "谁认识", "亲属", "敌人", "盟友", "势力归属", "和谁"];
const STRUCTURE_WORDS = ["几卷", "分卷", "结构", "大纲", "循环", "卷纲", "章节划分", "整体", "脉络", "多少章"];
const FORESHADOW_WORDS = ["伏笔", "埋了", "回收", "坑", "呼应", "铺垫"];
const DOSSIER_WORDS = ["是谁", "什么人", "档案", "介绍", "来头", "身份", "简介", "什么样的人"];

/** 从「第30章」「30章」「chapter 30」里抠章号。 */
export function extractChapterNumbers(question: string): ReadonlyArray<number> {
  const found = new Set<number>();
  const patterns = [/第\s*(\d+)\s*章/g, /(\d+)\s*章/g, /chapter\s*(\d+)/gi];
  for (const pattern of patterns) {
    for (const match of question.matchAll(pattern)) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n > 0) found.add(n);
    }
  }
  return [...found].sort((a, b) => a - b);
}

/**
 * 不依赖模型的规划。
 *
 * 存在的意义有两层：模型不可用时问答仍然能用（降级而不是挂掉），
 * 以及让「问句 → facet」这条分诊逻辑**可被确定性单测钉死**。
 */
export function planDeterministically(question: string): QaPlan {
  const q = question.toLowerCase();
  const hit = (words: ReadonlyArray<string>) => words.some((w) => question.includes(w) || q.includes(w));
  const chapterNumbers = extractChapterNumbers(question);
  const wantsProtagonist = hit(PROTAGONIST_WORDS);

  // 顺序即优先级：越具体的意图越先判。「主角的发展过程」应当落到 arc 而不是 dossier。
  const facet: QaFacet =
    hit(FORESHADOW_WORDS) ? "foreshadow"
    : hit(ARC_WORDS) ? "entity-arc"
    : hit(RELATION_WORDS) ? "entity-relations"
    : hit(STRUCTURE_WORDS) ? "structure"
    // 章号要在 dossier 之前判，否则「第30章讲了什么」会被「什么人」之类的词抢走。
    : chapterNumbers.length > 0 ? "chapter"
    : (wantsProtagonist || hit(DOSSIER_WORDS)) ? "entity-dossier"
    : "semantic";

  return {
    facet,
    entityHints: extractEntityHints(question),
    chapterNumbers,
    wantsProtagonist,
  };
}

/**
 * 从问句里粗抠可能的实体名。
 *
 * 中文不分词，「朱慈的发展过程」是一整串连续汉字——直接取整串永远抠不出「朱慈」。
 * 所以这里对每段连续汉字滑窗取 2~4 字的候选（人名/势力名基本都在这个长度），
 * 长的优先。
 *
 * 故意做得宽松——**抠错没关系**，因为后面一律要拿去图谱解析，落不了地的自然被丢掉。
 * 抠漏才是真问题（用户问的角色查不到），所以宁滥勿缺。
 */
export function extractEntityHints(question: string): ReadonlyArray<string> {
  const hints = new Set<string>();

  // 《书名号》里的、以及英文专名：这两类边界明确，直接整取。
  for (const m of question.matchAll(/[《「【]([^》」】]{1,20})[》」】]/g)) hints.add(m[1]!);
  for (const m of question.matchAll(/\b[A-Z][a-zA-Z]{2,}\b/g)) hints.add(m[0]);

  for (const run of question.match(/[一-龥]+/g) ?? []) {
    // 停用词/虚词当**分词标记**用：先把它们占掉的字标记为「已消耗」，
    // 剩下的连续片段才是名字的候选区。
    //
    // 为什么不直接黑名单过滤候选：滑窗会切出跨词边界的碎片。「发展过程」里的
    // 「展过」既不含「发展」也不含「过程」，任何"候选包含停用词就丢"的规则都拦不住它，
    // 而这种碎片是列不完的。改成标记位置，跨边界的窗口自然全部落在消耗区里。
    const consumed = new Array<boolean>(run.length).fill(false);
    for (const stop of SEGMENT_MARKERS) {
      let at = run.indexOf(stop);
      while (at !== -1) {
        for (let i = at; i < at + stop.length; i += 1) consumed[i] = true;
        at = run.indexOf(stop, at + 1);
      }
    }

    // 长的先来：「朱慈烺」应当排在「朱慈」前面，解析时优先命中全名。
    for (let size = MAX_NAME_LENGTH; size >= MIN_NAME_LENGTH; size -= 1) {
      for (let i = 0; i + size <= run.length; i += 1) {
        let overlaps = false;
        for (let k = i; k < i + size; k += 1) {
          if (consumed[k]) { overlaps = true; break; }
        }
        if (overlaps) continue;
        hints.add(run.slice(i, i + size));
        if (hints.size >= MAX_HINTS) return [...hints];
      }
    }
  }
  return [...hints];
}

const MIN_NAME_LENGTH = 2;
const MAX_NAME_LENGTH = 4;
/** 候选上限——防止长问句把解析查询撑爆。 */
const MAX_HINTS = 24;
/** 虚词：出现在候选里就说明切错了边界。 */
const PARTICLES = ["的", "了", "是", "和", "与", "在", "有", "吗", "呢", "个", "这", "那", "什", "么", "谁"];

/**
 * 高频功能词。抠名字时**凡是包含这些片段的候选一律丢掉**。
 *
 * 代价是「关系户」这类含停用词的真名字会被误伤，但这类名字极少，
 * 而滑窗噪声是每一句都有——两害相权取其轻。
 */
const STOP_RUNS = new Set([
  "主角", "主人公", "男主", "女主", "是谁", "什么", "哪些", "怎么", "为什么", "这本",
  "这书", "本书", "小说", "故事", "内容", "介绍", "档案", "资料", "信息", "总结",
  "发展", "成长", "经历", "过程", "变化", "轨迹", "关系", "身份", "来头", "简介",
  "伏笔", "回收", "结构", "大纲", "循环", "卷纲", "章节", "多少", "几卷", "人物",
  "角色", "势力", "能力", "目标", "冲突", "帮我", "告诉", "分析", "讲了", "说说",
  "一下", "他的", "她的", "它的", "的人", "有没有", "可以", "能否", "如何", "怎样",
]);

/**
 * 分词标记 = 停用词 + 虚词。命中的位置视为「不可能是名字的一部分」。
 * 长的先标记，便于推理（结果与顺序无关）。
 */
const SEGMENT_MARKERS: ReadonlyArray<string> = [...STOP_RUNS, ...PARTICLES]
  .sort((a, b) => b.length - a.length);

/* ══════════════════════ 上下文装配 ══════════════════════ */

/** 一条可溯源的引用。前端点它要能跳到原文。 */
export interface QaCitation {
  readonly index: number;
  readonly kind: "档案" | "章节" | "循环" | "大卷" | "大纲" | "伏笔" | "关系" | "原文";
  readonly label: string;
  readonly detail: string;
  readonly chapterNumber?: number;
}

export interface QaContext {
  readonly facet: QaFacet;
  /** 真正落地的实体（解析后）。 */
  readonly entities: ReadonlyArray<EntityRef>;
  readonly citations: ReadonlyArray<QaCitation>;
  /** 拼给模型的上下文文本，每块带 [编号] 对应 citations。 */
  readonly contextText: string;
}

export interface QaAnswer {
  readonly answer: string;
  readonly facet: QaFacet;
  readonly citations: ReadonlyArray<QaCitation>;
  /** 没有任何事实可依时为 true——此时 answer 是「知识库里没有」而非模型编的。 */
  readonly empty: boolean;
}

export interface KbQaPorts {
  readonly graph: KbGraphPort;
  readonly semantic?: KbSemanticPort;
  readonly llm: KbLlmPort;
}

export interface KbQaOptions {
  /** Per-call context budget; every selected passage is processed across batches. */
  readonly contextCharacters?: number;
  /** 出场轨迹最多取几站——长书的主角能有上千章出场，全塞进上下文会爆。 */
  readonly timelineLimit?: number;
  /** 语义佐证条数。 */
  readonly evidenceLimit?: number;
}

const DEFAULT_TIMELINE_LIMIT = 40;
const DEFAULT_EVIDENCE_LIMIT = 4;

/**
 * 解析实体：把规划器猜的名字落到图谱上。
 *
 * 问「主角」这类不点名的问法时，退化成按剧情权重取头部——这是拆书专门维护
 * `plot_weight` 的用处。
 */
export async function resolveEntities(
  plan: QaPlan,
  graphId: string,
  graph: KbGraphPort,
): Promise<ReadonlyArray<EntityRef>> {
  const resolved = plan.entityHints.length > 0
    ? await graph.resolveEntities(graphId, plan.entityHints)
    : [];
  if (plan.wantsProtagonist) {
    const characters = resolved.filter(entity => entity.type.toLowerCase() === "character");
    return characters.length ? characters : graph.topEntities(graphId, 3);
  }
  if (resolved.length > 0) return resolved;
  // 点名解析不到，但问的是「主角」——按权重兜底。
  return [];
}

/**
 * 按 facet 去图谱取数，装配成带编号引用的上下文。
 *
 * 这是模块的心脏：**哪个问题该查什么**全在这儿。
 */
export async function assembleContext(input: {
  readonly plan: QaPlan;
  readonly graphId: string;
  readonly question: string;
  readonly ports: KbQaPorts;
  readonly options?: KbQaOptions;
}): Promise<QaContext> {
  const { plan, graphId, question, ports } = input;
  const timelineLimit = input.options?.timelineLimit ?? DEFAULT_TIMELINE_LIMIT;
  const evidenceLimit = input.options?.evidenceLimit ?? DEFAULT_EVIDENCE_LIMIT;

  const citations: QaCitation[] = [];
  const blocks: string[] = [];
  const push = (
    kind: QaCitation["kind"],
    label: string,
    detail: string,
    chapterNumber?: number,
  ) => {
    const index = citations.length + 1;
    citations.push({
      index, kind, label, detail,
      ...(chapterNumber === undefined ? {} : { chapterNumber }),
    });
    blocks.push(`[${index}] ${kind} · ${label}\n${detail}`);
  };

  const entities = plan.facet.startsWith("entity")
    ? await resolveEntities(plan, graphId, ports.graph)
    : [];

  switch (plan.facet) {
    case "entity-dossier": {
      for (const entity of entities.slice(0, 3)) {
        const dossier = await ports.graph.entityDossier(graphId, entity.name, entity.agentUid);
        if (dossier) push("档案", dossier.name, formatDossier(dossier));
      }
      break;
    }

    case "entity-arc": {
      // 发展过程 = 档案里的 growth（结论） + 出场轨迹（过程）。
      // 两个都要：只给 growth 是一句空泛总结，只给轨迹是一堆流水账。
      for (const entity of entities.slice(0, 2)) {
        const dossier = await ports.graph.entityDossier(graphId, entity.name, entity.agentUid);
        if (dossier) push("档案", dossier.name, formatDossier(dossier));
        const timeline = await ports.graph.entityTimeline(graphId, entity.name, timelineLimit, entity.agentUid);
        if (timeline.length > 0) {
          push(
            "章节",
            `${entity.name} 的出场轨迹（${timeline.length} 站，共出场 ${entity.appearanceCount} 章）`,
            formatTimeline(timeline),
            timeline[0]!.chapter,
          );
        }
      }
      break;
    }

    case "entity-relations": {
      for (const entity of entities.slice(0, 3)) {
        const relations = await ports.graph.entityRelations(graphId, entity.name, entity.agentUid);
        if (relations.length > 0) {
          push(
            "关系",
            `${entity.name} 的关系网（${relations.length} 条）`,
            relations.map((r) => `${r.from} —[${r.type}]→ ${r.to}${r.description ? `（${r.description}）` : ""}`).join("\n"),
          );
        }
        const dossier = await ports.graph.entityDossier(graphId, entity.name, entity.agentUid);
        if (dossier?.relationships) push("档案", `${dossier.name} · 关系描述`, dossier.relationships);
      }
      break;
    }

    case "structure": {
      const view = await ports.graph.structure(graphId);
      // 一卷一循环都没有，多半是脉络师还没跑，而不是「这本书真的分 0 卷」。
      // 不点破的话模型会一本正经地答「分 0 卷」——听起来像事实，其实是误导，
      // 危害和幻觉是一个量级的。
      if (view.arcs.length === 0 && view.cycles.length === 0) {
        push(
          "大纲",
          "结构尚未产出",
          `这本书的图谱里还没有卷（Arc）和循环（Cycle）——说明拆书还没走到脉络师那一关，`
          + `不是这本书没有分卷。已入库章节 ${view.chapterCount} 章。`
          + `回答时必须说明「尚未拆出卷结构」，不要说「分 0 卷」。`,
        );
      }
      push(
        "大纲",
        `全书概览`,
        [
          `题材：${view.genre || "未定"}`,
          `金手指：${view.goldFinger || "无"}`,
          view.storyFrame ? `故事框架：${view.storyFrame}` : `世界观：${view.worldviewSeed || "未定"}`,
          view.bookRules && `硬规则：${view.bookRules}`,
          view.coreConflict && `核心冲突：${view.coreConflict}`,
          view.protagonist && `主角：${view.protagonist}`,
          view.antagonist && `对立面：${view.antagonist}`,
          `总章数：${view.chapterCount}`,
          `大卷 ${view.arcs.length} 卷 / 循环 ${view.cycles.length} 个`,
        ].filter(Boolean).join("\n"),
      );
      for (const arc of view.arcs) {
        push("大卷", `${arc.name}${arc.title ? ` · ${arc.title}` : ""}（${arc.chapterRange}）`,
          [
            arc.goal && `目标：${arc.goal}`,
            arc.stageGoal && `在全书里的位置：${arc.stageGoal}`,
            arc.coreConflict && `核心矛盾：${arc.coreConflict}`,
            arc.startState && `卷首处境：${arc.startState}`,
            arc.endState && `卷末处境：${arc.endState}`,
            arc.turningPoint && `关键转折：${arc.turningPoint}`,
            arc.remainingGoal && `遗留问题：${arc.remainingGoal}`,
            arc.region && `主场景：${arc.region}`,
          ].filter(Boolean).join("\n") || "—");
      }
      // 已查询出的循环全部进入资料；模型预算由分批处理控制。
      for (const cycle of view.cycles) {
        push("循环", `${cycle.title}（${cycle.chapterStart}-${cycle.chapterEnd}章）`,
          [
            cycle.summary,
            cycle.goal && `目标：${cycle.goal}`,
            cycle.coreConflict && `核心冲突：${cycle.coreConflict}`,
            cycle.startState && `起始状态：${cycle.startState}`,
            cycle.escalations && `升级过程：${cycle.escalations}`,
            cycle.midpointReversal && `中点反转：${cycle.midpointReversal}`,
            cycle.climax && `高潮：${cycle.climax}`,
            cycle.settlement && `结算：${cycle.settlement}`,
            cycle.endState && `结束状态：${cycle.endState}`,
            cycle.nextHook && `留给下一段的钩子：${cycle.nextHook}`,
          ].filter(Boolean).join("\n"),
          cycle.chapterStart);
      }
      for (const outline of view.outlines) {
        push("大纲", `${outline.kind} · ${outline.title}`, outline.summary);
      }
      break;
    }

    case "chapter": {
      const cards = await ports.graph.chapters(graphId, plan.chapterNumbers);
      for (const card of cards) {
        push("章节", `第${card.number}章${card.title ? ` ${card.title}` : ""}`, formatChapter(card), card.number);
      }
      break;
    }

    case "foreshadow": {
      const named = plan.entityHints.length > 0
        ? (await ports.graph.resolveEntities(graphId, plan.entityHints))[0]?.name
        : undefined;
      const items = await ports.graph.foreshadows(graphId, named);
      for (const f of items) {
        push(
          "伏笔",
          `${f.title}（${f.status}）`,
          [
            f.setup && `埋：${f.setup}`,
            f.payoff && `收：${f.payoff}`,
            f.chapterStart !== null && `章节：${f.chapterStart}${f.chapterEnd !== null ? `-${f.chapterEnd}` : ""}`,
          ].filter(Boolean).join("\n"),
          f.chapterStart ?? undefined,
        );
      }
      break;
    }

    case "semantic":
      break;
  }

  // 辅路：补原文佐证。结构化已经很厚时就不补了——上下文预算要留给答案本身。
  const needsEvidence = plan.facet === "semantic" || citations.length < 3;
  if (needsEvidence && ports.semantic) {
    const hits = await ports.semantic
      .search({ graphId, query: question, limit: evidenceLimit })
      .catch(() => []);
    for (const hit of hits) {
      push("原文", hit.title || `片段 ${hit.id}`, hit.text, hit.chapterNumber);
    }
  }

  return { facet: plan.facet, entities, citations, contextText: blocks.join("\n\n") };
}

function formatDossier(d: EntityDossier): string {
  return [
    `类型：${d.type}${d.agentType ? ` · ${d.agentType}` : ""}`,
    d.agentUid && `Agent UID：${d.agentUid}`,
    ...(d.media?.media.map(media => `${media.mediaType} #${media.id ?? "legacy"}${media.isPrimary ? "（主形象）" : ""}：${media.url ?? media.voiceRef ?? ""}${media.mediaType === "image" && !media.isOriginal ? "（旧头像／参考件）" : ""}`) ?? []),
    d.aliases.length > 0 && `别名：${d.aliases.join("、")}`,
    `分量：${d.tier}（剧情权重 ${d.plotWeight}）`,
    d.firstChapter !== null && `首次登场：第 ${d.firstChapter} 章`,
    d.appearanceCount > 0 && `出场章数：${d.appearanceCount}`,
    d.summary && `一句话：${d.summary}`,
    d.persona && `性格：${d.persona}`,
    d.appearance && `外貌：${d.appearance}`,
    d.bio && `背景：${d.bio}`,
    d.goal && `目标：${d.goal}`,
    d.conflict && `冲突：${d.conflict}`,
    d.abilities && `能力：${d.abilities}`,
    d.relationships && `关系：${d.relationships}`,
    d.growth && `成长弧线：${d.growth}`,
    d.flowTags.length > 0 && `标签：${d.flowTags.join("、")}`,
  ].filter(Boolean).join("\n");
}

function formatTimeline(entries: ReadonlyArray<TimelineEntry>): string {
  return entries
    .map((e) => {
      const head = `第${e.chapter}章${e.chapterTitle ? ` ${e.chapterTitle}` : ""}`;
      const tail = [
        e.cycleTitle && `【${e.cycleTitle}】`,
        e.climaxLevel && e.climaxLevel !== "none" && `爽点:${e.climaxLevel}`,
      ].filter(Boolean).join(" ");
      return `${head}${tail ? ` ${tail}` : ""}：${e.summary}`;
    })
    .join("\n");
}

function formatChapter(card: ChapterCard): string {
  return [
    card.summary,
    card.purpose && `本章目的：${card.purpose}`,
    card.cast.length > 0 && `出场：${card.cast.join("、")}`,
    card.events.length > 0 && `事件：${card.events.join("；")}`,
    card.stateChanges.length > 0 && `状态变化：${card.stateChanges.join("；")}`,
    card.hooks.length > 0 && `章末钩子：${card.hooks.join("；")}`,
    card.nextBridge && `衔接下一章：${card.nextBridge}`,
  ].filter(Boolean).join("\n");
}

/* ══════════════════════ 主入口 ══════════════════════ */

export const KB_QA_SYSTEM_PROMPT = [
  "你是小说知识库的问答助手。下面给出的是从这本书的知识图谱里**精确查出来**的事实，",
  "以及少量原文佐证。请据此回答用户的问题。",
  "",
  "规则：",
  "- 中文、Markdown、结论先行，再分点展开；",
  "- 每个论断后面加 [编号] 引用，编号对应下面的资料块；",
  "- **只用资料里的信息**。资料没提到的一律说「知识库里没有记录」，不要推测、不要补全、不要用常识填空；",
  "- 涉及顺序的问题（发展过程、时间线）严格按章号从小到大讲，不要重排；",
  "- 数字（出场章数、卷数）直接引用资料里的数，不要自己数、不要估算。",
].join("\n");

/**
 * 问一句，答一句。
 *
 * @param graphId 这本书的图谱 id——**必传**，问答一律按书限定。
 */
export async function askKnowledgeBase(input: {
  readonly question: string;
  readonly graphId: string;
  readonly ports: KbQaPorts;
  readonly options?: KbQaOptions;
}): Promise<QaAnswer> {
  const question = input.question.trim();
  if (!question) {
    return { answer: "请输入问题。", facet: "semantic", citations: [], empty: true };
  }

  // 规划：模型优先，不可用/出错就退回确定性规划。降级而不是挂掉。
  let plan: QaPlan | null = null;
  if (input.ports.llm.plan) {
    plan = await input.ports.llm.plan(question).catch(() => null);
  }
  plan ??= planDeterministically(question);

  const context = await assembleContext({
    plan, graphId: input.graphId, question, ports: input.ports, options: input.options,
  });

  // 两路都空——直说没有。这里绝不能调模型「尽力答一下」，那答出来的必然是编的。
  if (context.citations.length === 0) {
    return {
      answer: notFoundMessage(plan),
      facet: plan.facet,
      citations: [],
      empty: true,
    };
  }

  const requestedBudget = input.options?.contextCharacters ?? 12_000;
  const budget = Number.isFinite(requestedBudget) ? Math.max(500, Math.floor(requestedBudget)) : 12_000;
  const synthesize = (part: string, partial = false) => input.ports.llm.synthesize({
    question: partial ? `${question}\n本次只处理完整资料中的一部分：提炼与问题相关的事实，保留原始[编号]引用和章序；不要把片段缺失当作全书没有。` : question,
    facet: plan.facet,
    context: part,
  });
  let answer: string;
  if (context.contextText.length <= budget) answer = await synthesize(context.contextText);
  else {
    const notes: string[] = [];
    for (const citation of context.citations) {
      const header = `[${citation.index}] ${citation.kind} · ${citation.label}\n`;
      const partBudget = Math.max(100, budget - header.length);
      for (let start = 0; start < citation.detail.length;) {
        let end = Math.min(citation.detail.length, start + partBudget);
        if (end < citation.detail.length && /[\uD800-\uDBFF]/.test(citation.detail[end - 1]!)) end--;
        notes.push(await synthesize(header + citation.detail.slice(start, end), true));
        start = end;
      }
    }
    const combined = notes.join("\n\n");
    // If summaries are still large, return every part rather than truncating facts again.
    answer = combined.length <= budget ? await synthesize(combined) : combined;
  }

  return { answer, facet: plan.facet, citations: context.citations, empty: false };
}

/* ══════════════════════ 角色档案页 ══════════════════════ */

/**
 * 一个角色的完整视图 —— 「查主角的发展过程、档案信息」这个需求的一次性组装。
 *
 * 六块拼成一页：档案（14 字段）、出场轨迹（按章号有序）、关系网、
 * 参与的循环、身上的伏笔、出场统计。全部来自图谱结构化查询——
 * 这一页没有一个字是检索猜的。
 */
export interface CharacterDossierView {
  readonly dossier: EntityDossier;
  readonly timeline: ReadonlyArray<TimelineEntry>;
  readonly relations: ReadonlyArray<RelationEdge>;
  /** 参与过的循环名（按轨迹推导，有序去重）。 */
  readonly cycles: ReadonlyArray<string>;
  /** 提到该角色的伏笔。 */
  readonly foreshadows: ReadonlyArray<ForeshadowCard>;
}

/**
 * 组装角色档案页。名字先经图谱解析（别名也能落到本体），解析不到返回 null——
 * 上层照实说「没有这个角色」，不猜。
 */
export async function buildCharacterDossier(input: {
  readonly graphId: string;
  readonly name: string;
  readonly graph: KbGraphPort;
  readonly timelineLimit?: number;
  readonly agentUid?: string;
}): Promise<CharacterDossierView | null> {
  const { graph, graphId } = input;
  const resolved = input.agentUid && graph.resolveEntityByAgentUid
    ? await graph.resolveEntityByAgentUid(graphId, input.agentUid) : (await graph.resolveEntities(graphId, [input.name]))[0];
  if (!resolved) return null;

  const [dossier, timeline, relations, foreshadows] = await Promise.all([
    graph.entityDossier(graphId, resolved.name, resolved.agentUid),
    graph.entityTimeline(graphId, resolved.name, input.timelineLimit ?? DEFAULT_TIMELINE_LIMIT, resolved.agentUid),
    graph.entityRelations(graphId, resolved.name, resolved.agentUid),
    graph.foreshadows(graphId, resolved.name),
  ]);
  if (!dossier) return null;

  // 参与循环从轨迹推导：有序去重，保持剧情顺序。
  const cycles: string[] = [];
  for (const entry of timeline) {
    if (entry.cycleTitle && !cycles.includes(entry.cycleTitle)) cycles.push(entry.cycleTitle);
  }

  return { dossier, timeline, relations, cycles, foreshadows };
}

function notFoundMessage(plan: QaPlan): string {
  if (plan.facet.startsWith("entity") && plan.entityHints.length > 0) {
    const shown = topHints(plan.entityHints, 3);
    return `这本书的知识库里没有找到${shown.length > 0 ? `「${shown.join("、")}」相关的` : ""}角色或势力。`
      + `可能是名字不对，也可能这本书还没拆到设定师那一关。`;
  }
  if (plan.facet === "chapter" && plan.chapterNumbers.length > 0) {
    return `知识库里没有第 ${plan.chapterNumbers.join("、")} 章的记录。`;
  }
  return "这本书的知识库里没有找到相关内容。";
}

/**
 * 报错时只列最像名字的几个候选。
 *
 * n-gram 抠出来的候选互相包含（「朱慈烺」「朱慈」「慈烺」），全列出来像乱码，
 * 用户看了只会更困惑。留下不被别人包含的那些（最长的），再截几个。
 */
function topHints(hints: ReadonlyArray<string>, max: number): ReadonlyArray<string> {
  const maximal = hints.filter(
    (hint) => !hints.some((other) => other !== hint && other.includes(hint)),
  );
  return (maximal.length > 0 ? maximal : hints).slice(0, max);
}
