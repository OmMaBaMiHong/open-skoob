/**
 * 拆书专家团 —— 六师的职责、规则、边界与门禁。
 *
 * 与写书六师（规划→编排→执笔→审校→修订→结算）对齐，拆书是 `存→测→读→理→拆→验`。
 * 每位师傅只做一件事，做完立刻被**回读验收**；不合格当场停，不许往下跑。
 *
 * 为什么要有这份注册表：
 *   《苟在初圣魔门当人材》1440 章拆了几小时、353 步全绿，产出却是
 *   智能体 0 个、关系边 0 条、设定 0 条、章纲不落库。根因不是某个 bug——
 *   是**没有任何一处在问「东西真的进去了吗」**。每步只校验自己的返回值合不合
 *   schema，没有一步回读确认落库结果。
 *
 * 所以这里把三样东西钉死，而且都是**可执行的**，不是注释：
 *   1. 每位师傅的职责边界（谁该产出什么、不该碰什么）；
 *   2. 每一关的门禁（{@link DECONSTRUCTION_GATES}，纯函数，可单测）；
 *   3. 失败动作（停 / 重试 / 告警——不允许"没产出但继续"）。
 *
 * 门禁全部是**确定性断言**，判据来自回读数据库与对象存储得到的
 * {@link DeconstructionFacts}，没有一条依赖模型判断——再叫一个模型去"审核"
 * 只会多一层似是而非。
 */
import { relationCategoryPromptDoc, isRelationCategory } from "./relation-categories.js";
import { classifyRelationTerm } from "./relation-lexicon.js";
import { z } from "zod";
import { currentVocabulary } from "./vocabulary.js";
import {
  NOVEL_ENTITY_TYPES, NOVEL_RELATION_TYPES, ENTITY_TYPE_NAMES, type EntityTypeName,
} from "./masters-seed.js";

/**
 * 种子常量按原名再导出，调用方不用改 import。
 *
 * 但注意语义已经变了：它们现在是**出厂种子**，不是运行时词表。
 * 要当前词表请用 `currentVocabulary()` / `relationTypeNames()`。
 */
export { NOVEL_ENTITY_TYPES, NOVEL_RELATION_TYPES, ENTITY_TYPE_NAMES };
export type { EntityTypeName };

// ---------------------------------------------------------------------------
// 一、六师
// ---------------------------------------------------------------------------

/** 拆书阶段。与 `book_catalog.stage` 词表一一对应。 */
export const DECONSTRUCTION_STAGE_IDS = [
  "pending",
  "stored",
  "indexed",
  "opening",
  "graph_ready",
  "chaptering",
  "outlining",
  "extracting",
  "profiling",
  "auditing",
  "ready",
  "failed",
] as const;
export type DeconstructionStage = (typeof DECONSTRUCTION_STAGE_IDS)[number];

/** One real cost-ledger execution; source/workflow identity can span many executions. */
export type DeconstructionExecutionStatus = "running" | "completed" | "partial" | "failed";
export interface DeconstructionExecutionOrigin {
  readonly sessionId: string;
  readonly runId: string;
  readonly callId: string;
}
export interface DeconstructionExecution {
  readonly id: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly status: DeconstructionExecutionStatus;
  /** Null when the source has moved to another execution or has no corresponding pause state. */
  readonly paused?: boolean | null;
  readonly origin?: DeconstructionExecutionOrigin;
  readonly operation?: { readonly label: string; readonly detail?: string; readonly at: string;
    readonly stage?: string; readonly kind?: string };
}


/** 六师 id（与写书的 planner/composer/writer/auditor/reviser 同级概念）。 */
export const DECONSTRUCTION_MASTER_IDS = [
  "archivist",
  "cartographer",
  "opener",
  "ontologist",
  "chronicler",
  "weaver",
  "loremaster",
  "auditor",
] as const;
export type DeconstructionMasterId = (typeof DECONSTRUCTION_MASTER_IDS)[number];

export const DeconstructionMasterSchema = z.object({
  id: z.enum(DECONSTRUCTION_MASTER_IDS),
  /** 中文称谓（前端展示：「正在由纪事师拆章纲 856/1440」）。 */
  name: z.string().min(1),
  /** 一句话职责。 */
  duty: z.string().min(1),
  /** 负责推进到哪些 stage（按顺序）。 */
  stages: z.array(z.enum(DECONSTRUCTION_STAGE_IDS)).min(1),
  /** 工程输入：从哪里读。 */
  inputs: z.array(z.string().min(1)).min(1),
  /** 工程产出：写到哪里。产出没落到这些地方就是没干活。 */
  outputs: z.array(z.string().min(1)).min(1),
  /** 规则：必须做的事。 */
  rules: z.array(z.string().min(1)).min(1),
  /** 边界：**不该碰**的事。越界比不干活更难排查。 */
  boundaries: z.array(z.string().min(1)).min(1),
  /** 这一关的门禁 id（对应 {@link DECONSTRUCTION_GATES}）。 */
  gates: z.array(z.string().min(1)),
  /** 门禁不过时怎么办。 */
  onFail: z.enum(["stop", "retry-then-stop"]),
  /**
   * 面向用户的说法。
   *
   * 上面的 duty / inputs / outputs / rules / boundaries 是**工程契约**：
   * 它们要精确到表名与字段，既给人看也给模型看——「PG book_catalog：
   * stage=stored」这种写法在那里是对的，改成白话反而会让实现走样。
   *
   * 但那套东西不该出现在 C 端页面上。用户想知道的是「这一步在干嘛、
   * 我能拿到什么」，不是我们往哪张表写了什么。所以另起一套：
   * 同一位师傅，两种说法，各自服务各自的读者。
   */
  display: z.object({
    /** 一句话，用户视角。 */
    duty: z.string().min(1),
    /** 这一关结束后，用户手上多了什么。用他能理解的词，不出现表名。 */
    delivers: z.array(z.string().min(1)).min(1),
  }),
}).strict();
export type DeconstructionMaster = z.infer<typeof DeconstructionMasterSchema>;

