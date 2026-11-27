/**
 * 天王模板统一数据契约（BookTemplateData）
 * ============================================================
 * 定位：写书 = 建模板，拆书 = 建模板，两者落在图谱里是同一套结构，
 * 对用户一模一样，不搞两套。
 *
 * 这份 schema 是「一本书的完整数据」的唯一事实源。写书正向生成
 * （世界观/大纲/角色/卷纲/正文 + 开书前置的技法风格）填它；拆书逆向提取
 * （章节卡/叙事单元/逆向大纲/域资产/风格分析）也填它。填完都走
 * finalizeBookTemplate（阶段 3 实现）落图谱 + 生成统一 skill。
 *
 * 字段映射（写书 ↔ 拆书）：
 *   style     ↔ 开书配置前置定死(技法风格) / 拆书风格分析
 *   worldview ↔ storyFrame+bookRules / 拆书世界观分析
 *   volumes   ↔ 大纲(big_cycles) / 逆向大纲(reverseOutline)
 *   cycles    ↔ 卷与循环 / 叙事单元(narrativeUnits)
 *   agents    ↔ roles(14字段智能体) / 域资产(characters/factions)
 *   settings  ↔ 设定 / 域资产(location/artifact/rule/resource/...)
 *   index     ↔ 全书索引(两端同一个 tianwang-index.v2.json)
 */
import { z } from "zod";
import { TianwangNovelIndexSchema } from "@skoob/tianwang";
import type { TianwangNovelIndex } from "@skoob/engine-contracts";
import { AgentCardSchema, type AgentCard } from "../agents/agent-sync.js";
import { BookStyleSchema } from "../models/book.js";
import {
  TianwangDeconstructionResultSchema,
  TianwangLicenseSchema,
  type TianwangDeconstructionResult,
  type TianwangLicense,
} from "./deconstructor.js";
import { TianwangCompleteAssetBundleSchema, type TianwangCompleteAssetBundle } from "./assets.js";
// 关系标签是开放资产；端点与来源仍需明确。
import type { TianwangSourceSeed } from "./source-seed.js";

/** 技法风格：写书开书前置定死、拆书从母本提取，字段统一（与 book.json 的 style 同一 schema）。 */
export const BookTemplateStyleSchema = BookStyleSchema.extend({
  perspective: z.string().nullish().transform(value => value ?? ""),
  narrativeDistance: z.string().nullish().transform(value => value ?? ""),
  proseRhythm: z.string().nullish().transform(value => value ?? ""),
  dialoguePattern: z.string().nullish().transform(value => value ?? ""),
  suspensePattern: z.string().nullish().transform(value => value ?? ""),
}).passthrough();
export type BookTemplateStyle = z.infer<typeof BookTemplateStyleSchema>;

/** 世界观（写书 storyFrame/bookRules ↔ 拆书 worldview 分析）。 */
export const BookTemplateWorldviewSchema = z.object({
  /** 时代背景。 */
  era: z.string(),
  /** 世界总览（写书 storyFrame / 拆书 setting）。 */
  setting: z.string(),
  /** 社会秩序。 */
  socialOrder: z.string(),
  /** 力量体系。 */
  powerSystem: z.string(),
  /** 不可违背的硬规则。 */
  hardRules: z.array(z.string().min(1)),
  /** 核心冲突。 */
  coreConflict: z.string(),
}).passthrough();
export type BookTemplateWorldview = z.infer<typeof BookTemplateWorldviewSchema>;

/** 卷（逆向大纲 = 写书大纲，统一 Volume 节点）。 */
export const BookTemplateVolumeSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().min(1),
  summary: z.string(),
  chapterStart: z.number().int().positive(),
  chapterEnd: z.number().int().positive(),
}).passthrough().refine((volume) => volume.chapterEnd >= volume.chapterStart, {
  message: "BookTemplate volume chapterEnd must not precede chapterStart",
});
export type BookTemplateVolume = z.infer<typeof BookTemplateVolumeSchema>;

/** 卷与循环（叙事单元 = 循环）。 */
export const BookTemplateCycleSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().nullish().transform(value => value ?? ""),
  pressure: z.string().nullish().transform(value => value ?? ""),
  reversal: z.string().nullish().transform(value => value ?? ""),
  climax: z.string().nullish().transform(value => value ?? ""),
  payoff: z.string().nullish().transform(value => value ?? ""),
  chapterStart: z.number().int().positive(),
  chapterEnd: z.number().int().positive(),
}).passthrough().refine((cycle) => cycle.chapterEnd >= cycle.chapterStart, {
  message: "BookTemplate cycle chapterEnd must not precede chapterStart",
});
export type BookTemplateCycle = z.infer<typeof BookTemplateCycleSchema>;