const RAW_MASTERS: DeconstructionMaster[] = [
  {
    id: "archivist",
    name: "入库师",
    duty: "先在 Postgres 立模板户口，再把母本存进对象存储——从此这本书在平台上有身份、有原文。",
    stages: ["stored"],
    inputs: ["用户上传的原始文件（txt/epub）", "书名 / 作者 / 上传人"],
    outputs: [
      "PG book_catalog：进入状态机（stage=stored）",
      "PG asset：模板记录（type=book, origin=deconstructed, lifecycle=building）",
      "对象存储：{slug}/{sourceRevision}/chapters/*.md",
      "对象存储：{slug}/{sourceRevision}/manifest.json（含逐章 sha256）",
    ],
    rules: [
      "顺序不能反：先 PG 立户口，后 MinIO 存母本，最后才允许创建工作流。",
      "sourceRevision = sha256(规范化全文)；换版本进新前缀，绝不覆盖旧版本。",
      "上传完必须回读 manifest 校验章数，并抽样 GET 比对 sha256。",
      "PG 写失败即中止——状态的唯一事实源写不进去，这次拆书就是不可见的。",
    ],
    boundaries: [
      "不调用任何模型：这一关零模型开销，纯 IO。",
      "不做章节内容理解，只做编码规范化与切分。",
      "不允许在对象存储未配置时静默降级——必须拒绝接收上传。",
      "不允许把本地磁盘当权威源：磁盘删掉后必须能从对象存储重建。",
    ],
    gates: ["source-manifest-present", "source-chapters-match"],
    onFail: "stop",
    display: {
      duty: "把你的书收进来，原文原样存好。",
      delivers: [
        "这本书在平台上有了自己的位置",
        "原文完整留底，之后每一条拆解都能翻回原句核对",
      ],
    },
  },
  {
    id: "cartographer",
    name: "测绘师",
    duty: "量出这本书的骨架：多少章、多少卷、每章在原文的哪个字节区间。",
    stages: ["indexed"],
    inputs: ["对象存储上的母本 + manifest"],
    outputs: ["对象存储：index.v2.json（每章 id/章号/标题/路径/偏移/contentSha256）", "PG：stage=indexed"],
    rules: [
      "每章必须带 contentSha256，且与 manifest 中该章一致——溯源链靠它。",
      "章号必须连续、无重复、无空洞。",
      "偏移区间必须连续且互不重叠。",
      "识别不到显式卷结构时**必须显式告警**并写进验收报告。",
    ],
    boundaries: [
      "不调用模型：切分与测绘是确定性的。",
      "不臆造卷：没有卷信息就如实报告「未识别到卷结构」，不静默退化成「1 卷盖全书」。",
      "不改写母本：母本在 Stage 0 之后就是只读的。",
    ],
    gates: ["index-chapters-match", "index-volumes-declared"],
    onFail: "stop",
    display: {
      duty: "量一遍这本书的骨架：多少章、多少卷、每章从哪到哪。",
      delivers: [
        "全书章节目录",
        "卷的划分（没有分卷的书会如实告诉你）",
      ],
    },
  },
  {
    id: "opener",
    name: "开卷师",
    duty: "只读黄金三章，定下这本书是什么书：题材、风格、世界底子、金手指、主角亮相、第一个钩子。",
    stages: ["opening"],
    inputs: ["index.v2.json 的前 3 章原文"],
    outputs: [
      "Neo4j：Graph.opening（题材/细分/时代/力量体系/金手指/主角亮相/开篇钩子）",
      "Neo4j：Graph.style（人称/叙事距离/句子节奏/对话密度）",
      "Neo4j：Graph.worldview_seed（世界观初稿，后续章节增量补充）",
      "PG：stage=opening",
    ],
    rules: [
      "只读前 3 章，不读全书——这一关要的是「定调」，读多了会被后期剧情带偏。",
      "题材与细分按原书实际写法保存，未见过的类型新增资产定义，未判定允许留空。",
      "金手指没有就如实报「无」，不许硬凑——没有金手指的书是存在的。",
      "世界观这里只出**初稿**：网文的世界观是在剧情推进中自然铺开的，前 3 章给不全。",
    ],
    boundaries: [
      "不抽实体：那是设定师的活，这一关只认「主角是谁、怎么出场的」。",
      "不做剧情摘要：章纲是纪事师的活。",
      "不下结论说这本书好不好——拆书是提取，不是书评。",
    ],
    gates: ["opening-assets-stored"],
    onFail: "retry-then-stop",
    display: {
      duty: "先读前三章，弄清这是一本什么书。",
      delivers: [
        "题材与风格：仙侠还是都市、第几人称、什么调子",
        "世界底子：时代背景、力量体系、社会秩序",
        "开篇手法：主角怎么亮相的、金手指是什么、第一个钩子埋在哪",
      ],
    },
  },
  {
    id: "ontologist",
    name: "本体师",
    duty: "先把图谱立起来——Graph 节点、领域本体、卷骨架、章骨架，后面每一步往里填。",
    stages: ["graph_ready"],
    inputs: ["index.v2.json"],
    outputs: [
      "Neo4j：Graph 节点",
      "Neo4j：EntityType × 7 / RelationType × 12（受控词表）",
      "Neo4j：Volume 节点 + HAS_VOLUME 边",
      "Neo4j：Chapter 骨架节点 + HAS_CHAPTER 边（先不含摘要）",
      "PG：stage=graph_ready",
    ],
    rules: [
      "预置类型用于图谱结构与检索；原书发现的新设定和关系须保留原始分类并登记写法库，不得因词表缺失拒收。",
      "Chapter 主键统一为 (graph_id, number)——不再有 chapter_num 那一套。",
      "建完必须回读断言：Graph=1、EntityType≥7、RelationType≥12、Chapter 数=索引章数。",
      "所有写操作失败必须抛出，不允许 catch 掉。",
    ],
    boundaries: [
      "不调用模型：本体是预置的，不是生成的。",
      "不写任何内容字段（摘要/正文/画像）——那是后面三位的活。",
      "不跨书写数据：所有节点必须带 graph_id 作用域。",
    ],
    gates: ["graph-node-present", "ontology-installed", "chapter-skeleton-complete", "volume-skeleton-complete"],
    onFail: "retry-then-stop",
    display: {
      duty: "先把空的知识图谱搭起来，后面每一步往里填。",
      delivers: [
        "一张属于这本书的知识图谱",
        "角色、势力、地点等七类身份，和它们之间十二种关系的定义",
      ],
    },
  },
  {
    id: "chronicler",
    name: "纪事师",
    duty: "逐章读原文，出章纲，并**立刻写回 Chapter 节点**。",
    stages: ["chaptering"],
    inputs: ["index.v2.json", "对象存储原文（按 offset 读片段，不整本灌）"],
    outputs: ["Neo4j：Chapter.summary / events / hooks / rhythm", "PG：stage=chaptering + stage_done/stage_total"],
    rules: [
      "按 token 预算分批，不按固定章节数——章长差异极大。",
      "每批跑完立刻写图谱并回读校验，不攒到最后。",
      "每张章卡必须带 evidenceRefs，且能在索引里解析到。",
      "进度实时写 PG（stage_done/stage_total），前端要看得到 856/1440。",
    ],
    boundaries: [
      "不抽实体、不抽关系——那是设定师的活，混在一起会两头都做不好。",
      "不跨章推断：一章的卡只依据这一章的原文与已确认的前文摘要。",
      "不允许跳章：缺章即该批失败，不许静默少写。",
    ],
    gates: ["chapter-cards-complete", "chapters-unanalyzable"],
    onFail: "retry-then-stop",
    display: {
      duty: "一章一章读过去，每章写一张卡：这章发生了什么、埋了什么钩子。",
      delivers: [
        "逐章的剧情摘要",
        "每章的关键事件与悬念钩子",
        "这一章在全书节奏里的位置",
      ],
    },
  },
  {
    id: "weaver",
    name: "脉络师",
    duty: "把 1440 张章纲归并成叙事单元（大纲循环），并提炼逆向大纲。",
    stages: ["outlining"],
    inputs: ["Neo4j 上的章纲"],
    outputs: [
      "Neo4j：Cycle 节点 + (Cycle)-[:COVERS]->(Chapter)",
      "Neo4j：Outline 节点（开放类型，保存所有实际提取的逆向结论）",
      "PG：stage=outlining",
    ],
    rules: [
      "分层归并，每层的输入必须先按 token 预算分组——不许整集灌。",
      "进展按 token 判断，不按条数：条数没少但 token 少了也是进展。",
      "叙事单元必须覆盖全部章号，每章恰好被一个循环覆盖。",
      "逆向结论逐条落图谱、进 skill；类别开放，不补造原书不存在的类别。",
    ],
    boundaries: [
      "不改章纲：归并只读章纲，不回写 Chapter 节点。",
      "不丢弃逆向大纲——它是全书密度最高的提炼，不许只留在磁盘。",
      "模型判定「无可再合」时直接通过，不得回落到必然超窗口的全量调用。",
    ],
    gates: ["cycles-cover-all-chapters", "outline-assets-stored"],
    onFail: "retry-then-stop",
    display: {
      duty: "把几百张章卡收拢成若干情节块，再倒推出这本书的创作骨架。",
      delivers: [
        "把全书压缩成几十个情节单元",
        "故事引擎：这本书靠什么驱动读者往下看",
        "主角契约、力量阶梯、主线走向、结局形态",
      ],
    },
  },
  {
    id: "loremaster",
    name: "设定师",
    duty: "抽取原书实体与关系资产，再按实际资料生成可选的简明专家档案。",
    stages: ["extracting", "profiling"],
    inputs: ["Neo4j 上的章纲与叙事单元", "已有关系分类（允许新增）"],
    outputs: [
      "Neo4j：Entity（角色/势力）与 Setting（地点/器物/规则/资源）",
      "Neo4j：实体关系边，保留实际关系标签与证据",
      "Neo4j：Entity 实际画像和新增属性（允许空字段）",
      "PG：stage=extracting → profiling + stage_done/stage_total",
    ],
    rules: [
      "关系必须成边：已知类型归一，未命中则保留原始关系标签和证据，以开放关系类型落库。",
      "关系观察完整保存；端点身份明确后成边，身份未明保留观察待核实。",
      "关系是档案的原料：谁的敌人是谁，要写进 conflict 字段。",
      "档案生成并发执行，且 usage 必须入账。",
      "模型调用失败记录为待续跑；原书没有或未交代字段照实留空，不能强行补齐。",
    ],
    boundaries: [
      "不把关系塞进 settings——关系是边，不是设定条目。",
      "已有档案字段立即入库；没有成长弧线的角色不编造成长，不设档案完整率。",
      "不跨书合并同名实体：Entity 主键是 (graph_id, name)。",
      "允许零实体与零专家；是否执行成功以分析响应和资产保存记录为准。",
    ],
    gates: [
      "entities-extracted",
      "expert-team-registered",
    ],
    onFail: "retry-then-stop",
    display: {
      duty: "把书里的人和事拆成可召唤的智能体——这一步是拆书的核心。",
      delivers: [
        "书里的角色、势力、地点、器物、规则、资源",
        "谁和谁是什么关系，连成一张关系网",
        "每个角色按实际材料形成档案，未交代的性格、目标、冲突、成长留空",
      ],
    },
  },
  {
    id: "auditor",
    name: "验收师",
    duty: "每一关都验，最后总验收；不合格就停，通过才发布、才转 ready。",
    stages: ["auditing", "ready", "failed"],
    inputs: ["对象存储 / Postgres / Neo4j 的回读结果"],
    outputs: [
      "PG：audit_report（逐条断言的期望值与实际值）",
      "PG：asset.lifecycle building → ready",
      "PG：book_catalog stage=ready + agent_count",
      "skill：发布统一书 skill",
    ],
    rules: [
      "所有断言都是确定性的代码检查，一条都不依赖模型判断。",
      "每一关做完就验一次，不是只在最后验。",
      "任何一条硬门禁不过，工作流不允许进入 succeeded。",
      "失败必须写清 failed_stage + failed_reason + 实际值/期望值。",
    ],
    boundaries: [
      "不修数据：验收只读不写业务数据，只写报告与状态。",
      "不调用模型做「质量评审」——似是而非的评审比没有评审更糟。",
      "不放行：门禁不过时不得以「大部分都好」为由通过。",
    ],
    gates: ["asset-processing-finished", "asset-registered", "skill-located", "assets-indexed"],
    onFail: "stop",
    display: {
      duty: "逐条检查前面六关的成果，全过了才交付给你。",
      delivers: [
        "一份逐条的验收报告，哪一项达标、哪一项没有都写清楚",
        "通过后这本书成为可用模板，你可以直接拿它的世界观与角色开始二创",
      ],
    },
  },
];