/** 设定（非智能体的世界观设定/势力设定/规则等）。 */
export const BookTemplateSettingSchema = z.object({
  name: z.string().min(1),
  domain: z.string().min(1),
  content: z.string(),
}).passthrough();
export type BookTemplateSetting = z.infer<typeof BookTemplateSettingSchema>;

/**
 * 章纲（每章一张卡）。
 *
 * 这是整条拆书链路**最贵的产物**：1440 章 = 48 批模型调用。
 * 它以前根本不在 BookTemplateData 里（schema 是 `.passthrough()`，没有这个字段），
 * 于是既不进图谱也不进 skill，只躺在磁盘 artifact JSON 里——
 * 花了最大一笔开销，产出没进任何一个事实源。
 */
export const BookTemplateChapterCardSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  summary: z.string().min(1),
  /** 本章发生的事。 */
  events: z.array(z.string().min(1)).default([]),
  /** 章末钩子。 */
  hooks: z.array(z.string().min(1)).default([]),
  /** 节奏位（起/承/转/合之类，模型给什么存什么）。 */
  rhythm: z.string().default(""),
}).passthrough();
export type BookTemplateChapterCard = z.infer<typeof BookTemplateChapterCardSchema>;

/** 逆向大纲的五类结论。 */
export const BOOK_TEMPLATE_OUTLINE_KINDS = [
  "story-engine", "protagonist-contract", "power-ladder", "major-thread", "ending-state",
] as const;

/**
 * 逆向大纲 —— 全书密度最高的提炼。
 *
 * 同样曾被整个丢弃：抽出来 6 条，不进 BookTemplateData、不进 skill、不进图谱。
 * `template.ts` 旧注释还写着「reverseOutline 已是 volumes 卷纲」——那句话是假的，
 * volumes 来自索引推导，跟它毫无关系。注释掩盖了一次真实的数据丢弃。
 */
export const BookTemplateOutlineSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
}).passthrough();
export type BookTemplateOutline = z.infer<typeof BookTemplateOutlineSchema>;

/**
 * 实体之间的关系 —— **边**，不是设定条目。
 *
 * 以前 relation 类的域资产被塞进 `settings`，名字长这样：
 * `敌对/利用`、`敌对`、`合作`、`亦敌亦友`——没有主语，跨书不可比，
 * 而且按 name 合并之后三条「敌对/利用」塌成一个节点互相覆盖。
 * 图谱里实体之间**一条边都没有**。
 *
 * type 保留作品实际关系标签，图谱投影不能反过来限制文学分类。
 */
export const BookTemplateRelationSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  /** 开放关系标签，如共享记忆或 MENTORS。 */
  type: z.string().min(1),
  /** 证据：出现在哪些章。 */
  chapters: z.array(z.number().int().positive()).default([]),
  evidence: z.string().default(""),
  rawKind: z.string().optional(),
  sense: z.string().optional(),
  assertion: z.enum(["affirmed","negated","uncertain"]).optional(),
  eventId: z.string().optional(),
  validFromChapter: z.number().int().positive().optional(),
  validToChapter: z.number().int().positive().optional(),
}).passthrough();
export type BookTemplateRelation = z.infer<typeof BookTemplateRelationSchema>;