export const DECONSTRUCTION_MASTERS: ReadonlyArray<DeconstructionMaster> =
  RAW_MASTERS.map((master) => DeconstructionMasterSchema.parse(master));

const MASTER_BY_ID = new Map(DECONSTRUCTION_MASTERS.map((m) => [m.id, m]));
export function getDeconstructionMaster(id: string): DeconstructionMaster | undefined {
  return MASTER_BY_ID.get(id as DeconstructionMasterId);
}

/** 某个 stage 由哪位师傅负责（前端显示「正在由纪事师…」）。 */
export function masterForStage(stage: string): DeconstructionMaster | undefined {
  return DECONSTRUCTION_MASTERS.find(master => master.stages.some(candidate => candidate === stage));
}

// ---------------------------------------------------------------------------
// 二、受控词表（本体师预置，设定师只能从中选）
// ---------------------------------------------------------------------------

/**
 * 当前受控关系类型名（活的，来自 `currentVocabulary()`）。
 *
 * 以前这里是个 `const Set`，从模块加载那一刻就定死了。词表落库之后它必须是
 * 函数——运营新增一类，正在跑的进程刷新快照就该认得，不该等重启。
 */
export function relationTypeNames(): ReadonlySet<string> {
  return new Set(currentVocabulary().relations.map((r) => r.name));
}