/** 统一书模板数据（写书/拆书同一份，落图谱 + 生成 skill 的唯一输入）。 */
export const BookTemplateDataSchema = z.object({
  /** 来源：written(写书) / deconstructed(拆书)，底层同一套结构，仅标注来源。 */
  origin: z.enum(["written", "deconstructed"]),
  /** 图谱命名空间（graph_id = bookId，统一一个 id 贯穿）。 */
  graphId: z.string().min(1),
  title: z.string().min(1),
  author: z.string().min(1),
  license: TianwangLicenseSchema,
  /** 流派（仙侠/都市/玄幻…）。 */
  genre: z.string().nullish().transform(value => value ?? ""),
  synopsis: z.string(),
  style: BookTemplateStyleSchema,
  worldview: BookTemplateWorldviewSchema,
  volumes: z.array(BookTemplateVolumeSchema),
  cycles: z.array(BookTemplateCycleSchema),
  /** 14 字段完整智能体（写书 roles / 拆书域资产中的角色势力）。 */
  agents: z.array(AgentCardSchema),
  settings: z.array(BookTemplateSettingSchema),
  /** 章纲：每章一张卡，落 Chapter 节点。 */
  chapterCards: z.array(BookTemplateChapterCardSchema).default([]),
  /** 逆向大纲：五类结论，落 Outline 节点。 */
  outlines: z.array(BookTemplateOutlineSchema).default([]),
  /** 实体关系：落成 (Entity)-[受控类型]->(Entity) 的边。 */
  relations: z.array(BookTemplateRelationSchema).default([]),
  /** 全书索引（两端同一个 tianwang-index.v2.json）。 */
  index: TianwangNovelIndexSchema,
}).passthrough();
export type BookTemplateData = z.infer<typeof BookTemplateDataSchema>;

export type BookTemplateLicense = TianwangLicense;
export type BookTemplateAgent = AgentCard;
export type BookTemplateIndex = TianwangNovelIndex;

// ---------------------------------------------------------------------------
// 统一 skill：写书/拆书完成都生成同一个 skill——书的入口，只存指向书记录的链接。
// 不内嵌 JSON 快照，详细数据走 RAG 直查图谱。Agent 在聊天框按 skill 调度工具查询全书。
// ---------------------------------------------------------------------------
import { CapabilitySkillManifestSchema } from "../skills/types.js";
import { NovelSourceRefSchema, type NovelSourceRef } from "./source-locator.js";

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

const BookSkillCapabilitySchema = z.enum([
  "query-index",
  "read-asset",
  "read-evidence",
  "explore-graph",
  "fanfic",
  "transformation",
  "continuation",
  "hybrid",
]);

/** skill 的资产摘要：Agent 快速知道书里有什么，详细数据走 RAG 查图谱。 */
export const UnifiedBookSkillSummarySchema = z.object({
  style: BookTemplateStyleSchema,
  worldview: BookTemplateWorldviewSchema,
  volumes: z.array(BookTemplateVolumeSchema),
  cycles: z.array(BookTemplateCycleSchema),
  agents: z.array(AgentCardSchema),
  settings: z.array(BookTemplateSettingSchema),
  /**
   * 逆向大纲：故事引擎 / 主角契约 / 力量阶梯 / 主线 / 结局态。
   * 全书密度最高的提炼，Agent 一眼就能知道这本书是怎么运转的——
   * 以前抽出来之后整个丢弃，skill 里连影子都没有。
   */
  outlines: z.array(BookTemplateOutlineSchema).default([]),
  /**
   * 实体关系边（只放摘要级别的三元组，详细走图谱查）。
   * 关系不进 skill 的话，Agent 问「谁是吕阳的敌人」只能靠猜。
   */
  relations: z.array(BookTemplateRelationSchema).default([]),
  /**
   * 章纲**不进 skill** —— 1440 条会把提示词撑爆。
   * 它落在图谱的 Chapter 节点上，按需查（skill body 里已写明走图谱查）。
   */
}).passthrough();
export type UnifiedBookSkillSummary = z.infer<typeof UnifiedBookSkillSummarySchema>;

/**
 * 统一书 skill（写书/拆书同一份）—— 一本书的**入口**，不是数据。
 *
 * v3 只存链接：`locator` 指向书的记录（拆书母本 tianwang_source / 写成的书 book），
 * 记录上的索引目录再指向原文、章节索引、图谱、检索块。人物、设定、循环、大纲
 * 一律按链接去图谱现查，不在 skill 里存副本（v2 内嵌的 summary 快照发布后就与
 * 图谱漂移，且单份最大 7.7MB，每次查询都整包解析）。
 *
 * v2（带 summary / bookPath）只在迁移时读一次，运行时不再依赖这两个字段。
 */