/**
 * 受控关系类型的提示词片段 —— 让模型**直接选**，而不是先自由发挥再让我们猜。
 *
 * 归一层（`normalizeRelationType`）解决的是「同一条关系模型每次用词不一样」：
 * 这次写「师徒」下次写「传授」，图谱里就成了两种边。但归一是**事后补救**——
 * 补救的前提是词表里恰好有那个词，而「网文里会怎么写」补不完。
 *
 * 更省事的做法是把受控表摆在模型面前让它照着选：命中率从「词表覆盖到没有」
 * 变成「模型认不认得这 12 类」，归一层退化成安全网而不是主力。
 *
 * 仍然允许它写中文自由描述：受控表里真的没有对应类型时（「共享梦境」这种），
 * 硬塞进最近的一类比落 `DISCOVERED_RELATION` 更糟——前者是错的边，
 * 后者只是没归类的边，原词还完整留在 `kind` 属性上等人来补词表。
 */
export function relationTypePromptDoc(): string {
  return relationCategoryPromptDoc();
}

/**
 * 自由文本的关系描述 → 受控关系类型。
 *
 * 模型给出的 `kind` 是自由文本：实测这本书里是「敌对」「敌对/利用」「合作」
 * 「亦敌亦友」「合作/利用」。这些字符串本身没法查询也没法跨书比较，
 * 但它们**携带了足够的语义**——按关键词归一到受控词表即可，
 * 不必再花一次模型调用。
 *
 * 顺序即优先级：先判更具体的。「亦敌亦友」归到敌对，因为对立是这段关系的主轴。
 * 认不出来的返回 `undefined` —— 宁可丢一条边，也不要往图谱里写一个查不了的类型。
 */