export const UnifiedBookSkillSchema = CapabilitySkillManifestSchema.extend({
  kind: z.literal("novel-source"),
  version: z.union([z.literal(2), z.literal(3)]),
  sourceBookId: z.string().min(1),
  /** 指向书的记录；v2 没有这一项（全部是拆书母本，迁移时补上）。 */
  locator: NovelSourceRefSchema.optional(),
  /** 图谱命名空间：查这本书所有节点（Entity/Chapter/Volume/Setting…）。 */
  graphId: z.string().min(1),
  license: TianwangLicenseSchema,
  genre: z.string().nullish().transform(value => value ?? ""),
  sourceRevision: Sha256Schema,
  indexRevision: Sha256Schema,
  capabilities: z.array(BookSkillCapabilitySchema).min(1),
  queryScope: z.object({
    maxEvidenceCharactersPerCall: z.number().int().positive(),
    maxResultsPerCall: z.number().int().positive(),
  }).passthrough(),
  /** v2 遗留：迁移时丢弃。 */
  bookPath: z.string().optional(),
  summary: UnifiedBookSkillSummarySchema.optional(),
}).passthrough();
export type UnifiedBookSkill = z.infer<typeof UnifiedBookSkillSchema>;

/** 这本书的指针：skill 按它找到书的记录与索引目录。v2 skill 全部来自拆书母本。 */
export function novelSourceRefOf(skill: Pick<UnifiedBookSkill, "locator" | "sourceBookId">): NovelSourceRef {
  return skill.locator ?? { kind: "source", id: skill.sourceBookId };
}

/** 拆书技能描述按书写实（2026-10-29 用户裁决：副标题必须说这本书是什么，禁全库共用一句）。 */
function bookSkillDescription(data: BookTemplateData): string {
  const parts = [
    data.genre || "",
    data.chapterCards.length ? `全书${data.chapterCards.length}章已拆` : "",
    data.agents.length ? `${data.agents.length}位人物` : "",
  ].filter(Boolean);
  parts.push("可查全书索引、图谱证据与人物设定，支持问答与二创参考");
  return parts.join(" · ");
}

/** 从统一书模板数据生成统一 skill（v3：只有链接）。 */
export function createUnifiedBookSkill(input: BookTemplateData, ref: NovelSourceRef): UnifiedBookSkill {
  const data = BookTemplateDataSchema.parse(input);
  const locator = NovelSourceRefSchema.parse(ref);
  return UnifiedBookSkillSchema.parse({
    id: `novel-source-${safeId(data.graphId)}-${data.index.sourceRevision.slice(0, 12)}`,
    name: `${data.title} Skill`,
    description: bookSkillDescription(data),
    whenToUse: `查询《${data.title}》的内容、设定、智能体、章节、风格、大纲，或建立二创参考。`,
    triggers: [],
    sessionKinds: [],
    promptPacks: [],
    toolHints: ["query_novel_index", "read_novel_asset", "read_novel_evidence", "explore_novel_graph", `tianwang-license:${data.license}`],
    contextNeeds: [{
      id: "tianwang-novel-retrieval",
      purpose: "按需查询小说，不把整本原文或全部资产注入提示词。",
      sources: [data.graphId],
      tier: "compressible",
      appliesTo: ["chat", "book"],
      retrieval: "semantic",
    }],
    body: [
      "仅在用户明确选择当前小说 Skill 时，使用小说查询工具按需读取索引、资产、证据与图谱。每次调用必须显式指定当前 Skill ID。",
      "",
      "查询走图谱：",
      `- 本书图谱 graphId=${data.graphId}，人物/设定/循环/大纲/章节都在图谱里，用 read_novel_asset / explore_novel_graph 按需取。`,
      "- 章节原文走 query_novel_index 检索、read_novel_evidence 取证据。",
      "- 回答必须引用原文证据，标注章节号；用 contentSha256 校验证据未被篡改。",
    ].join("\n"),
    source: "project",
    kind: "novel-source",
    version: 3,
    // 自己写的书：回链到书 id（图谱 id 可能与书 id 不同，用它会让「这个 Skill 来自哪本书」断链）。
    sourceBookId: locator.kind === "book" ? locator.id : data.graphId,
    locator,
    graphId: data.graphId,
    license: data.license,
    genre: data.genre,
    sourceRevision: data.index.sourceRevision,
    indexRevision: data.index.sourceRevision,
    capabilities: ["query-index", "read-asset", "read-evidence", "explore-graph", "fanfic", "transformation", "continuation", "hybrid"],
    queryScope: {
      maxEvidenceCharactersPerCall: 4_000,
      maxResultsPerCall: 8,
    },
  });
}

function safeId(value: string): string {
  return value.replace(/[._]+/gu, "-");
}