/**
 * 归一一条关系描述；认不出来返回 undefined。
 *
 * @param kind 模型给的自由文本（如「敌对/利用」）
 * @param summary 关系摘要，`kind` 认不出时再从摘要里找线索
 */
export function normalizeRelationType(kind: string, summary = ""): string | undefined {
  // 只认原词：摘要是证据不是标签，从摘要猜类别曾把「他杀了对方的师父」判成师徒。
  void summary;
  const cls = classifyRelationTerm({ kind, label: kind });
  return cls?.nature === "relation" ? cls.code : undefined;
}

/**
 * 归一实体类型；认不出来返回 undefined。
 *
 * 与 `normalizeRelationType` 同一套路数：受控词表是硬的，
 * 但**到达词表的路要宽**——否则模型一个用词差异就让整关白跑。
 */
export function normalizeEntityType(raw: string): EntityTypeName | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const entities = currentVocabulary().entities;
  const exact = entities.find((t) => t.name.toLowerCase() === trimmed.toLowerCase());
  if (exact) return exact.name as EntityTypeName;
  const needle = trimmed.toLowerCase();
  for (const t of entities) {
    if (t.lexicon.some((word) => word.toLowerCase() === needle)) return t.name as EntityTypeName;
  }
  return undefined;
}

/** 关系类型是否在受控词表内（设定师抽关系时逐条过这一关）。 */
export function isKnownRelationType(name: string): boolean {
  return isRelationCategory(name);
}

// ---------------------------------------------------------------------------
// 三、门禁（纯函数，判据来自回读事实）
// ---------------------------------------------------------------------------

/**
 * 回读得到的事实。
 *
 * 全部由 collector 从**对象存储 / Postgres / Neo4j 回读**得到，
 * 不接受任何来自工作流步骤自述的数字——步骤说自己写了 1440 章不算数，
 * 图谱里数出来 1440 才算数。
 */
export interface DeconstructionFacts {
  readonly openingStored?: boolean;
  readonly outlineStored?: boolean;
  readonly extractionStored?: boolean;

  readonly slug: string;
  /** 对象存储 */
  readonly manifestPresent: boolean;
  readonly storedChapters: number;
  /** 索引 */
  readonly indexChapters: number;
  readonly indexVolumes: number;
  readonly volumesDeclared: boolean;
  /** 开卷 */
  readonly genreDecided: boolean;
  readonly styleProfiled: boolean;
  /** 图谱骨架 */
  readonly graphNodes: number;
  readonly entityTypes: number;
  readonly relationTypes: number;
  /** 本轮分析覆盖数；母本和图谱骨架仍按全书验收。 */
  readonly analysisChapters?: number;
  readonly chapterNodes: number;
  readonly chapterNodesWithSummary: number;
  /** 有出场实体的章数——摘要好生成，出场实体常被模型整批忽略。 */
  readonly chaptersWithCast: number;
  /** 有章末钩子的章数。 */
  readonly chaptersWithHook: number;
  readonly volumeNodes: number;
  /**
   * 检索索引里属于这本书的条目数（章纲 + 档案 + 结构 + 开篇）。
   *
   * 图谱有 ≠ 找得到：图谱查询要先知道查什么，而用户是拿一句自然语言来问的。
   * 拆完但没进索引，表现出来就是「知识库问不出来」，而那时已经没有线索
   * 指向是入索引这一步没做。所以它得是一条门禁。
   */
  readonly indexedAssets: number;
  /**
   * 试过、且已如实登记「这一章拆不出内容」的章数。
   *
   * 章纲要求 100% 覆盖是对的——「不许静默少写」是这条链路的底线。但 100%
   * 不能等于「一章都不许拆不出来」：母本里真的存在拆不出内容的章
   * （防盗章占位「本章稍后替换」、作者请假条、纯广告页、空章）。
   * 原来这种章会让门禁永远差一章，而门禁是 hard，于是 1604/1605 章拆完的书
   * 反复重试、永远到不了 ready——**为一章占位符废掉一整本书**。
   *
   * 所以给它一条出路：重试过仍然拆不出来的章，**记名登记**为拆不出，
   * 计入覆盖分母。这不是放水——静默跳过才是放水；这里是「说清楚是哪几章、
   * 为什么」，并且另有一条软门禁把它报出来。
   */
  readonly chaptersUnanalyzable?: number;
  /** 脉络 */
  readonly cycleNodes: number;
  readonly chaptersCoveredByCycle: number;
  readonly outlineKinds: number;
  /** 图谱里的伏笔线条数。 */
  readonly foreshadowNodes: number;
  /** 设定与智能体 */
  readonly extractedEntities: number;
  /**
   * 被别名归并掉的实体数（各代表节点 aliases 长度之和）。
   *
   * 归并**本来就会让图谱里的实体数少于抽出数**，所以对账必须带上它，
   * 否则「净化」和「没有静默少写」这两件事会互相打架。
   */
  readonly mergedAliases: number;
  readonly entityNodes: number;
  readonly entityRelationEdges: number;
  /**
   * 权重前三的角色里，**出边最多的那个**有多少条出边。
   *
   * 为什么不是「第一名的出边数」：谁是主角这件事，从 plot_weight 是判不出来的。
   * 实测红楼前 20 章，朱慈和史湘云的权重、出场章数、首次登场章**完全相同**，
   * 排第一的是谁纯看数据库返回顺序——朱慈有 7 条出边，史湘云 0 条。
   * 拿一次掷硬币的结果去判一本书的成败，这条门禁就不是在检查质量了。
   *
   * 取前三里最好的那个，仍然挡得住真正的退化（关系抽取整个没产出、
   * 或者只连了些边缘角色），但不会因为并列而误杀。
   */
  readonly protagonistOutDegree: number;
  readonly expectedProfiles: number;
  readonly completeProfiles: number;
  /** PG 可召唤名册回读。旧版事实快照没有此字段。 */
  readonly registeredProfiles?: number;
  /** 当前执行中同步失败时，即使旧名册数量够，也不能放行。 */
  readonly expertTeamSynced?: boolean;
  readonly assetProcessingComplete?: boolean;
  readonly protagonistProfileComplete: boolean;
  /** 登记 */
  readonly assetRegistered: boolean;
  readonly assetHasGraphId: boolean;
  readonly assetHasBlobKey: boolean;
  /** 发布的 skill 能按链接找到这本书（书记录上的索引目录指回这份 skill 与图谱）。 */
  readonly skillLocated: boolean;
}

export interface DeconstructionGate {
  readonly id: string;
  readonly title: string;
  readonly master: DeconstructionMasterId;
  readonly stage: DeconstructionStage;
  /** hard = 不过就停；soft = 只告警并写进报告。 */
  readonly severity: "hard" | "soft";
  /** 返回 [是否通过, 期望描述, 实际描述]。 */
  readonly check: (f: DeconstructionFacts) => readonly [boolean, string, string];
}

export const DECONSTRUCTION_GATES: ReadonlyArray<DeconstructionGate> = [
  {
    id: "opening-assets-stored", title: "开篇分析已保存", master: "opener", stage: "opening", severity: "hard",
    check: f => [f.openingStored === true, "分析响应已处理并保存（允许字段为空）", f.openingStored ? "已保存" : "待保存"],
  },
  {
    id: "outline-assets-stored", title: "全书分析已保存", master: "weaver", stage: "outlining", severity: "hard",
    check: f => [f.outlineStored === true, "全部分析环节已处理并保存（类别不限）", f.outlineStored ? "已保存" : "待保存"],
  },

  {
    id: "source-manifest-present",
    title: "母本已入对象存储",
    master: "archivist",
    stage: "stored",
    severity: "hard",
    check: (f) => [f.manifestPresent, "manifest.json 存在", f.manifestPresent ? "存在" : "缺失"],
  },
  {
    id: "source-chapters-match",
    title: "入库章数与切分一致",
    master: "archivist",
    stage: "stored",
    severity: "hard",
    check: (f) => [
      f.storedChapters > 0 && f.storedChapters === f.indexChapters,
      `${f.indexChapters} 章`,
      `${f.storedChapters} 章`,
    ],
  },
  {
    id: "index-chapters-match",
    title: "索引章数与母本一致",
    master: "cartographer",
    stage: "indexed",
    severity: "hard",
    check: (f) => [
      f.indexChapters > 0 && f.indexChapters === f.storedChapters,
      `${f.storedChapters} 章`,
      `${f.indexChapters} 章`,
    ],
  },
  {
    id: "index-volumes-declared",
    title: "卷结构已识别（未识别需显式声明）",
    master: "cartographer",
    stage: "indexed",
    severity: "soft",
    check: (f) => [
      f.volumesDeclared,
      "识别到显式卷结构",
      f.volumesDeclared ? `${f.indexVolumes} 卷` : `未识别，按 ${f.indexChapters} 章单卷处理`,
    ],
  },
  {
    id: "graph-node-present",
    title: "图谱 Graph 节点已建",
    master: "ontologist",
    stage: "graph_ready",
    severity: "hard",
    check: (f) => [f.graphNodes === 1, "1 个", `${f.graphNodes} 个`],
  },
  {
    id: "ontology-installed",
    title: "领域本体已入图谱",
    master: "ontologist",
    stage: "graph_ready",
    severity: "hard",
    /*
     * 门禁数的是**当前**词表的条数，不是出厂种子的条数。
     * 运营新增一类关系之后，图里只种了老的那几类就该判不合格——
     * 拿种子长度比，新增的类型永远不会被发现没入图。
     */
    check: (f) => {
      const vocabulary = currentVocabulary();
      const entities = vocabulary.entities.length;
      const relations = vocabulary.relations.length;
      return [
        f.entityTypes >= entities && f.relationTypes >= relations,
        `EntityType ≥ ${entities}，RelationType ≥ ${relations}`,
        `EntityType ${f.entityTypes}，RelationType ${f.relationTypes}`,
      ];
    },
  },
  {
    id: "volume-skeleton-complete",
    title: "卷节点齐全",
    master: "ontologist",
    stage: "graph_ready",
    severity: "hard",
    check: (f) => [f.volumeNodes === f.indexVolumes, `${f.indexVolumes} 卷`, `${f.volumeNodes} 卷`],
  },
  {
    id: "chapter-skeleton-complete",
    title: "章节骨架齐全",
    master: "ontologist",
    stage: "graph_ready",
    severity: "hard",
    check: (f) => [
      f.chapterNodes === f.indexChapters,
      `${f.indexChapters} 个 Chapter 节点`,
      `${f.chapterNodes} 个`,
    ],
  },
  {
    id: "chapter-cards-complete",
    title: "章纲已落库（每章都有摘要）",
    master: "chronicler",
    stage: "chaptering",
    severity: "hard",
    check: (f) => [
      (f.analysisChapters ?? f.indexChapters) > 0
        && f.chapterNodesWithSummary + (f.chaptersUnanalyzable ?? 0) === (f.analysisChapters ?? f.indexChapters),
      `${f.analysisChapters ?? f.indexChapters} 章已处理`,
      `${f.chapterNodesWithSummary} 章有摘要`
        + ((f.chaptersUnanalyzable ?? 0) > 0 ? `，另有 ${f.chaptersUnanalyzable} 章登记为拆不出内容` : ""),
    ],
  },
  {
    /*
     * 拆不出内容的章要**报出来**。
     *
     * 硬门禁已经放它们过去了（见 chaptersUnanalyzable 的注释），那就必须有一处
     * 把它们摆到明面上——否则「放它过去」和「静默跳过」就没有区别了，
     * 而静默跳过正是这套门禁当初要根治的病。
     */
    id: "chapters-unanalyzable",
    title: "有章节拆不出内容",
    master: "chronicler",
    stage: "chaptering",
    severity: "soft",
    check: (f) => [
      (f.chaptersUnanalyzable ?? 0) === 0,
      "每一章都拆出了内容",
      `${f.chaptersUnanalyzable ?? 0} 章重试后仍拆不出内容，已登记原因（常见于防盗章占位、请假条、纯广告页）`,
    ],
  },
  {
    id: "assets-indexed",
    title: "拆出来的东西能被检索到",
    master: "auditor",
    stage: "auditing",
    // 软门禁：本地开发常常没配 embedding，不该因此拆不了书。
    // 但它必须**出现在报告里**——「落库了但没人用得上」正是靠静默才长期存在的。
    severity: "soft",
    check: (f) => [
      f.indexedAssets > 0,
      "至少有章纲/档案进了检索索引",
      f.indexedAssets > 0
        ? `${f.indexedAssets} 条`
        : "0 条——图谱里有，但知识库问答检索不到",
    ],
  },
  {
    id: "cycles-cover-all-chapters",
    title: "大纲循环覆盖全书",
    master: "weaver",
    stage: "outlining",
    severity: "hard",
    // 脉络师写 COVERS 是按章号区间连边（含拆不出的章），覆盖完成时必然等于全书章数。
    // 拆不出内容的章已由「章纲已落库」门禁按「有摘要或已登记」放行，这里再叠加就重复计数，
    // 会把任何带防盗章/请假条的书判死并触发整轮重跑。
    check: (f) => [
      f.cycleNodes > 0 && f.chaptersCoveredByCycle === (f.analysisChapters ?? f.indexChapters),
      `${f.analysisChapters ?? f.indexChapters} 章被循环覆盖`,
      `${f.cycleNodes} 个循环覆盖 ${f.chaptersCoveredByCycle} 章`,
    ],
  },
  {
    id: "entities-extracted",
    title: "实体已抽出并落图谱",
    master: "loremaster",
    stage: "extracting",
    severity: "hard",
    // 数量用于核对保存结果，零实体是合法的提取结果。
    check: (f) => [
      f.entityNodes === f.extractedEntities && f.extractionStored !== false,
      `${f.extractedEntities} 个 Entity`,
      `落库 ${f.entityNodes} 个（另有 ${f.mergedAliases} 个别名已归并）`,
    ],
  },
  {
    id: "expert-team-registered",
    title: "专家团同步状态",
    master: "loremaster",
    stage: "profiling",
    severity: "soft",
    check: (f) => [
      f.expertTeamSynced !== false && (f.registeredProfiles === undefined || f.registeredProfiles >= f.completeProfiles),
      `${f.completeProfiles} 份已保存档案可召唤`,
      f.expertTeamSynced === false ? "本批名册同步失败" : f.registeredProfiles === undefined ? "旧版快照未记录" : `${f.registeredProfiles} 份`,
    ],
  },
  {
    /*
     * 这一关卡的是**落库与同步**，不是内容生成齐了没有。
     *
     * 原来它把两件事捆在一起：`experts_state` 只要不是 ready 就判失败，
     * 而 200 份档案里有 1 份模型质量不达标就会让它变成 pending。
     * 结果是一次模型抖动废掉整本书——而那 1 份档案是可选的增强，
     * 既不影响图谱完整性，也不影响问答。世界观总纲同理。
     *
     * 现在 `partial` 放行（内容没凑齐，但已落库的都在，且另有软门禁报出来），
     * `pending` 仍然拦（那代表同步/落库真的失败了，重试有意义）。
     */
    id: "asset-processing-finished", title: "资产落库与同步已结束", master: "auditor", stage: "auditing", severity: "hard",
    check: f => [f.assetProcessingComplete !== false && f.expertTeamSynced !== false
      && (f.registeredProfiles === undefined || f.registeredProfiles >= f.completeProfiles),
      "已生成的资产都已落库并同步（原书不存在的内容可以为空）",
      f.assetProcessingComplete === false || f.expertTeamSynced === false ? "仍有资产落库或同步待完成"
        : f.registeredProfiles !== undefined && f.registeredProfiles < f.completeProfiles ? "仍有档案未同步" : "资产落库与同步已结束"],
  },
  {
    id: "asset-registered",
    title: "模板已登记且关联齐全",
    master: "auditor",
    stage: "auditing",
    severity: "hard",
    check: (f) => [
      f.assetRegistered && f.assetHasGraphId && f.assetHasBlobKey,
      "asset + graph_id + blob_key 齐全",
      [
        f.assetRegistered ? "asset✓" : "asset✗",
        f.assetHasGraphId ? "graph_id✓" : "graph_id✗",
        f.assetHasBlobKey ? "blob_key✓" : "blob_key✗",
      ].join(" "),
    ],
  },
  {
    id: "skill-located",
    title: "Skill 能按索引目录找到这本书",
    master: "auditor",
    stage: "auditing",
    severity: "hard",
    check: (f) => [
      f.skillLocated,
      "书记录上登记了索引目录，且指回这份 Skill 与图谱",
      f.skillLocated ? "已登记" : "未登记或不一致",
    ],
  },
];