// ---------------------------------------------------------------------------
// 统一模板入口：一个函数 finalizeBookTemplate，写书/拆书完成后都走它。
// 落图谱 + 生成统一 skill，底层同一套结构。
// ---------------------------------------------------------------------------
import yaml from "js-yaml";
import { TianwangSkillPublisher, type TianwangSkillPublication } from "./distiller.js";

/** 图谱落库端口（tianyan 实现：把 bookData 落到 Graph/Entity/Chapter/Volume/Setting）。 */
export interface BookTemplateGraphPort {
  upsertBook(bookData: BookTemplateData): Promise<void>;
  /** 书的境界天梯写到 Graph 节点（与拆书天梯师同一字段 realm_ladder），二创时继承。 */
  writeRealmLadder?(graphId: string, ladders: unknown): Promise<void>;
}

export interface FinalizeBookTemplateResult {
  readonly skill: UnifiedBookSkill;
  readonly publication: TianwangSkillPublication;
}

/** skill 的两份发布文件：SKILL.md（frontmatter + 正文）与 novel-skill.json。发布与迁移共用。 */
export function renderUnifiedBookSkillFiles(skill: UnifiedBookSkill): Array<{ name: string; content: string }> {
  const { body, ...frontmatter } = skill;
  const manifest = ["---", yaml.dump(frontmatter, { lineWidth: -1, noRefs: true, sortKeys: true }).trimEnd(), "---", body, ""].join("\n");
  return [
    { name: "SKILL.md", content: manifest },
    { name: "novel-skill.json", content: `${JSON.stringify(skill, null, 2)}\n` },
  ];
}

/** 生成统一 skill 并落盘（不落图谱；拆书 workflow 无 graphPort 时单独用）。 */
export async function publishUnifiedBookSkill(
  publisher: TianwangSkillPublisher,
  bookData: BookTemplateData,
  ref: NovelSourceRef,
): Promise<FinalizeBookTemplateResult> {
  const data = BookTemplateDataSchema.parse(bookData);
  const skill = createUnifiedBookSkill(data, ref);
  const publication = await publisher.publishFiles(skill.id, renderUnifiedBookSkillFiles(skill));
  return { skill, publication };
}

/** 统一模板入口（写书/拆书一个函数，落在库里同一套、生成同一个 skill）。 */
export async function finalizeBookTemplate(
  deps: {
    readonly graphPort: BookTemplateGraphPort;
    readonly publisher: TianwangSkillPublisher;
  },
  bookData: BookTemplateData,
  ref: NovelSourceRef,
): Promise<FinalizeBookTemplateResult> {
  const data = BookTemplateDataSchema.parse(bookData);
  // 1. 落图谱：写书 = 建模板，拆书 = 建模板，同一套节点。
  await deps.graphPort.upsertBook(data);
  // 2. 生成统一 skill + 落盘。
  return publishUnifiedBookSkill(deps.publisher, data, ref);
}

/**
 * 从拆书产物组装统一书模板数据（拆书 = 建模板）：
 *   reverseOutline 为开放的高层结论；volumes 为卷纲；narrativeUnits 为卷循环；
 *   domainAssets 的 character/faction 由拆书流程生成 14 字段智能体(agents 参数传入)，
 *   其余(location/artifact/rule/resource/timeline/…) → settings。
 * 字段与写书 BookTemplateData 完全同一套。
 */