const GATE_BY_ID = new Map(DECONSTRUCTION_GATES.map((g) => [g.id, g]));

export interface GateResult {
  readonly id: string;
  readonly title: string;
  readonly master: DeconstructionMasterId;
  readonly stage: DeconstructionStage;
  readonly severity: "hard" | "soft";
  readonly ok: boolean;
  readonly expected: string;
  readonly actual: string;
}

function evaluate(gate: DeconstructionGate, facts: DeconstructionFacts): GateResult {
  const [ok, expected, actual] = gate.check(facts);
  return {
    id: gate.id, title: gate.title, master: gate.master,
    stage: gate.stage, severity: gate.severity, ok, expected, actual,
  };
}

/** 跑某一位师傅的门禁（每关做完立刻验）。 */
export function runMasterGates(
  masterId: DeconstructionMasterId,
  facts: DeconstructionFacts,
): ReadonlyArray<GateResult> {
  const master = MASTER_BY_ID.get(masterId);
  if (!master) throw new Error(`Unknown deconstruction master: ${masterId}`);
  return master.gates
    .map((id) => GATE_BY_ID.get(id))
    .filter((g): g is DeconstructionGate => Boolean(g))
    .map((gate) => evaluate(gate, facts));
}

export interface AuditReport {
  /** analyzedChapters + skippedChapters 应等于 bookChapters：跳过的章是被登记的，不是丢的。 */
  readonly completion?: { readonly bookChapters: number; readonly analyzedChapters: number; readonly skippedChapters?: number; readonly assetsProcessed: boolean };
  readonly slug: string;
  readonly passed: boolean;
  readonly hardFailures: ReadonlyArray<GateResult>;
  readonly softWarnings: ReadonlyArray<GateResult>;
  readonly results: ReadonlyArray<GateResult>;
}

/**
 * 总验收。
 *
 * `passed` 只看硬门禁——软门禁（如"未识别到卷结构"）如实记录但不拦路。
 * 报告整体落 PG 的 `audit_report`，前端逐条渲染。
 */
export function auditDeconstruction(facts: DeconstructionFacts): AuditReport {
  const results = DECONSTRUCTION_GATES.map((gate) => evaluate(gate, facts));
  const hardFailures = results.filter((r) => !r.ok && r.severity === "hard");
  const softWarnings = results.filter((r) => !r.ok && r.severity === "soft");
  return { slug: facts.slug, passed: hardFailures.length === 0, hardFailures, softWarnings, results,
    completion: { bookChapters: facts.indexChapters, analyzedChapters: facts.chapterNodesWithSummary,
      skippedChapters: facts.chaptersUnanalyzable ?? 0,
      assetsProcessed: hardFailures.length === 0 && facts.assetProcessingComplete !== false && facts.expertTeamSynced !== false } };
}

/**
 * 人类可读的失败原因（写进 `failed_reason`，前端直接显示）。
 *
 * **每一条都要写出来。** 以前只列第一条,后面的压成「（另有 N 项未通过）」——
 * 一本拆了几小时的书失败了,拿到的信息是「另有 2 项」,想知道是哪两项只能翻日志,
 * 而日志早滚没了。行数有限,但把 id/期望/实际写全,比省几十个字符值。
 */
export function describeFailure(report: AuditReport): string {
  if (report.passed) return "";
  return report.hardFailures
    .map((f) => {
      const master = MASTER_BY_ID.get(f.master);
      return `失败于「${master?.name ?? f.master}」：${f.title}——期望 ${f.expected}，实际 ${f.actual}`;
    })
    .join("；");
}