export function buildBookDataFromDeconstructed(input: {
  readonly deconstruction: TianwangDeconstructionResult;
  readonly assets: TianwangCompleteAssetBundle;
  /** 拆书提取的角色/势力，已走统一智能体模板(14 字段完整)。 */
  readonly agents: ReadonlyArray<AgentCard>;
  readonly genre: string;
  readonly seed?: TianwangSourceSeed;
  readonly index: TianwangNovelIndex;
}): BookTemplateData {
  const dc = TianwangDeconstructionResultSchema.parse(input.deconstruction);
  const assets = TianwangCompleteAssetBundleSchema.parse(input.assets);

  return BookTemplateDataSchema.parse({
    origin: "deconstructed",
    graphId: dc.source.sourceBookId,
    title: dc.source.title,
    author: dc.source.author,
    license: dc.source.license,
    genre: input.genre,
    synopsis: assets.opening.premise,
    style: {
      ...assets.style,
      perspective: assets.style.perspective,
      narrativeDistance: assets.style.narrativeDistance,
      proseRhythm: assets.style.proseRhythm,
      dialoguePattern: assets.style.dialoguePattern,
      suspensePattern: assets.style.suspensePattern,
    },
    worldview: {
      ...assets.worldview,
      era: assets.worldview.era,
      setting: assets.worldview.setting,
      socialOrder: assets.worldview.socialOrder,
      powerSystem: assets.worldview.powerSystem,
      coreConflict: input.seed?.centralConflict ?? "",
      hardRules: assets.worldview.hardRules,
    },
    volumes: dc.volumes.map((v) => ({
      ...v, number: v.number, title: v.title, summary: v.summary, chapterStart: v.chapterStart, chapterEnd: v.chapterEnd,
    })),
    cycles: dc.narrativeUnits.map((u) => ({
      ...u, id: u.id, title: u.title, goal: u.goal, pressure: u.pressure, reversal: u.reversal, climax: u.climax, payoff: u.payoff,
      chapterStart: u.chapterStart, chapterEnd: u.chapterEnd,
    })),
    agents: [...input.agents],
    /**
     * 设定里**不含 relation** —— 关系是边，不是设定条目。
     *
     * 以前 relation 也被塞进来，于是设定库里多出一堆 `敌对/利用`、`合作`
     * 这种没有主语的条目，而且按 (domain,name) 合并之后三条「敌对/利用」
     * 塌成一个节点互相覆盖；真正的「谁对谁敌对」彻底丢失。
     */
    settings: dc.domainAssets
      .filter((asset) => asset.type !== "character"
        && asset.type !== "faction"
        && asset.type !== "relation")
      .map((asset) => ({ ...asset, name: asset.name, domain: asset.type, content: asset.summary })),
    chapterCards: dc.chapterCards.map((card) => ({
      ...card,
      number: card.chapterNumber,
      title: card.title,
      summary: card.summary,
      events: [...card.events],
      hooks: [...card.hooks],
      rhythm: card.rhythmPosition ?? "",
    })),
    outlines: dc.reverseOutline.map((conclusion) => ({
      ...conclusion,
      id: conclusion.id,
      kind: conclusion.type,
      title: conclusion.title,
      summary: conclusion.summary,
    })),
    relations: relationsFromAssets(assets, input.index),
    index: input.index,
  });
}

/**
 * 资产包里的关系 → 图谱边。
 *
 * 数据本来就是结构化的：`domain.relations` 带 `sourceAssetId`/`targetAssetId`，
 * 而且 `validateAssetAnalysis` 已经保证两端都指向真实资产。此前只是在压平成
 * `domainAssets` 时把 from/to 丢了（`name: relation.kind`），然后当设定处理。
 *
 * 这里做两件事：
 *   1. 把 assetId 解析回实体名（图谱里的边连的是名字）；
 *   2. 保留关系原标签；不以既有词表限制新增关系。
 */
function relationsFromAssets(
  assets: TianwangCompleteAssetBundle,
  index: TianwangNovelIndex,
): Array<{ from: string; to: string; type: string; chapters: number[]; evidence: string }> {
  // 证据里只有 nodeId（chapter-0001 这种），章号要回索引里查。
  const chapterByNode = new Map(index.chapters.map((c) => [c.id, c.chapterNumber]));
  const nameById = new Map<string, string>();
  for (const group of Object.values(assets.domain)) {
    if (!Array.isArray(group)) continue;
    for (const item of group as ReadonlyArray<{ id?: string; name?: string }>) {
      if (item?.id && item?.name) nameById.set(item.id, item.name);
    }
  }
  const out: Array<{ from: string; to: string; type: string; chapters: number[]; evidence: string }> = [];
  let dropped = 0;
  for (const relation of assets.domain.relations) {
    const from = nameById.get(relation.sourceAssetId);
    const to = nameById.get(relation.targetAssetId);
    const type = relation.kind;
    if (!from || !to || !type || from === to) { dropped += 1; continue; }
    out.push({
      from, to, type,
      chapters: [...new Set(
        relation.evidenceRefs
          .map((ref) => chapterByNode.get(ref.nodeId))
          .filter((n): n is number => Number.isInteger(n) && (n as number) > 0),
      )].sort((a, b) => a - b),
      evidence: relation.summary,
    });
  }
  if (dropped > 0) {
    // 静默丢弃是这套代码栽过的跟头——丢了多少必须说出来。
    console.warn(`[tianwang] 关系归一：${assets.domain.relations.length} 条中丢弃 ${dropped} 条（两端解析不到或关系标签缺失）`);
  }
  return out;
}
