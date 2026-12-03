import { AGENT_SERVER_PROFILE_KEYS, normalizeAgentClassification } from "@skoob/engine-contracts";
/**
 * 智能体统一组件（Agent Sync）
 * ============================================================
 * 所有智能体的 提取 / 生成 / 进化 / 派生 / 去重 / 完整性校验 / 落盘 /
 * 缓存 / 图谱同步 全部收敛到这个文件。编排各步骤（世界观/大纲/卷纲循环/
 * 正文）产出后统一调 {@link AgentSync.syncAfterStep}，仿真与正文提示词
 * 读取同一份智能体数据（缓存优先，落盘为准）。
 *
 * 概念约定（全书统一）：
 * - 一律称「智能体」（Agent）；
 * - 落盘文件保留 `agent_cards.json`（内部实现细节，避免数据迁移）；
 * - 智能体按 {@link AgentCardSchema} 接收，已知字段即时保存，未提及字段允许为空；
 * - 派生：按实体大类（组织/势力/概念/职业/物品/功法）且权重 ≥60、只派生
 *   1 层、记录父子关系（belongsTo + 图谱 BELONGS_TO 边）；人物不派生；
 * - 进化：已有智能体在剧情中出现新信息时更新同一张卡；
 * - 提取用 LLM，不做 NER（NER 仅图谱本体）；图谱同步经回调注入，
 *   本文件不依赖 tianyan 引擎（core 层保持纯净）。
 */
import { z } from "zod";
import { mergeCurrentAgentProfile } from "./profile-read.js";
import { unwrapAgentProfile } from "./agent-profile-record.js";
import { clampPlotWeight } from "../tianwang/plot-weight.js";
import { DECONSTRUCTION_DISPLAY_LABELS_PROMPT } from "../tianwang/display-labels.js";
import { renderAgentCardContract } from "./prompt-skills.js";
import { createHash } from "node:crypto";
import { profileReadCache, profileDataSourceNamespace, invalidateProfileReads, type ProfileReadCache } from './profile-read-cache.js';
import { AsyncLocalStorage } from "node:async_hooks";
// 书内文件走门面：底下是 PG + 对象存储，`books/<id>/` 那条磁盘链路已经删了。
import { createBookFs, type BookFs } from "../state/book-fs.js";
import { join, dirname } from "node:path";
import { chatCompletion, type LLMClient } from "../llm/provider.js";
import { withLlmCallScope } from "../llm/call-log.js";
import { withMechanicalThinkingPolicy } from "../llm/thinking-policy.js";
import { workflowUsageFromLLMUsage } from "../llm/usage-cost.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import type { WorkflowUsage } from "../workflow/contracts.js";
import { parseModelJson } from "../utils/model-json.js";
import type { OutlineCheckpoints } from "../creation-loop/outline-checkpoints.js";
import type { CheckpointFacts } from "../creation-loop/chapter-checkpoints.js";
import { chapterJson } from "../creation-loop/chapter-checkpoints.js";
import { captureLlmCallIds } from "../llm/call-log.js";
import { observeExecutionSpan } from '../utils/execution-span.js';

export interface AgentSyncJournal extends Partial<CheckpointFacts> {
  readonly stage?: OutlineCheckpoints<Record<string, unknown>>["stage"];
}
export interface AgentSyncExecution {
  /** Conflict bases bypass reusable snapshots; ownership/cancellation checks still run. */
  readonly fresh?: boolean;
  readonly signal?: AbortSignal;
  readonly assertActive?: () => Promise<void>;
  readonly checkpoints?: AgentSyncJournal;
}
export interface AgentProfileChange {
  readonly uid?: string;
  readonly name: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly evidence?: unknown;
  readonly before?: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// 智能体完整模板（权威 schema：生成/进化/派生共用，缺失事实不补造，扩展属性保留）
// ---------------------------------------------------------------------------

export const AGENT_TYPE_IDS = [
  "protagonist", "antagonist", "faction_leader", "ally_mentor",
  "supporting", "media", "specialist", "public", "background",
] as const;

export type AgentType = string;

const AGENT_TYPE_ZH: Readonly<Record<string, string>> = {
  protagonist: "主角型", antagonist: "反派·对立型", faction_leader: "势力代表型",
  ally_mentor: "盟友·导师型", supporting: "配角型", media: "媒体型",
  specialist: "特殊能力型", public: "舆情主体型", background: "背景器物型",
};

/** 智能体卡 schema：14 字段完整模板 + 父子关系字段 belongsTo。 */
export const AgentCardSchema = z.object({
  /** 名册服务确认的稳定身份，模型不得创建或更换。 */
  uid: z.string().min(1).optional(),
  tier: z.enum(["major", "minor"]).default("minor"),
  name: z.string().min(1),
  kind: z.string().optional(),
  type: z.string().nullish().transform(value => value ?? ""),
  persona: z.string().nullish().transform(value => value ?? ""),
  appearance: z.string().nullish().transform(value => value ?? ""),
  bio: z.string().nullish().transform(value => value ?? ""),
  goal: z.string().nullish().transform(value => value ?? ""),
  conflict: z.string().nullish().transform(value => value ?? ""),
  abilities: z.string().nullish().transform(value => value ?? ""),
  relationships: z.string().nullish().transform(value => value ?? ""),
  growth: z.string().nullish().transform(value => value ?? undefined),
  /*
   * 剧情权重：**夹取**到 [1, 100],不是拒收。
   *
   * 它是排序用的权重（谁先出档案、谁参与派生），不是正确性不变量。
   * 以前写 min(10)：模型给背景地名（「大盘岭」「永定门」）打 3、5 分——
   * 完全合理的判断——整张已经生成好的档案卡就因为这一个数字被整张丢掉。
   * 红楼一次拆书就这样掉了 11 张。上界同理:给 120 就按 100 收。
   */
  plot_weight: z.coerce.number().int().catch(50).transform((n) => Math.max(1, clampPlotWeight(n) ?? 50)),
  flow_tags: z.array(z.string().min(1)).optional(),
  /** 父子关系：由谁派生（父智能体名）；图谱 BELONGS_TO 边同源。 */
  belongsTo: z.string().optional(),
}).passthrough();

export type AgentCard = z.infer<typeof AgentCardSchema>;

/** 派生权重门槛；进化保留所有新事实，不按权重跳过。EVOLVE 常量仅作旧调用兼容。 */
export const DERIVE_WEIGHT_THRESHOLD = 60;
export const EVOLVE_WEIGHT_THRESHOLD = 60;
/** 单实体每次派生数量上限。 */
export const DERIVE_MAX_PER_ENTITY = 4;

/** 提取出的实体（LLM 提取结果，不做 NER）。 */
export interface ExtractedEntity {
  readonly name: string;
  readonly entityType: AgentType | "Organization" | "Location" | "Concept" | "Profession" | "Artifact" | "Ability";
  /** new=首次登场；existing=已有智能体在本次产出中再次出现。 */
  readonly status: "new" | "existing";
  /** existing 时命中已有智能体的名字（图谱/agent_cards 关联键）。 */
  readonly matchedName?: string;
  /** 本次产出中关于该智能体的新信息片段（能力/关系/状态变化；无则为空）。 */
  readonly newInfo?: string;
  readonly plot_weight: number;
  /** 是否参与本次仿真/正文（当前剧情活跃）。 */
  readonly active: boolean;
}

/** 图谱同步回调（server 注入，core 不依赖 tianyan）。 */
export interface AgentGraphSync {
  /** Resolves current book/graph context before any retained cache hit. */
  cacheScope?(input: { bookId: string } & AgentSyncExecution): Promise<string>;
  /** Resolve book configuration and graph engine once for this synchronization batch. */
  forBatch?(input: { bookId: string } & AgentSyncExecution): Promise<AgentGraphSync>;
  listIdentities?(input: { bookId: string } & AgentSyncExecution): Promise<ReadonlyArray<Record<string, unknown>>>;
  readProfilesByIdentity?(input: { bookId: string; agentUids?: ReadonlyArray<string>; entityUids?: ReadonlyArray<string>; names?: ReadonlyArray<string> } & AgentSyncExecution): Promise<ReadonlyArray<Record<string, unknown>>>;
  readRegisteredProfiles?(input: { bookId: string; agentUids?: ReadonlyArray<string>; names?: ReadonlyArray<string> } & AgentSyncExecution): Promise<ReadonlyArray<Record<string, unknown>>>;
  /**
   * 读图谱里已沉淀的智能体（本书）。
   *
   * PG 保存当前档案，图谱保留关系与剧情事实，agent_cards.json 只是历史快照。缺了这个读口，
   * {@link AgentSync.load} 只能看见快照——「都市怪谈」那本书快照是空的、图谱里
   * 却躺着 33 个智能体，于是章纲提到它们时全都判成「新实体」重新造一张卡，
   * 而不是拿已有档案去进化。已有的 persona 既没被当成上下文，也没被补全。
   */
  listProfiles?(input: { bookId: string } & AgentSyncExecution): Promise<ReadonlyArray<Record<string, unknown>>>;
  /** Full roster profiles joined to this book's cast bindings. */
  listBoundProfiles?(input: { bookId: string; agentUids?: ReadonlyArray<string>; names?: ReadonlyArray<string> } & AgentSyncExecution): Promise<ReadonlyArray<Record<string, unknown>>>;
  /** 同步同一 UID 的名册与图谱画像，返回服务端确认的身份供快照保留。 */
  writeProfile?(input: { bookId: string; name: string; card: AgentCard } & AgentSyncExecution): Promise<{ uid: string } | void>;
  /** 派生子智能体时写 BELONGS_TO 边（父 → 子）。 */
  writeBelongsTo?(input: { bookId: string; parentName: string; childName: string } & AgentSyncExecution): Promise<void>;
}

export interface AgentSyncDeps {
  readonly profileCache?: ProfileReadCache;
  readonly projectRoot: string;
  /** 固定 LLM 配置（无 resolveLLM 时使用）。 */
  readonly client?: LLMClient;
  readonly model?: string;
  /** 按书动态解析 LLM（server 注入——与编排 foundation 同一解析路径）。 */
  readonly resolveLLM?: (bookId?: string) => Promise<{ client: LLMClient; model: string }>;
  readonly language?: "zh" | "en";
  readonly genreId?: string;
  readonly graph?: AgentGraphSync;
  readonly onProgress?: (event: { bookId: string; stepType: SyncAfterStepOptions["stepType"]; done: number; total: number }) => void;
  /**
   * 质量事件回调（server 注入日志/告警）。
   * 不注入时回落到 console.warn —— 无论如何都不再静默吞掉。
   */
  readonly onQuality?: (event: {
    readonly kind: "reject" | "repaired" | "give-up";
    readonly bookId: string;
    readonly name: string;
    readonly missing: ReadonlyArray<string>;
    readonly reason: string;
    readonly attempt: number;
  }) => void;
}

export interface SyncAfterStepOptions extends AgentSyncExecution {
  readonly stepType: "worldview" | "title_synopsis" | "outline" | "chapter_plan" | "chapter_write";
  /** 本步骤产出文本（正文/章纲/大纲/世界观），用于 LLM 提取。 */
  readonly outputText: string;
  /** 结构化实体（大纲 roles/entities 等），与 LLM 提取结果合并。 */
  readonly structuredEntities?: ReadonlyArray<{ name: string; type?: string; description?: string }>;
  /** 参与名单（章纲声明的本循环出场智能体）——限定仿真/正文视角；缺省则全量处理。 */
  readonly manifest?: ReadonlyArray<{ name: string; roleInCycle?: string }>;
  /** 派生开关（可派生大类实体是否派生）。 */
  readonly derive?: boolean;
  /**
   * 同一次调用产出的完整智能体卡（世界观/大纲 schema 的 roles）——
   * 直接校验落卡（新增或替换权威新档案），跳过 LLM 提取（省一次调用）。
   */
  readonly roles?: ReadonlyArray<Record<string, unknown>>;
  readonly profileChanges?: ReadonlyArray<AgentProfileChange>;
  readonly onProgress?: (done: number, total: number) => Promise<void>;
}

export interface SyncResult {
  added: number;
  evolved: number;
  derived: number;
  skipped: number;
  total: number;
  status: "complete" | "partial";
  items: Array<{ uid?: string; name: string; status: "applied" | "unchanged" | "pending" | "failed"; error?: string; receipt?: string }>;
  usage: WorkflowUsage;
  callIds: string[];
}

/** 智能体生成的最大尝试次数（1 次生成 + 1 次带缺失字段的打回重做）。 */
const AGENT_GEN_MAX_ATTEMPTS = 2;

/**
 * 生成一张智能体卡的结果。
 *
 * 区分两种失败是这套流程的关键：`call-failed` 重试能好，`quality` 重试无益。
 * 全都退化成 `null` 的后果实测过——21 个角色 0 张卡，专家团静悄悄是空的。
 */
export type AgentCardOutcome =
  | {
      readonly ok: true;
      readonly card: AgentCard;
      /** 本次生成（含打回重做）累计的 token/成本。 */
      readonly usage: WorkflowUsage;
    }
  | {
      readonly ok: false;
      /** call-failed = 模型调用/解析失败（可重试）；quality = 连续输出都缺字段（重试无益）。 */
      readonly kind: "call-failed" | "quality";
      readonly name: string;
      readonly reason: string;
      /** 质量不达标时缺的字段，用于给用户看清楚差在哪。 */
      readonly missing: ReadonlyArray<string>;
      /** 失败前已烧掉的调用也要入账。 */
      readonly usage: WorkflowUsage;
    };

/** 大类可派生集合（组织/势力/概念/职业/物品/功法——按大类，不写死小类）。 */
const DERIVABLE_TYPES: ReadonlySet<string> = new Set([
  "Organization", "Faction", "Concept", "Profession", "Artifact", "Ability",
]);

function isDerivableType(entityType: string): boolean {
  return DERIVABLE_TYPES.has(entityType);
}

// ---------------------------------------------------------------------------
// 一套标准，两种投影
// ---------------------------------------------------------------------------
/**
 * 智能体只有**一套档案**（AgentCard），仿真配置是它的投影，不是另一份数据。
 *
 * 历史问题（2026-08-28 统一）：系统里长出了两套互不认识的智能体——
 *   天衍仿真画像  7 字段（id/name/persona/bio/agent_type/plot_participation/…）
 *                为 72 轮发帖评论而生，由 profile-generator 产出
 *   小说智能体卡  14 字段（tier/type/goal/conflict/abilities/growth/…）
 *                为写作而生，由 agent-sync 产出
 * 两者却共用 `agent_cards.json` 和同一批图谱字段。实测后果：
 * 记忆猎手落盘 15 条，**0 条能通过 AgentCardSchema**（字段名都对不上：
 * agent_type≠type、plot_participation≠plot_weight，且完全没有 goal/conflict）。
 * AgentSync.load() 于是永远读到空数组——进化/去重/派生全部空转。
 *
 * 现在的规矩：
 *   - 存储只有一份：AgentCard；
 *   - 仿真要的配置由 {@link toSimulationConfig} 投影出来；
 *   - 历史薄记录由 {@link normalizeAgentRecord} 升格，不再静默丢弃。
 */

/** 仿真运行时（wonderwall）真正消费的字段。 */
export interface SimulationAgentConfig {
  readonly agent_id: number;
  readonly name: string;
  readonly username: string;
  /** → UserInfo.bio + 提示词的 description_block。 */
  readonly description: string;
  /** → UserInfo.personality + other_info.user_profile：**决定智能体怎么行动**。 */
  readonly user_char: string;
  readonly agent_type: string;
  readonly plot_participation: number;
}

/**
 * 把完整档案渲染成仿真人设（user_char）。
 *
 * 这是「一套标准」最大的收益点：以前喂给仿真的 user_char 只有 persona
 * （常常就「主角」两个字），智能体没有动机，发帖全是空话。现在把目标、
 * 冲突、能力、关系一起给它——推演里的行为才有依据。
 */
export function renderSimulationPersona(card: {
  readonly persona?: string;
  readonly goal?: string;
  readonly conflict?: string;
  readonly abilities?: string;
  readonly relationships?: string;
}): string {
  const parts = [card.persona ?? ""];
  if (card.goal) parts.push(`目标：${card.goal}`);
  if (card.conflict) parts.push(`处境与阻力：${card.conflict}`);
  if (card.abilities) parts.push(`能力与资源：${card.abilities}`);
  if (card.relationships) parts.push(`关系：${card.relationships}`);
  return parts.filter(Boolean).join("；");
}

/** AgentCard → 仿真配置（投影，不是另存一份）。 */
export function toSimulationConfig(card: AgentCard, agentId: number): SimulationAgentConfig {
  return {
    agent_id: agentId,
    name: card.name,
    // wonderwall 用 username 做 UserInfo.name/userName；中文名直接用，够稳定
    username: card.name,
    description: card.bio,
    user_char: renderSimulationPersona(card),
    agent_type: card.type,
    plot_participation: card.plot_weight,
  };
}

/** 天衍仿真画像/历史薄记录的形状（字段名与 AgentCard 不同）。 */
interface ThinAgentRecord {
  readonly kind?: unknown;
  readonly source_entity_type?: unknown;
  readonly name?: unknown;
  readonly persona?: unknown;
  readonly bio?: unknown;
  readonly description?: unknown;
  readonly user_char?: unknown;
  readonly agent_type?: unknown;
  readonly agentType?: unknown;
  readonly type?: unknown;
  readonly plot_participation?: unknown;
  readonly plot_weight?: unknown;
  readonly plotWeight?: unknown;
  readonly flowTags?: unknown;
  readonly flow_tags?: unknown;
  readonly tier?: unknown;
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** 各分类的既定剧情权重（与 classifyAgentType 的产出口径一致）。 */
const AGENT_TYPE_WEIGHT: Readonly<Record<AgentType, number>> = {
  protagonist: 99, antagonist: 90, faction_leader: 80, ally_mentor: 70,
  supporting: 55, media: 60, specialist: 60, public: 15, background: 20,
};

/**
 * 把任意来源的智能体记录归一成 AgentCard 骨架。
 *
 * 用于**读取**历史数据与仿真画像：字段名对齐（agent_type→type、
 * plot_participation→plot_weight），缺的字段留空由调用方决定是补齐还是丢弃。
 * 不做 schema 校验——校验交给 {@link validateAgentCard}，职责分开。
 */
export function normalizeAgentRecord(raw: unknown): Partial<AgentCard> & { name: string } {
  const r = (raw ?? {}) as ThinAgentRecord;
  const isTypeId = (v: string): boolean => (AGENT_TYPE_IDS as ReadonlyArray<string>).includes(v);
  const rawTier = str(r.tier);
  /**
   * tier 字段被污染过：两个写图谱的调用点都写成 `tier: card.agent_type`，
   * 于是图谱里 49 个节点的 tier 装的是 faction_leader/background 这类**类型**值，
   * 而不是 major/minor 层级。写侧已修（agentType 独立成字段），读侧这里兜底——
   * tier 里出现类型值时按类型解释，别当层级用，也别把它当缺失丢掉。
   */
  const tierIsPolluted = rawTier !== "" && isTypeId(rawTier);
  const rawType = str(r.type) || str(r.agentType) || str(r.agent_type) || (tierIsPolluted ? rawTier : "");
  const { kind, agentType: type } = normalizeAgentClassification({ kind: str(r.kind) || str(r.source_entity_type), agentType: rawType });
  const weightRaw = typeof r.plot_weight === "number" ? r.plot_weight
    : typeof r.plot_participation === "number" ? r.plot_participation
    : typeof r.plotWeight === "number" ? r.plotWeight
    : undefined;
  // 权重缺失时按类型的既定权重补：分类本身就带权重语义（主角99/反派90/势力80…）。
  const weight = weightRaw ?? (isTypeId(type) ? AGENT_TYPE_WEIGHT[type as AgentType] : undefined);
  return {
    ...(raw && typeof raw === "object" ? raw : {}),
    name: str(r.name),
    ...(type ? { type: type as AgentType } : {}),
    ...(str(r.kind) || kind !== "character" || rawType !== type ? { kind } : {}),
    // 薄记录没有 tier（或 tier 被写成了类型值）：按权重推——高权重是核心智能体
    ...(rawTier === "major" || rawTier === "minor"
      ? { tier: rawTier }
      : weight !== undefined ? { tier: weight >= 80 ? "major" as const : "minor" as const } : {}),
    ...(weight !== undefined ? { plot_weight: weight } : {}),
    ...(Array.isArray(r.flow_tags) ? { flow_tags: r.flow_tags } : Array.isArray(r.flowTags) ? { flow_tags: r.flowTags } : {}),
    ...(str(r.persona) || str(r.user_char) ? { persona: str(r.persona) || str(r.user_char) } : {}),
    ...(str(r.bio) || str(r.description) ? { bio: str(r.bio) || str(r.description) } : {}),
  };
}

/** 渲染完整档案 Markdown（content 字段，兼容既有 agent_cards 格式）。 */
export function renderAgentContent(card: AgentCard): string {
  const tags = (card.flow_tags ?? []).join("、");
  const lines = [
    `# ${card.name}`,
    "",
    `- 分类：${AGENT_TYPE_ZH[card.type] ?? card.type}`,
    `- 档位：${card.tier === "major" ? "主要" : "次要"}`,
    `- 人设（三层标签）：${card.persona}`,
    `- 外貌：${card.appearance}`,
    `- 简介：${card.bio}`,
    `- 目标：${card.goal}`,
    `- 冲突线：${card.conflict}`,
    `- 能力与资源：${card.abilities}`,
    `- 关系：${card.relationships}`,
    ...(card.growth ? [`- 成长弧线：${card.growth}`] : []),
    `- 剧情参与：${card.plot_weight}`,
    ...(tags ? [`- 标签：${tags}`] : []),
    ...(card.belongsTo ? [`- 隶属：${card.belongsTo}`] : []),
    ...Object.entries(agentProfileExtra(card)).map(([key, value]) => `- ${key}：${typeof value === "string" ? value : JSON.stringify(value)}`),
  ];
  return lines.join("\n");
}

/** 逐卡校验身份和格式：缺少文学字段的部分档案照常保留。 */
/**
 * 校验一张卡并说清楚**哪儿不合格**。
 *
 * 原来三处 safeParse 全是 `.filter(success)` 静默丢弃：LLM 少写一个字段，
 * 整张卡无声消失，日志里什么都看不到。结果就是有的书 15 张卡、有的书 0 张，
 * 而没人知道为什么（实测：废土梦机 0 张 / 记忆猎手 15 张）。
 */
export function validateAgentCard(raw: unknown): {
  readonly ok: boolean;
  readonly card?: AgentCard;
  /** 不合格的字段名，用于生成"打回重做"的定向提示。 */
  readonly missing: ReadonlyArray<string>;
  readonly reason: string;
} {
  const parsed = AgentCardSchema.safeParse(raw && typeof raw === "object" && !Array.isArray(raw) ? normalizeAgentRecord(raw) : raw);
  if (parsed.success) return { ok: true, card: parsed.data, missing: [], reason: "" };
  const missing = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(根)"))];
  const reason = parsed.error.issues
    .slice(0, 6)
    .map((i) => `${i.path.join(".") || "(根)"}: ${i.message}`)
    .join("; ");
  return { ok: false, missing, reason };
}

export function parseAgentCards(raw: unknown): AgentCard[] {
  const arr = Array.isArray((raw as { roles?: unknown } | null)?.roles)
    ? (raw as { roles: unknown[] }).roles
    : raw && typeof raw === "object" && "name" in (raw as object)
      ? [raw]
      : [];
  const cards: AgentCard[] = [];
  for (const r of arr) {
    const parsed = AgentCardSchema.safeParse(normalizeAgentRecord(r));
    if (parsed.success) cards.push(parsed.data);
  }
  return cards;
}

/** Keep novel profile attributes through persistence and prompt rendering. */
/** profile_extra 里由专用入口维护的键：记忆摘要（收口器）、当前境界（章节结算）、分身来源（二创）。 */
export const PROTECTED_PROFILE_EXTRA_KEYS = AGENT_SERVER_PROFILE_KEYS;

export function agentProfileExtra(card: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const known = new Set(["uid", "agent_uid", "tier", "name", "type", "persona", "appearance", "bio", "goal", "conflict", "abilities", "relationships", "growth", "plot_weight", "flow_tags", "belongsTo", "content", "fieldStates", "sourceAssetRefs", "sourceRevision", "profileExtra", "agent_type", "agentType", "plot_participation", "plotWeight", "flowTags", "graphId", "role", "description", "kind",
    // Registered-row and graph transport metadata are not novel profile attributes.
    "ownerUserId", "origin", "status", "createdAt", "updatedAt", "parentUid", "fromTemplate", "coverKey", "entityUid", "entity_uid", "nodeId", "graph_id", "profileRecorded", "source_entity_type",
    // 仿真沉淀的记忆摘要、当前境界、分身来源只由 setAgentProfileExtraKey 写；卡片来回投影时不许带回旧值。
    ...PROTECTED_PROFILE_EXTRA_KEYS]);
  const nested = card.profileExtra && typeof card.profileExtra === "object" ? card.profileExtra as Record<string, unknown> : {};
  const extra = Object.fromEntries(Object.entries(nested).filter(([key]) => !(PROTECTED_PROFILE_EXTRA_KEYS as readonly string[]).includes(key)));
  return { ...extra, ...Object.fromEntries(Object.entries(card).filter(([key]) => !known.has(key))) };
}

/** Merge observed facts without replacing earlier segments or inventing missing facts. */
export function mergeAgentCards(previous: AgentCard, next: AgentCard): AgentCard {
  const merge = (a: unknown, b: unknown): unknown => {
    if (b === undefined || b === null || b === "") return a;
    if (a === undefined || a === null || a === "") return b;
    if (typeof a === "string" && typeof b === "string") return a === b ? a : `${a}\n${b}`;
    if (Array.isArray(a) && Array.isArray(b)) return [...new Map([...a, ...b].map(value => [JSON.stringify(value), value])).values()];
    if (typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      const result = { ...(a as Record<string, unknown>) };
      for (const [key, value] of Object.entries(b as Record<string, unknown>)) result[key] = merge(result[key], value);
      return result;
    }
    return b;
  };
  const result = merge(previous, next) as AgentCard;
  return { ...result, uid: previous.uid, name: previous.name, tier: previous.tier === "major" || next.tier === "major" ? "major" : "minor", type: next.type || previous.type, plot_weight: Math.max(previous.plot_weight, next.plot_weight) };
}

/** A legacy graph profile may retain its UID when its same-book roster row is missing. */
export async function resolveBookProfileUid(input: {
  bookId: string;
  uid: unknown;
  graphProfiles: ReadonlyArray<Record<string, unknown>>;
  readAgent: (uid: string) => Promise<{ uid: string; origin: string } | null>;
}): Promise<string | undefined> {
  if (typeof input.uid !== "string" || !input.uid) return undefined;
  const existing = await input.readAgent(input.uid);
  if (existing) {
    if (existing.origin !== `book:${input.bookId}`) throw new Error("智能体身份与当前作品不一致");
    return existing.uid;
  }
  return input.graphProfiles.some(profile => profile.uid === input.uid) ? input.uid : undefined;
}

// ---------------------------------------------------------------------------
// 智能体统一服务（缓存池 + 提取/生成/进化/派生/落卡）
// ---------------------------------------------------------------------------

export class AgentSync {
  /** Counts are presentation hints only; full cards/defects share the invalidatable read cache. */
  private readonly cachedCounts = new Map<string, number>();
  private readonly execution = new AsyncLocalStorage<{
    options: AgentSyncExecution; graph?: AgentGraphSync;
    records?: Map<string, Record<string, unknown>>;
    usage: WorkflowUsage; callIds: Set<string>;
  }>();

  private async assertActive(): Promise<void> {
    const options = this.execution.getStore()?.options;
    options?.signal?.throwIfAborted();
    await options?.assertActive?.();
    options?.signal?.throwIfAborted();
  }
  private async appendFact(key: string, value: unknown): Promise<string | undefined> {
    return this.execution.getStore()?.options.checkpoints?.appendFact?.(key, value);
  }
  invalidate(bookId: string): void { this.cachedCounts.delete(bookId); invalidateProfileReads({bookId}); }

  private bookFs: BookFs | undefined;

  /** 懒建：deps 是构造参数属性，字段初始化器里还读不到它。 */
  private get fs(): BookFs {
    this.bookFs ??= createBookFs(join(this.deps.projectRoot, "books"));
    return this.bookFs;
  }

  constructor(private readonly deps: AgentSyncDeps) {}

  private async syncProfile(bookId: string, card: AgentCard, graph = this.deps.graph): Promise<void> {
    await this.assertActive();
    graph = this.execution.getStore()?.graph ?? graph;
    const options = this.execution.getStore()?.options;
    const identity = await graph?.writeProfile?.({ bookId, name: card.name, card, ...options });
    if (!identity?.uid) return;
    if (card.uid && card.uid !== identity.uid) throw new Error("智能体 UID 不一致，停止档案同步");
    card.uid = identity.uid;
    await this.appendFact(`profile-result:${card.uid}`, { status: "applied", uid: card.uid, card });
    await this.assertActive();
  }

  /** The observer asks only for current-book targets, never all full profile texts. */
  async readProfilesForObservation(bookId: string, entities: ReadonlyArray<{ name: string; uid?: string; type?: string }>, execution: AgentSyncExecution = {}): Promise<Array<Record<string, unknown>>> {
    execution.signal?.throwIfAborted(); await execution.assertActive?.();
    if (!entities.length) return [];
    const graph = await this.deps.graph?.forBatch?.({ bookId, ...execution }) ?? this.deps.graph;
    const agentUids = [...new Set(entities.flatMap(entity => entity.uid ? [entity.uid] : []))];
    const names = [...new Set(entities.filter(entity => !entity.uid).map(entity => entity.name))];
    const [profiles, bound] = await Promise.all([
      graph?.readProfilesByIdentity
        ? graph.readProfilesByIdentity({ bookId, agentUids, names, ...execution })
        : (async () => [...await graph?.listProfiles?.({ bookId, ...execution }) ?? []].filter(profile => agentUids.includes(String(profile.uid)) || names.includes(String(profile.name))))(),
      graph?.readRegisteredProfiles?.({ bookId, agentUids, names, ...execution }) ?? graph?.listBoundProfiles?.({ bookId, agentUids, names, ...execution }) ?? [],
    ]);
    execution.signal?.throwIfAborted(); await execution.assertActive?.();
    const merged = new Map<string, Record<string, unknown>>();
    for (const profile of profiles) merged.set(typeof profile.uid === "string" ? profile.uid : `legacy:${String(profile.entityUid ?? profile.entity_uid ?? profile.nodeId ?? profile.name)}`, { ...profile, ...normalizeAgentRecord(profile) });
    for (const profile of bound) {
      if (typeof profile.uid !== "string") continue;
      merged.set(profile.uid, mergeCurrentAgentProfile({ ...profile, ...normalizeAgentRecord(profile) }, merged.get(profile.uid)));
    }
    return [...merged.values()];
  }

  private cardsPath(bookId: string): string {
    return join(this.deps.projectRoot, "books", bookId, "story", "tianyan", "agent_cards.json");
  }

  /**
   * 批量校验一组卡，**逐张上报被丢弃的原因**。
   * 直接用 parseAgentCards 会静默扔掉半成品，排查时无迹可寻。
   */
  private acceptCards(bookId: string, raw: unknown, source: string): AgentCard[] {
    const arr = Array.isArray((raw as { roles?: unknown } | null)?.roles)
      ? (raw as { roles: unknown[] }).roles
      : Array.isArray(raw) ? raw : [];
    const ok: AgentCard[] = [];
    for (const r of arr) {
      const v = validateAgentCard(r);
      if (v.ok && v.card) { ok.push(v.card); continue; }
      const name = (r as { name?: unknown })?.name;
      this.reportQuality({
        kind: "give-up", bookId,
        name: typeof name === "string" && name ? `${name}(${source})` : `(未命名·${source})`,
        missing: v.missing, reason: v.reason, attempt: 1,
      });
    }
    return ok;
  }

  /**
   * 读全部智能体（缓存优先；服务重启后首次读盘重建缓存）。
   *
   * 落盘记录**先过 {@link normalizeAgentRecord} 归一字段名再校验**：历史数据
   * 与天衍仿真画像用的是 agent_type/plot_participation，直接 safeParse 会全军
   * 覆没（记忆猎手 15 条命中 0 条），进化/派生/去重随之空转。归一之后仍然
   * 不过的，才是真正的半成品档案——由 {@link loadWithDefects} 报出来。
   */
  async load(bookId: string): Promise<AgentCard[]> {
    const { cards } = await this.loadWithDefects(bookId);
    return cards;
  }

  /**
   * 读全部智能体并报告残缺档案。
   *
   * defects 里的每一条都是「存在但不达标」的智能体：召唤它、拿它跑仿真都
   * 只能得到半成品行为。补齐入口是 {@link generateCard}（带修复重试）。
   */
  async loadWithDefects(
    bookId: string,
  ): Promise<{ cards: AgentCard[]; defects: Array<{ name: string; missing: string[] }> }> {
    await this.assertActive();
    const context=this.execution.getStore(),graph=context?.graph??this.deps.graph;
    const graphId=await graph?.cacheScope?.({bookId,...context?.options});
    const load=async()=>{
      const records = await this.readAllRecords(bookId);
      const cards: AgentCard[] = [],defects: Array<{name:string;missing:string[]}>=[];
      for (const record of records.values()) {
        const merged = { ...record, ...normalizeAgentRecord(record) };
        const verdict = validateAgentCard(merged);
        if (verdict.ok && verdict.card) cards.push(verdict.card);
        else if (merged.name) defects.push({ name: String(merged.name), missing: [...verdict.missing] });
      }
      return {cards,defects};
    };
    const result=graphId?await (this.deps.profileCache??profileReadCache).read({namespace:`${profileDataSourceNamespace()}:${this.deps.projectRoot}`,bookId,graphId,projection:'combined'},'cards-and-defects',load,{fresh:context?.options.fresh}):await load();
    await this.assertActive();this.cachedCounts.set(bookId,result.cards.length);
    return result;
  }

  /** PG owns current fields; graph and snapshots supplement the same UID without replacing it. */
  private async readAllRecords(bookId: string, graphProfiles?: ReadonlyArray<Record<string, unknown>>, registeredProfiles?: ReadonlyArray<Record<string, unknown>>): Promise<Map<string, Record<string, unknown>>> {
    const context = this.execution.getStore();
    if (!graphProfiles && context?.records) return context.records;
    const graph = context?.graph ?? this.deps.graph;
    const raw = await this.fs.readFile(this.cardsPath(bookId), "utf-8").catch(error => { if ((error as { code?: string }).code === "ENOENT") return "[]"; throw error; });
    let snapshots: Record<string, unknown>[];
    try { snapshots = JSON.parse(raw); }
    catch { throw new Error("已有档案快照无法解析，原始内容已保留，需先修复该快照再同步。"); }
    if (!Array.isArray(snapshots)) throw new Error("已有档案快照不是记录数组，原始内容已保留。");
    const [graphRead, boundRead] = await Promise.allSettled([
      graphProfiles ? Promise.resolve(graphProfiles) : graph?.listProfiles?.({ bookId, ...context?.options }) ?? Promise.resolve([]),
      registeredProfiles ? Promise.resolve(registeredProfiles) : graph?.listBoundProfiles?.({ bookId, ...context?.options }) ?? Promise.resolve([]),
    ]);
    if (boundRead.status === "rejected") throw boundRead.reason;
    const projected = graphRead.status === "fulfilled" ? graphRead.value : [];
    const candidates = [...projected, ...snapshots].filter(row => row && typeof row === "object");
    const agentUids = [...new Set(candidates.flatMap(row => typeof row.uid === "string" && row.uid ? [row.uid] : []))];
    const names = [...new Set(candidates.filter(row => !row.uid).flatMap(row => typeof row.name === "string" ? [row.name] : []))];
    const registered = !registeredProfiles && (agentUids.length || names.length)
      ? await graph?.readRegisteredProfiles?.({ bookId, agentUids, names, ...context?.options }) ?? [] : [];
    const current = [...boundRead.value, ...registered];
    // A failed projection must not hide a registered PG roster. With no PG read port retain the old failure contract.
    if (graphRead.status === "rejected" && !graph?.listBoundProfiles && !graph?.readRegisteredProfiles) throw graphRead.reason;
    const byIdentity = new Map<string, Record<string, unknown>>();
    const keyOf = (row: Record<string, unknown>) => typeof row.uid === "string" && row.uid ? `uid:${row.uid}` : `name:${String(row.name ?? "")}`;
    for (const row of projected) if (typeof row.name === "string" && row.name.trim()) {
      if (row.uid && byIdentity.has(keyOf(row))) throw new Error("图谱档案身份不唯一，停止同步");
      byIdentity.set(keyOf(row), { ...row });
    }
    for (const row of snapshots) {
      if (!row || typeof row.name !== "string" || !row.name.trim()) continue;
      const exact = byIdentity.get(keyOf(row));
      if (!exact && row.uid && [...byIdentity.values()].some(item => item.name === row.name && item.uid && item.uid !== row.uid)
        && !current.some(item => item.uid === row.uid)) throw new Error("同名快照 UID 与图谱不一致，停止同步");
      const named = !row.uid ? [...byIdentity.values()].filter(item => item.name === row.name) : [];
      const previous = exact ?? (named.length === 1 ? named[0] : undefined);
      const merged = mergeCurrentAgentProfile({ ...row, ...(previous?.name ? { name: previous.name } : {}) }, previous);
      byIdentity.set(previous ? keyOf(previous) : keyOf(row), merged);
    }
    for (const row of current) {
      if (typeof row.uid !== "string" || !row.uid) continue;
      const normalized = { ...row, ...normalizeAgentRecord(row) };
      byIdentity.set(keyOf(row), mergeCurrentAgentProfile(normalized, byIdentity.get(keyOf(row))));
    }
    // Preserve name lookup for unambiguous legacy callers; duplicate names remain separate UID records.
    const counts = new Map<string, number>();
    for (const row of byIdentity.values()) counts.set(String(row.name), (counts.get(String(row.name)) ?? 0) + 1);
    return new Map([...byIdentity].map(([key, row]) => [counts.get(String(row.name)) === 1 ? String(row.name) : key, row]));
  }

  /**
   * 读这本书的世界观上下文（补全档案时的背景素材）。
   *
   * 极薄的记录（persona 字面就是「主角」「反派」两个字）没有任何信息量可供
   * 补全——实测都市怪谈 33 个智能体里，唯独主角王平和反派贞子补全失败，正是
   * 因为喂进去的只有那两个字。故事框架里明明写着「王平被校花方雨晴以红尘魔道
   * 舔狗术设局献祭」，不给模型就等于没有。
   */
  private async bookContext(bookId: string): Promise<string> {
    const storyDir = join(this.deps.projectRoot, "books", bookId, "story");
    const parts: string[] = [];
    for (const rel of ["outline/story_frame.md", "story_bible.md", "synopsis.md"]) {
      const text = await this.fs.readFile(join(storyDir, rel), "utf-8").catch(() => "");
      if (text.trim()) parts.push(text.trim());
    }
    return parts.join("\n\n");
  }

  /**
   * 修复无法通过 AgentCardSchema 的存量记录，保留其中仍然有效的既有字段。
   *
   * 已通过宽 schema 的稀疏档案不进入 defects；这里只处理身份或结构确实无效的
   * 记录。生成仍走 {@link generateCard}，失败的照旧留在 defects 里，不落半成品。
   */
  async repairDefects(
    bookId: string,
    opts: { limit?: number } = {},
  ): Promise<{ repaired: number; failed: Array<{ name: string; missing: string[] }> }> {
    const { cards, defects } = await this.loadWithDefects(bookId);
    if (defects.length === 0) return { repaired: 0, failed: [] };
    // 快照 ∪ 图谱：只读文件会漏掉「快照是空的、智能体全在图谱里」的书。
    const byName = await this.readAllRecords(bookId);
    const targets = defects.slice(0, Math.max(1, opts.limit ?? defects.length));
    const context = await this.bookContext(bookId);
    const next = [...cards];
    const failed: Array<{ name: string; missing: string[] }> = [];
    /**
     * 没修好的残缺记录必须原样留在盘上。
     *
     * save() 写的是它收到的全量数组——只传 cards（达标卡）等于把所有还没修好的
     * 记录删掉。实测代价：一次 limit=2 的修复把 15 条打到只剩 2 条。
     * 修复是「补」，任何情况下都不能变成「删」。
     */
    const untouched = new Map(byName);
    for (const c of cards) untouched.delete(c.name);
    for (const d of targets) {
      const prev = byName.get(d.name) ?? {};
      // 走 evolveCard 的补全模式，不是 generateCard 重造：
      // 已有的 persona/bio 是既定设定（用户看过、正文用过），补全只能在它之上
      // 长出缺失字段。重造会把人物写成另一个人。
      const card = await this.evolveCard(
        bookId,
        { ...prev, ...normalizeAgentRecord(prev), name: d.name } as Partial<AgentCard> & { name: string },
        context,
      );
      if (card) {
        next.push(card);
        untouched.delete(d.name);
        await this.syncProfile(bookId, card);
      } else {
        failed.push(d);
      }
    }
    await this.saveMixed(bookId, next, [...untouched.values()]);
    for (const f of failed) {
      this.reportQuality({
        kind: "give-up", bookId, name: f.name, missing: f.missing,
        reason: "存量残缺档案补全失败", attempt: 1,
      });
    }
    return { repaired: next.length - cards.length, failed };
  }

  /**
   * 落盘达标卡 + 原样保留尚未补全的残缺记录。
   *
   * {@link save} 会用传入数组整体覆盖文件，对「只修一部分」的场景是危险的。
   * 补全流程走这里：达标卡按标准序列化，残缺记录一字不动地写回去等下一轮。
   * 缓存只装达标卡——{@link load} 的语义不变。
   */
  private async saveMixed(
    bookId: string,
    cards: AgentCard[],
    leftovers: ReadonlyArray<Record<string, unknown>>,
  ): Promise<void> {
    await this.assertActive();
    const path = this.cardsPath(bookId);
    const before = await this.fs.readFile(path, "utf-8").catch(error => { if ((error as { code?: string }).code === "ENOENT") return null; throw error; });
    const serialized = cards.map(card => { const { content: _content, ...fields } = card; return { ...fields, content: renderAgentContent(card) }; });
    const content = JSON.stringify([...serialized, ...leftovers], null, 2);
    if (before === content) { this.cachedCounts.set(bookId, cards.length); invalidateProfileReads({bookId,projection:'snapshot'}); return; }
    const target = { path: "story/tianyan/agent_cards.json", before, content };
    await this.appendFact("profile-snapshot-intent", target);
    await this.assertActive();
    await this.fs.mkdir(dirname(path), { recursive: true });
    await this.assertActive();
    await observeExecutionSpan('profile.snapshot',{bookId,rows:serialized.length+leftovers.length},()=>this.fs.writeFile(path,content,'utf-8'));
    await this.appendFact("profile-snapshot", target);
    this.cachedCounts.set(bookId, cards.length);
    invalidateProfileReads({bookId,projection:'snapshot'});
    await this.assertActive();
  }

  /** 写全部智能体：落盘 + 刷缓存（唯一写入口，保证缓存与磁盘一致）。 */
  async save(bookId: string, cards: AgentCard[]): Promise<void> {
    await this.saveMixed(bookId, cards, []);
  }

  private lang(): "zh" | "en" {
    return this.deps.language ?? "zh";
  }

  /** 质量事件上报：注入了回调就走回调，否则至少打到 console —— 不再静默。 */
  private reportQuality(event: {
    kind: "reject" | "repaired" | "give-up";
    bookId: string; name: string;
    missing: ReadonlyArray<string>; reason: string; attempt: number;
  }): void {
    if (this.deps.onQuality) { this.deps.onQuality(event); return; }
    const tag = event.kind === "repaired" ? "已修正" : event.kind === "give-up" ? "放弃" : "打回";
    console.warn(
      `[agent-sync] 智能体卡${tag}: ${event.bookId}/${event.name} `
      + `(第 ${event.attempt} 次) 缺失=[${event.missing.join(",")}] ${event.reason}`,
    );
  }

  private async chat(
    bookId: string,
    system: string,
    user: string,
  ): Promise<{ readonly content: string; readonly usage: WorkflowUsage }> {
    await this.assertActive();
    const context = this.execution.getStore();
    const key = `model-result:${createHash("sha256").update(JSON.stringify([bookId, system, user])).digest("hex")}`;
    const previous = await context?.options.checkpoints?.readFacts?.<{ content: string; usage: WorkflowUsage }>(key);
    const reusable = [...previous ?? []].reverse().find(value => { try { parseModelJson(value.content); return true; } catch { return false; } });
    if (reusable) {
      await this.assertActive();
      return { content: reusable.content, usage: { tokens: 0, costUsd: 0 } };
    }
    const { client, model } = this.deps.resolveLLM
      ? await this.deps.resolveLLM(bookId)
      : { client: this.deps.client!, model: this.deps.model! };
    await this.assertActive();
    const captured = await captureLlmCallIds(async () => {
      try {
        return {
          response: await withLlmCallScope({ node: "chapter.agent-sync", stage: "chapter.agent-sync" }, () =>
            withMechanicalThinkingPolicy("chapter.agent-sync", () => chatCompletion(
              client,
              model,
              [
                { role: "system", content: system },
                { role: "user", content: user },
              ],
              {
                temperature: 0.8,
                signal: context?.options.signal,
                responseFormat: { type: "json_object" },
              },
            ))),
        };
      } catch (error) { return { error }; }
    });
    if (context) captured.callIds.forEach(id => context.callIds.add(id));
    if (!("response" in captured.value) || !captured.value.response) {
      await this.appendFact(`${key}:failed`, { callIds: captured.callIds, calls: captured.calls, error: String(captured.value.error) });
      if (context) for (const call of captured.calls) if (call.usage) context.usage = mergeWorkflowUsage(context.usage, workflowUsageFromLLMUsage(call.usage));
      await this.assertActive();
      throw captured.value.error;
    }
    const resp = captured.value.response;
    const result = { content: resp.content, usage: workflowUsageFromLLMUsage(resp.usage) };
    await this.appendFact(key, { ...result, callIds: captured.callIds, calls: captured.calls });
    if (context) {
      context.usage = mergeWorkflowUsage(context.usage, result.usage);
      captured.callIds.forEach(id => context.callIds.add(id));
    }
    await this.assertActive();
    return result;
  }

  private parseJson(content: string): unknown {
    return parseModelJson(content);
  }

  // -- 提取 ---------------------------------------------------------------

  /**
   * LLM 提取实体：输入产出文本 + 已有智能体名单，输出 new/existing 分流
   * （existing 附 newInfo 新信息片段），并给出剧情权重与活跃标记。
   * 不做 NER——NER 仅图谱本体，agent_cards 只进完整档案。
   */
  async extractEntities(bookId: string, text: string, opts?: {
    readonly manifest?: ReadonlyArray<{ name: string; roleInCycle?: string }>;
  }): Promise<ExtractedEntity[]> {
    // 空文本没有可提取的东西，别白烧一次调用。
    if (!text.trim()) return [];
    if (text.length > 6000) {
      const entities = new Map<string, ExtractedEntity>();
      for (let start = 0; start < text.length; start += 6000) {
        for (const entity of await this.extractEntities(bookId, text.slice(start, start + 6000), opts)) {
          const prior = entities.get(entity.name);
          entities.set(entity.name, prior ? { ...prior, ...entity, newInfo: [prior.newInfo, entity.newInfo].filter(Boolean).join("\n") } : entity);
        }
      }
      return [...entities.values()];
    }
    /**
     * 已有名单必须包含**残缺档案**，不能只给达标卡。
     *
     * 名单漏了它们，LLM 就会把「万象公司」判成 status=new，下游走重造分支——
     * 已有的 persona 白白丢掉。名单是这条链路认亲的唯一依据。
     */
    const known = await this.readAllRecords(bookId);
    const existingList = [...known.values()]
      .map((r) => {
        const n = normalizeAgentRecord(r);
        const t = n.type ? AGENT_TYPE_ZH[n.type] ?? n.type : "未分类";
        return `${n.name}（${t}${n.plot_weight !== undefined ? `,权重${n.plot_weight}` : ""}）`;
      })
      .join("、") || "(无)";
    const manifestList = opts?.manifest?.length
      ? opts.manifest.map((m) => `${m.name}${m.roleInCycle ? `（${m.roleInCycle}）` : ""}`).join("、")
      : "";
    const zh = this.lang() === "zh";
    const system = zh
      ? "你是小说智能体提取器。只输出要求的 JSON，不要多余文本。"
      : "You are a novel agent extractor. Output only the requested JSON, no extra text.";
    const user = zh
      ? `以下是产出文本（用于提取其中出现的智能体/实体）：\n\n${text}\n\n`
      + `已有智能体名单（在书里的）：${existingList}\n`
      + (manifestList ? `本循环参与名单（出场角色参考）：${manifestList}\n` : "")
      + `提取规则（严格遵守）：\n`
      + `1. **先对照已有名单**：文本中出现的每个实体，若名字在已有名单里 → **必须提取**并标 status=existing（不得因为它已在名单里就不提取——提取它是为了记录它参与本次剧情及新信息），matchedName 填名单中的准确名字；不在名单里 → status=new。\n`
      + `2. 记录原文明确出现的实体，包括配角、背景和新设定；简短出场也保留，不编造未交代的属性。\n`
      + `3. existing 的实体必须摘录 newInfo（本次文本中关于它的新能力/新关系/新状态；确实没有就空字符串）。\n`
      + `4. entityType 按实际类别填写，允许新增类型。\n`
      + `5. plot_weight：剧情权重（10-100，主角99/反派90/势力80/盟友70/配角55/背景20）。\n`
      + `6. active：是否参与本次剧情（true/false）。\n`
      + `输出 JSON：{"entities":[{"name":"...","entityType":"...","status":"new|existing","matchedName":"","newInfo":"","plot_weight":55,"active":true}]}`
      : `Extract plot-bearing entities from this text:\n\n${text}\n\nExisting agents: ${existingList}\n${manifestList ? `Cycle manifest: ${manifestList}\n` : ""}\nRules:\n1. For every entity in the text, if its name exists in the existing list → status="existing" with matchedName set to the exact listed name; otherwise status="new".\n2. Preserve all explicitly described entities, including brief supporting/background entities; do not invent missing attributes.\n3. For existing entities, extract newInfo (new abilities/relations/state in this text; empty string if none).\n4. entityType is open text; preserve new categories.\n5. plot_weight: 10-100 (protagonist=99, antagonist=90, faction=80, ally=70, supporting=55, background=20).\n6. active: whether participating in this plot.\nOutput JSON: {"entities":[{"name":"...","entityType":"...","status":"new|existing","matchedName":"","newInfo":"","plot_weight":55,"active":true}]}`;
    const { content } = await this.chat(bookId, system, user);
    const parsed = this.parseJson(content) as { entities?: unknown };
    const list = Array.isArray(parsed?.entities) ? parsed.entities : [];
    return list.map((e) => e as ExtractedEntity).filter((e) => e && typeof e.name === "string" && e.name.trim());
  }

  // -- 生成 ---------------------------------------------------------------

  /**
   * 新实体 → 完整智能体卡（模板严格校验，残缺返回 null）。
   *
   * 只关心「拿到卡没有」的调用方用这个；需要区分**为什么没拿到**的
   * （拆书发布步要据此决定重试还是判失败）用 {@link generateCardResult}。
   */
  async generateCard(bookId: string, entity: {
    name: string; entityType: string; plot_weight?: number; context?: string;
  }): Promise<AgentCard | null> {
    const result = await this.generateCardResult(bookId, entity);
    return result.ok ? result.card : null;
  }

  /**
   * 同 {@link generateCard}，但**说明为什么失败**。
   *
   * 为什么必须分清：拆书发布步以前是
   * ```ts
   * const card = await agentCardFactory(...).catch(() => null);
   * if (card) agents.push(card);
   * ```
   * 于是「模型全挂」（网络/额度/超时——重试就能好）和「这本书压根没抽出角色」
   * （重试一百次还是空）变成同一种结果：静悄悄的 0。实测 21 个角色 0 张卡，
   * skill 照样发布、工作流照样 succeeded。
   *
   *   - `call-failed`  模型调用/解析层面失败 → 可重试，计入重试预算；
   *   - `quality`      连续两次输出都缺字段 → 记 defect，重试无益。
   */
  async generateCardResult(bookId: string, entity: {
    name: string; entityType: string; plot_weight?: number; context?: string; includeDisplayLabels?: boolean;
  }, segmentSize = 6000): Promise<AgentCardOutcome> {
    const context = entity.context ?? "";
    if (context.length > segmentSize) {
      const modelRef = this.deps.resolveLLM ? (await this.deps.resolveLLM(bookId)).model : this.deps.model;
      const sourceHash = createHash("sha256").update(context).digest("hex");
      let combined: AgentCard | undefined;
      let usage: WorkflowUsage = { tokens: 0, costUsd: 0 };
      for (let offset = 0; offset < context.length; offset += segmentSize) {
        const segment = context.slice(offset, offset + segmentSize);
        const revision = createHash("sha256").update(JSON.stringify(["open-profile-v1", modelRef, sourceHash, offset, entity.name, entity.entityType, segment])).digest("hex");
        const path = join(this.deps.projectRoot, "books", bookId, "story", "tianyan", "profile-segments", `${revision}.json`);
        let card: AgentCard | undefined;
        try { card = AgentCardSchema.parse({ ...JSON.parse(await this.fs.readFile(path, "utf-8")), uid: undefined, agent_uid: undefined }); }
        catch (error) {
          if ((error as { code?: string }).code !== "ENOENT") throw error;
        }
        if (!card) {
          const result = await this.generateCardResult(bookId, { ...entity, context: segment });
          usage = mergeWorkflowUsage(usage, result.usage);
          if (!result.ok) return { ...result, usage };
          card = result.card;
          await this.fs.writeFile(path, JSON.stringify(card), "utf-8");
        }
        combined = combined ? mergeAgentCards(combined, card) : card;
      }
      return { ok: true, card: combined!, usage };
    }
    const zh = this.lang() === "zh";
    const system = zh
      ? "你是 Skoob 小说智能体架构师。为实体生成完整智能体档案，只输出 JSON。"
      : "You are a Skoob novel agent architect. Generate a complete agent profile, output JSON only.";
    // 拼接顺序决定前缀缓存：全书不变的卡片契约与展示标签要求在前，逐实体的上下文与
    // 生成指令在后（拆书一本书数百次调用共享同一前缀）。内容与改动前一致，只调整顺序。
    const contract = renderAgentCardContract(zh ? "zh" : "en") + (entity.includeDisplayLabels ? DECONSTRUCTION_DISPLAY_LABELS_PROMPT : "");
    const user = zh
      ? `${contract}\n\n`
      + (entity.context ? `剧情上下文：${entity.context}\n` : "")
      + `本次剧情权重参考：${entity.plot_weight ?? 55}。`
      + `\n为「${entity.name}」(${entity.entityType})生成 1 张智能体卡，name 原样回填「${entity.name}」。`
      : `${contract}\n\n`
      + (entity.context ? `Context: ${entity.context}\n` : "")
      + `plot_weight hint for this call: ${entity.plot_weight ?? 55}.`
      + `\nGenerate one agent card for "${entity.name}" (${entity.entityType}); echo "${entity.name}" as the name.`;
    let repairUser = user;
    let lastMissing: string[] = [];
    let lastReason = "";
    let usage: WorkflowUsage = { tokens: 0, costUsd: 0 };
    // 第一次生成 → 校验 → 不达标则**带着缺失字段打回重做一次**。
    // 智能体是永久图谱资产，缺失文学内容不应触发修复；仅 JSON 或身份结构错误重试。
    for (let attempt = 1; attempt <= AGENT_GEN_MAX_ATTEMPTS; attempt += 1) {
      let content: string;
      try {
        const call = await this.chat(bookId, system, attempt === 1 ? user : repairUser);
        content = call.content;
        usage = mergeWorkflowUsage(usage, call.usage);
      } catch (error) {
        await this.assertActive();
        // Token limits split only this unfinished segment; successful checkpoints remain intact.
        const message = error instanceof Error ? error.message : String(error);
        if (/token.*limit|context.*(length|limit)|maximum context|上下文.{0,12}(超|限)/i.test(message) && context.length > 512) {
          const split = await this.generateCardResult(bookId, entity, Math.ceil(context.length / 2));
          return { ...split, usage: mergeWorkflowUsage(usage, split.usage) };
        }
        return {
          ok: false, kind: "call-failed", name: entity.name,
          reason: error instanceof Error ? error.message : String(error),
          missing: [],
          usage,
        };
      }
      let raw: unknown;
      try {
        raw = this.parseJson(content);
      } catch {
        lastReason = "模型输出不是合法 JSON";
        this.reportQuality({
          kind: attempt < AGENT_GEN_MAX_ATTEMPTS ? "reject" : "give-up",
          bookId, name: entity.name, missing: ["(JSON 解析失败)"],
          reason: "模型输出不是合法 JSON", attempt,
        });
        continue;
      }
      const first = unwrapAgentProfile(raw, entity.name);
      /*
       * `name` 缺了就用**我们已经知道的那个**补上，不要整张丢掉。
       *
       * 这张卡 14 个字段里只有 `name` 是必填，其余都有默认值——也就是说
       * 一份内容完整的档案，唯一可能被拒的原因就是它没复述一遍实体名。
       * 而这一轮生成本来就是**针对某个确定实体**的：提示词写的是
       * 「为『涅槃团队』生成 1 张完整智能体卡」，名字就在问题里；
       * 同一句提示词还说「未提及或不适用的字段留空或省略」——
       * 模型省掉这个它认为冗余的字段，完全合理。
       *
       * 实测代价（2026-09-21，《诡律禁区》364 章）：目标 60 份档案只落库 8 份，
       * 日志里全是「缺失=[name] name: Required」，打回重做一次仍不带就放弃。
       * 用户看到的是满屏「档案未生成」。
       *
       * 这和 `plot_weight` 那次是同一个错，只挪了一个字段：
       * **拿一个我们自己就能填的字段，去废掉一整份已经生成好的内容。**
       */
      if (first && typeof first === "object") {
        const card = first as Record<string, unknown>;
        const given = typeof card.name === "string" ? card.name.trim() : "";
        if (!given) card.name = entity.name;
        card.kind = card.kind || entity.entityType;
        card.uid = undefined;
        card.agent_uid = undefined;
      }
      const v = validateAgentCard(first);
      if (v.ok && v.card) {
        if (attempt > 1) {
          this.reportQuality({
            kind: "repaired", bookId, name: entity.name,
            missing: [], reason: "打回重做后达标", attempt,
          });
        }
        return { ok: true, card: v.card, usage };
      }
      lastMissing = [...v.missing];
      lastReason = v.reason;
      this.reportQuality({
        kind: attempt < AGENT_GEN_MAX_ATTEMPTS ? "reject" : "give-up",
        bookId, name: entity.name, missing: v.missing, reason: v.reason, attempt,
      });
      // 下一轮带上具体缺哪些字段，而不是原样重问
      repairUser = zh
        ? `${user}\n\n【上一次不达标，必须修正】缺失或不合格的字段：${v.missing.join("、")}。`
        + `只修正 JSON 结构或身份错误；未知内容允许省略，不得编造。`
        + `请重新输出完整的 14 字段 JSON。`
        : `${user}\n\n[Previous attempt rejected] Invalid fields: ${v.missing.join(", ")}. `
        + `Repair structure or identity only; omit unknown facts instead of inventing them. `
        + `Return the full 14-field JSON again.`;
    }
    if (context.length > 512 && lastMissing.length === 0) {
      const split = await this.generateCardResult(bookId, entity, Math.ceil(context.length / 2));
      return { ...split, usage: mergeWorkflowUsage(usage, split.usage) };
    }
    return {
      ok: false, kind: "quality", name: entity.name,
      reason: lastReason || "连续两次输出都不满足 14 字段模板",
      missing: lastMissing,
      usage,
    };
  }

  // -- 进化 ---------------------------------------------------------------

  /**
   * 智能体进化：旧完整档案 + 新信息片段 → 改写同一张卡（不新增节点）。
   * 门槛：确有新信息；完整卡已逐字包含这段新信息时不调用。
   */
  async evolveCard(
    bookId: string,
    existing: AgentCard | (Partial<AgentCard> & { name: string }),
    newInfo: string,
  ): Promise<AgentCard | null> {
    if (!newInfo.trim()) return null;
    // 完整卡已逐字包含这段新信息时，重写结果不变，跳过。
    // 残缺卡不跳过：演化同时承担补全缺失字段。
    if (completeCardAlreadyCovers(existing, newInfo)) return null;
    const result = await this.rewriteCard(bookId, existing, { newInfo });
    return result?.card ?? null;
  }

  /**
   * 统一进化入口（2026-10-01，docs/product-positioning.md 第三节）：
   * 旧卡**整张**交给模型 + 新信息（剧情片段）/ 记忆（历次推演沉淀）→ 输出改写后的整卡 + 技能。
   *
   * 以前的进化不给模型看旧卡，生成一张新卡后把字符串拼到旧值后面（`旧\n新`），
   * 人设越长越乱、每次进场都多付钱。现在是**改写**：同一字段输出完整新版本，
   * 合并新旧事实、去掉重复与被推翻的说法；模型给空的字段保留旧值（不许洗掉已有设定）。
   */
  async rewriteCard(
    bookId: string,
    existing: AgentCard | (Partial<AgentCard> & { name: string }),
    input: { readonly newInfo?: string; readonly memory?: string },
  ): Promise<AgentRewriteResult | null> {
    const zh = this.lang() === "zh";
    const prior = sanitizePriorCard(existing);
    const system = zh
      ? "你是 Skoob 小说智能体架构师。根据旧档案与新经历改写这张智能体卡，只输出 JSON。"
      : "You are a Skoob novel agent architect. Rewrite this agent card from its old profile and new experience. Output JSON only.";
    const user = `${renderAgentCardContract(zh ? "zh" : "en")}\n\n${renderAgentRewriteInstruction(prior, input, zh)}`;
    let attemptUser = user;
    for (let attempt = 1; attempt <= AGENT_GEN_MAX_ATTEMPTS; attempt += 1) {
      let content: string;
      try {
        content = (await this.chat(bookId, system, attemptUser)).content;
      } catch (error) {
        await this.assertActive();
        this.reportQuality({ kind: "give-up", bookId, name: prior.name, missing: [], reason: error instanceof Error ? error.message : String(error), attempt });
        if (this.execution.getStore()) throw error;
        return null;
      }
      let parsed: AgentRewriteParsed | null = null;
      try { parsed = parseAgentRewrite(this.parseJson(content), prior.name); } catch { parsed = null; }
      if (parsed) {
        const card = mergeRewrittenCard(prior, parsed.card);
        const verdict = validateAgentCard(card);
        if (verdict.ok && verdict.card) return { card: verdict.card, before: prior, skills: parsed.skills, changes: parsed.changes };
      }
      this.reportQuality({ kind: attempt < AGENT_GEN_MAX_ATTEMPTS ? "reject" : "give-up", bookId, name: prior.name, missing: ["(改写结果不合格)"], reason: "模型输出不是合法的改写 JSON", attempt });
      attemptUser = zh
        ? `${user}\n\n【上一次输出不合格】请按要求返回 {"card":{…完整字段…},"skills":[…],"changes":"…"}。`
        : `${user}\n\n[Previous output invalid] Return {"card":{…all fields…},"skills":[…],"changes":"…"}.`;
    }
    if (this.execution.getStore()) throw new Error(`档案改写未完成：${prior.name}`);
    return null;
  }

  /**
   * 用记忆改写一张卡并落盘（快照 + 图谱 + 名册三处一致：写正文读快照/图谱，仿真与召唤读名册）。
   * 卡不在本书名册里时返回 null。
   */
  async evolveFromMemory(bookId: string, name: string, memory: string): Promise<AgentRewriteResult | null> {
    if (!memory.trim()) return null;
    const cards = await this.load(bookId);
    const index = cards.findIndex((card) => card.name === name);
    const existing = index >= 0 ? cards[index]! : (await this.readAllRecords(bookId)).get(name);
    if (!existing) return null;
    const result = await this.rewriteCard(bookId, existing as AgentCard, { memory });
    if (!result) return null;
    const next = index >= 0 ? cards.map((card, i) => (i === index ? result.card : card)) : [...cards, result.card];
    await this.syncProfile(bookId, result.card);
    await this.save(bookId, next);
    return result;
  }

  // -- 派生 ---------------------------------------------------------------

  /**
   * 派生子智能体：可派生大类（组织/势力/概念/职业/物品/功法）且权重 ≥60、
   * 只派生 1 层；子卡记录 belongsTo 父名；图谱写 BELONGS_TO 边。
   */
  async deriveSubAgents(bookId: string, entity: {
    name: string; entityType: string; plot_weight: number; summary?: string;
  }, count = DERIVE_MAX_PER_ENTITY): Promise<AgentCard[]> {
    if (!isDerivableType(entity.entityType)) return [];
    if (entity.plot_weight < DERIVE_WEIGHT_THRESHOLD) return [];
    const n = Math.max(1, Math.min(count, DERIVE_MAX_PER_ENTITY));
    const zh = this.lang() === "zh";
    const system = zh
      ? "你是 Skoob 小说智能体派生器。为体系实体派生子智能体，保留已知属性，只输出 JSON。"
      : "You are a Skoob agent derivation engine. Derive sub-agents for a system entity, retaining known attributes; output JSON only.";
    const user = zh
      ? `为「${entity.name}」(${entity.entityType})派生最多 ${n} 个子智能体`
      + `（组织→成员/下属单位、概念→体系内具象存在、职业→从业者、物品→型号、功法→阶段）。`
      + (entity.summary ? `该实体概要：${entity.summary}\n` : "")
      + `没有子智能体时返回空数组。本次 tier：除核心外一律 minor；plot_weight 40-55（次要角色）。`
      + `\n\n${renderAgentCardContract("zh")}`
      : `Derive up to ${n} sub-agents of "${entity.name}" (${entity.entityType}) — organization→members/units, concept→concrete manifestations, profession→practitioners, artifact→models, ability→stages.`
      + (entity.summary ? `Entity summary: ${entity.summary}\n` : "")
      + `Return an empty array only when there are no sub-agents. For this call: tier "minor" unless core; plot_weight 40-55.`
      + `\n\n${renderAgentCardContract("en")}`;
    const { content } = await this.chat(bookId, system, user);
    let cards: AgentCard[] = [];
    try {
      cards = this.acceptCards(bookId, this.parseJson(content), "派生");
    } catch {
      cards = [];
    }
    // 记录父子关系 + 图谱 BELONGS_TO 边。
    const withParent = cards.map((c) => ({ ...c, uid: undefined, agent_uid: undefined, belongsTo: entity.name }));
    for (const c of withParent) {
      await this.syncProfile(bookId, c);
      await this.assertActive();
      const context = this.execution.getStore();
      await (context?.graph ?? this.deps.graph)?.writeBelongsTo?.({ bookId, parentName: entity.name, childName: c.name, ...context?.options });
      await this.appendFact(`profile-parent:${c.uid ?? c.name}`, { parentName: entity.name, child: c.uid ?? c.name });
      await this.assertActive();
    }
    return withParent;
  }

  // -- 统一入口 ------------------------------------------------------------

  /**
   * 编排步骤产出后统一入口：提取 → 分类（new 生成 / existing 进化 / 跳过）→
   * 派生（可派生大类）→ 完整性校验 → 落卡（含图谱同步）。
   * 所有步骤（世界观/大纲/卷纲循环/正文）产出后都调这里。
   */
  async syncAfterStep(bookId: string, opts: SyncAfterStepOptions): Promise<SyncResult> {
    return this.execution.run({ options: opts, usage: { tokens: 0, costUsd: 0 }, callIds: new Set() }, () => this.syncStep(bookId, opts));
  }

  private async syncStep(bookId: string, opts: SyncAfterStepOptions): Promise<SyncResult> {
    await this.assertActive();
    const context = this.execution.getStore()!;
    if (opts.profileChanges?.length === 0 && !opts.roles?.length) {
      return { added: 0, evolved: 0, derived: 0, skipped: 0, total: this.cachedCounts.get(bookId) ?? 0, status: "complete", items: [], usage: context.usage, callIds: [] };
    }
    const graph = await this.deps.graph?.forBatch?.({ bookId, ...opts }) ?? this.deps.graph;
    context.graph = graph;
    await this.assertActive();
    const direct = opts.profileChanges?.length ? opts.profileChanges : opts.roles;
    const references = direct?.map(card => ({ uid: typeof card.uid === "string" ? card.uid : undefined, name: String(card.name ?? "") }));
    const agentUids = references?.flatMap(card => card.uid ? [card.uid] : []);
    const names = references?.filter(card => !card.uid).map(card => card.name);
    const [graphProfilesRaw, boundProfilesRaw, registeredOnlyRaw] = await Promise.all([
      graph?.readProfilesByIdentity && references
        ? graph.readProfilesByIdentity({ bookId, agentUids, names, ...opts, fresh: true })
        : graph?.listProfiles?.({ bookId, ...opts, fresh: true }) ?? Promise.resolve([]),
      graph?.listBoundProfiles ? graph.listBoundProfiles({ bookId, agentUids, names, ...opts, fresh: true }) : Promise.resolve(undefined),
      graph?.readRegisteredProfiles ? graph.readRegisteredProfiles({ bookId, agentUids, names, ...opts, fresh: true }) : Promise.resolve([]),
    ]);
    await this.assertActive();
    const graphProfiles = [...graphProfilesRaw];
    const boundProfiles = boundProfilesRaw ? [...boundProfilesRaw] : undefined;
    const registeredProfiles = [...(boundProfiles ?? []), ...registeredOnlyRaw];
    const records = await this.readAllRecords(bookId, graphProfiles, registeredProfiles);
    // Registered book profiles are current business facts; snapshots only supplement legacy rows.
    for (const profile of registeredProfiles ?? []) {
      const uid = typeof profile.uid === "string" ? profile.uid : undefined;
      const found = [...records.entries()].find(([, row]) => uid && row.uid === uid);
      if (found) records.set(found[0], mergeCurrentAgentProfile({ ...profile, ...normalizeAgentRecord(profile) }, found[1]));
      else if (profile.name) records.set(uid ? `uid:${uid}` : String(profile.name), { ...profile, ...normalizeAgentRecord(profile) });
    }
    context.records = records;
    const result: SyncResult = { added: 0, evolved: 0, derived: 0, skipped: 0, total: records.size, status: "complete", items: [], usage: context.usage, callIds: [] };
    const findPrior = (name: string, uid?: string) => {
      if (uid) {
        const known = [...records.values()].find(row => row.uid === uid);
        if (known) return known;
      }
      const candidates = [...records.values()].filter(row => row.name === name);
      if (candidates.length > 1) throw new Error(`同名实体需要明确身份：${name}`);
      return candidates[0];
    };
    const saveRecords = async () => {
      const cards: AgentCard[] = [], leftovers: Record<string, unknown>[] = [];
      for (const row of records.values()) {
        const verdict = validateAgentCard({ ...row, ...normalizeAgentRecord(row) });
        if (verdict.ok && verdict.card) cards.push(verdict.card); else leftovers.push(row);
      }
      await this.saveMixed(bookId, cards, leftovers);
    };
    const matches = (expected: AgentCard, actual?: Record<string, unknown>) => {
      if (!actual) return false;
      const normalized = { ...actual, ...normalizeAgentRecord(actual) };
      const refs = (value: unknown) => Array.isArray(value) ? [...new Set(value.map(item => chapterJson(item)))].sort() : [];
      const json = (value: unknown) => value === undefined ? undefined : chapterJson(value);
      return [...NARRATIVE_CARD_FIELDS, "name", "tier", "type", "plot_weight", "flow_tags"].every(field => expected[field] === undefined || JSON.stringify(expected[field]) === JSON.stringify(normalized[field] ?? (typeof expected[field] === "string" ? "" : undefined)))
        && (normalizeAgentRecord(expected).kind ?? "character") === (normalized.kind ?? "character")
        && Object.entries(agentProfileExtra(expected)).every(([field, value]) => json(value) === json(agentProfileExtra(normalized)[field]))
        && chapterJson(expected.fieldStates ?? {}) === chapterJson(normalized.fieldStates ?? {})
        && chapterJson(refs(expected.sourceAssetRefs)) === chapterJson(refs(normalized.sourceAssetRefs))
        && (expected.sourceRevision ?? "") === (normalized.sourceRevision ?? "");
    };
    let snapshotDirty = false;
    const omittedValue = (value: unknown) => value === "" || value === null || value === undefined || Array.isArray(value) && value.length === 0;
    const persist = async (name: string, raw: Readonly<Record<string, unknown>>, uid?: string, patch = false, evidence?: unknown, before?: Readonly<Record<string, unknown>>, saveImmediately = true) => {
      await this.assertActive();
      let prior: Record<string, unknown> | undefined;
      try { prior = findPrior(name, uid); }
      catch (error) {
        result.status = "partial";
        result.items.push({ uid, name, status: "pending", error: error instanceof Error ? error.message : String(error) });
        return;
      }
      const knownUid = typeof prior?.uid === "string" ? prior.uid : undefined;
      if (patch && before) {
        const current: Record<string, unknown> = prior ? normalizeAgentRecord(prior) : {};
        const equal = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
        const conflicts = Object.keys(raw).filter(field => Object.hasOwn(before, field) && !equal(current[field], before[field]) && !equal(current[field], raw[field]));
        if (conflicts.length) {
          result.status = "partial";
          const error = `档案字段已被后来修改，保留当前内容：${conflicts.join("、")}`;
          const receipt = await this.appendFact("agent-profile-conflicts", { bookId, uid: knownUid, name, fields: conflicts, before, current, target: raw });
          result.items.push({ uid: knownUid, name, status: "pending", error, ...(receipt ? { receipt } : {}) });
          return;
        }
      }
      const editable = { ...raw };
      for (const key of PROTECTED_PROFILE_EXTRA_KEYS) delete editable[key];
      // Existing PG upsert treats empty values as omitted; snapshots must use the same merge.
      if (patch && prior) for (const [field, value] of Object.entries(editable)) {
        if (omittedValue(value)) {
          if (prior[field] !== undefined) editable[field] = prior[field]; else delete editable[field];
        }
      }
      if (editable.profileExtra && typeof editable.profileExtra === "object") editable.profileExtra = {
        ...(prior?.profileExtra && typeof prior.profileExtra === "object" ? prior.profileExtra : {}),
        ...agentProfileExtra({ profileExtra: editable.profileExtra }),
      };
      const input = { ...editable, name, uid: knownUid, agent_uid: undefined };
      let card: AgentCard;
      try {
        card = patch
          ? AgentCardSchema.parse({ ...prior, ...input })
          : AgentCardSchema.parse(prior ? mergeRewrittenCard(sanitizePriorCard(prior as AgentCard), AgentCardSchema.parse(input)) : input);
      } catch (error) {
        result.status = "partial";
        result.items.push({ uid: knownUid, name, status: "failed", error: error instanceof Error ? error.message : String(error) });
        return;
      }
      card.name = name;
      const metadata = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
      if (prior?.fieldStates !== undefined || card.fieldStates !== undefined) card.fieldStates = { ...metadata(prior?.fieldStates), ...metadata(card.fieldStates) };
      if (Array.isArray(prior?.sourceAssetRefs) || Array.isArray(card.sourceAssetRefs)) card.sourceAssetRefs = [...new Map([
        ...(Array.isArray(prior?.sourceAssetRefs) ? prior.sourceAssetRefs : []), ...(Array.isArray(card.sourceAssetRefs) ? card.sourceAssetRefs : []),
      ].filter(value => value !== undefined).map(value => [chapterJson(value), value])).values()];
      if (typeof card.sourceRevision !== "string" || !card.sourceRevision) card.sourceRevision = typeof prior?.sourceRevision === "string" ? prior.sourceRevision : "";
      // Complete step output keeps its original explicitly supplied weight; a field patch leaves it alone.
      if (!patch && raw.plot_weight !== undefined) card.plot_weight = AgentCardSchema.parse(input).plot_weight;
      card.uid = knownUid;
      const authoritative = knownUid && matches(card, graphProfiles.find(row => row.uid === knownUid))
        && (!boundProfiles || matches(card, boundProfiles.find(row => row.uid === knownUid)));
      if (authoritative) {
        result.skipped++;
        result.items.push({ uid: knownUid, name, status: "unchanged" });
        const entry = [...records.entries()].find(([, row]) => row === prior);
        if (entry) records.set(entry[0], card);
        snapshotDirty = true;
        return;
      }
      const key = `profile:${knownUid ?? name}:${createHash("sha256").update(JSON.stringify(input)).digest("hex")}`;
      await this.appendFact("agent-profile-intents", { operationId: key, bookId, name, uid: knownUid, before: prior ?? null, card, evidence: evidence ?? null });
      try {
        await this.assertActive();
        await this.syncProfile(bookId, card, graph);
      } catch (error) {
        await this.appendFact(`${key}:result`, { status: "unknown", uid: card.uid, name, card, error: error instanceof Error ? error.message : String(error) });
        await this.assertActive();
        if (/UID 不一致|身份与当前作品不一致/.test(String(error))) throw error;
        result.status = "partial";
        result.items.push({ uid: card.uid, name, status: "pending", error: error instanceof Error ? error.message : String(error) });
        return;
      }
      const receipt = await this.appendFact(`${key}:result`, { status: "applied", uid: card.uid, name, card, evidence: evidence ?? null });
      await this.assertActive();
      const entry = [...records.entries()].find(([, row]) => row === prior);
      if (entry) records.delete(entry[0]);
      records.set(card.uid ? `uid:${card.uid}` : card.name, card);
      const graphIndex = graphProfiles.findIndex(row => card.uid ? row.uid === card.uid : row.name === name);
      if (graphIndex < 0) graphProfiles.push({ ...card }); else graphProfiles[graphIndex] = { ...card };
      if (boundProfiles) {
        const index = boundProfiles.findIndex(row => row.uid === card.uid);
        if (index < 0) boundProfiles.push({ ...card }); else boundProfiles[index] = { ...card };
      }
      snapshotDirty = true;
      if (saveImmediately) await saveRecords();
      if (prior) result.evolved++; else result.added++;
      result.items.push({ uid: card.uid, name, status: "applied", ...(receipt ? { receipt } : {}) });
    };

    if (opts.profileChanges !== undefined || opts.roles?.length) {
      let changes: AgentProfileChange[] = opts.profileChanges ? [...opts.profileChanges] : opts.roles!.map(card => ({ name: String(card.name ?? ""), uid: typeof card.uid === "string" ? card.uid : undefined, fields: card }));
      {
        const byIdentity = new Map<string, AgentProfileChange>();
        const evidenceItems = (value: unknown) => value === undefined ? [] : Array.isArray(value) ? value : [value];
        const mergeFields = (previous: AgentProfileChange["fields"], current: AgentProfileChange["fields"]): Record<string, unknown> => {
          const fields = { ...previous };
          for (const [field, value] of Object.entries(current)) if (!omittedValue(value) || !Object.hasOwn(fields, field)) fields[field] = value;
          for (const field of ["fieldStates", "profileExtra"]) {
            const before = previous[field], after = current[field];
            if (before && typeof before === "object" && !Array.isArray(before) && after && typeof after === "object" && !Array.isArray(after)) fields[field] = { ...before, ...after };
          }
          if (Array.isArray(previous.sourceAssetRefs) && Array.isArray(current.sourceAssetRefs)) fields.sourceAssetRefs = [...new Map([
            ...previous.sourceAssetRefs, ...current.sourceAssetRefs,
          ].filter(value => value !== undefined).map(value => [chapterJson(value), value])).values()];
          // Full roles retain the same union/major precedence as sequential mergeRewrittenCard.
          if (opts.profileChanges === undefined) {
            if (Array.isArray(previous.flow_tags) && Array.isArray(current.flow_tags)) fields.flow_tags = [...new Set([...previous.flow_tags, ...current.flow_tags])];
            if (previous.tier === "major" || current.tier === "major") fields.tier = "major";
          }
          return fields;
        };
        for (const change of changes) {
          let knownUid: string | undefined;
          try { const prior = findPrior(change.name, change.uid); knownUid = typeof prior?.uid === "string" ? prior.uid : undefined; } catch { /* persist reports ambiguous identity for this entity. */ }
          const key = knownUid ? `uid:${knownUid}` : `name:${change.name}`;
          const previous = byIdentity.get(key);
          byIdentity.set(key, previous ? {
            ...previous, ...change, uid: knownUid ?? change.uid,
            fields: mergeFields(previous.fields, change.fields),
            ...(previous.before || change.before ? { before: { ...change.before, ...previous.before } } : {}),
            ...(previous.evidence !== undefined || change.evidence !== undefined ? { evidence: [...evidenceItems(previous.evidence), ...evidenceItems(change.evidence)] } : {}),
          } : change);
        }
        changes = [...byIdentity.values()];
      }
      let done = 0;
      await opts.onProgress?.(done, changes.length);
      this.deps.onProgress?.({ bookId, stepType: opts.stepType, done, total: changes.length });
      const apply = async (change: AgentProfileChange) => {
        await persist(change.name, change.fields, change.uid, opts.profileChanges !== undefined, change.evidence, change.before, false);
        await this.assertActive();
        const completed = ++done;
        await opts.onProgress?.(completed, changes.length);
        this.deps.onProgress?.({ bookId, stepType: opts.stepType, done:completed, total: changes.length });
      };
      const settled = await Promise.allSettled(changes.map(apply));
      // Both full roles and field changes finish every in-flight receipt before pause or identity failure propagates.
      await this.assertActive();
      settled.forEach((item, index) => {
        if (item.status === "fulfilled") return;
        result.status = "partial";
        const change = changes[index]!;
        result.items.push({ uid: change.uid, name: change.name, status: "pending", error: item.reason instanceof Error ? item.reason.message : String(item.reason) });
      });
      const identityFailure = settled.find(item => item.status === "rejected" && /UID 不一致|身份与当前作品不一致/.test(String(item.reason)));
      if (identityFailure?.status === "rejected") throw identityFailure.reason;
      if (snapshotDirty) await saveRecords();
    } else if (opts.stepType === "chapter_write" && !opts.structuredEntities?.length) {
      if (opts.outputText.trim()) {
        result.status = "partial";
        result.items.push({ name: "本章观察", status: "pending", error: "缺少可恢复的结构化观察；正文已保留，需要补齐本章字段变化。" });
      }
    } else {
      let entities: ExtractedEntity[];
      try { entities = await this.extractEntities(bookId, opts.outputText, { manifest: opts.manifest }); }
      catch (error) {
        await this.assertActive();
        result.status = "partial";
        result.items.push({ name: "实体观察", status: "failed", error: error instanceof Error ? error.message : String(error) });
        entities = [];
      }
      for (const entity of opts.structuredEntities ?? []) {
        if (!entity.name || entities.some(known => known.name === entity.name)) continue;
        entities.push({ name: entity.name, entityType: entity.type ?? "Character", status: "existing", newInfo: entity.description ?? "", plot_weight: 55, active: true });
      }
      for (const entity of entities) {
        await this.assertActive();
        try {
          const prior = findPrior(entity.matchedName ?? entity.name);
          let card: AgentCard | null;
          if (prior) card = await this.evolveCard(bookId, prior as AgentCard, entity.newInfo ?? "");
          else {
            const generated = await this.generateCardResult(bookId, { name: entity.name, entityType: entity.entityType, context: entity.newInfo, plot_weight: entity.plot_weight });
            if (!generated.ok) throw new Error(generated.reason);
            card = generated.card;
          }
          if (!card) { result.skipped++; result.items.push({ uid: typeof prior?.uid === "string" ? prior.uid : undefined, name: entity.name, status: "unchanged" }); continue; }
          await persist(card.name, card, typeof prior?.uid === "string" ? prior.uid : undefined);
          if (opts.derive !== false && !prior && isDerivableType(entity.entityType) && card.plot_weight >= DERIVE_WEIGHT_THRESHOLD) {
            const derived = await this.deriveSubAgents(bookId, { name: card.name, entityType: entity.entityType, plot_weight: card.plot_weight, summary: entity.newInfo });
            for (const child of derived) records.set(child.uid ? `uid:${child.uid}` : child.name, child);
            if (derived.length) await saveRecords();
            result.derived += derived.length;
          }
        } catch (error) {
          await this.assertActive();
          result.status = "partial";
          result.items.push({ name: entity.name, status: "failed", error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    result.total = records.size;
    result.usage = context.usage;
    result.callIds = [...context.callIds];
    return result;
  }

}

/** 完整智能体卡是否已逐字包含 newInfo（忽略空白与标点差异）。 */
const NARRATIVE_CARD_FIELDS = ["persona", "appearance", "bio", "goal", "conflict", "abilities", "relationships", "growth"] as const;

export function completeCardAlreadyCovers(existing: unknown, newInfo: string): boolean {
  const parsed = AgentCardSchema.safeParse(existing);
  if (!parsed.success) return false;
  // schema 各字段有默认值，残缺记录也能解析通过；这里显式要求叙事字段全部非空。
  const record = parsed.data as Record<string, unknown>;
  if (!NARRATIVE_CARD_FIELDS.every((field) => typeof record[field] === "string" && (record[field] as string).trim())) return false;
  const normalize = (text: string) => text.replace(/[\s，。、；：！？,.;:!?「」“”"'（）()]/gu, "");
  const info = normalize(newInfo);
  if (!info) return true;
  const card = normalize(Object.values(parsed.data).filter((value): value is string => typeof value === "string").join(""));
  return card.includes(info);
}

// ---------------------------------------------------------------------------
// 统一进化（改写，不追加）
// ---------------------------------------------------------------------------

/** 技能：情境 → 惯用手段，带依据（来自哪段经历）。 */
export interface AgentSkill {
  readonly situation: string;
  readonly tactic: string;
  readonly evidence: string;
}

export interface AgentRewriteResult {
  readonly card: AgentCard;
  readonly before: AgentCard;
  readonly skills: ReadonlyArray<AgentSkill>;
  readonly changes: string;
}

interface AgentRewriteParsed {
  readonly card: Record<string, unknown>;
  readonly skills: ReadonlyArray<AgentSkill>;
  readonly changes: string;
}

/** 提示词中的篇幅建议；接收结果不按这些数值截断。 */
export const AGENT_REWRITE_LIMITS: Readonly<Record<string, number>> = {
  persona: 400, bio: 300, appearance: 200, goal: 150, conflict: 200, abilities: 250, relationships: 300, growth: 300,
};

const REWRITE_FIELDS = ["persona", "appearance", "bio", "goal", "conflict", "abilities", "relationships", "growth"] as const;

function sanitizePriorCard(existing: AgentCard | (Partial<AgentCard> & { name: string })): AgentCard {
  const priorFields: Record<string, unknown> = { ...existing };
  if (Array.isArray(priorFields.flow_tags)) {
    priorFields.flow_tags = priorFields.flow_tags.filter((tag): tag is string => typeof tag === "string" && tag.length > 0);
  } else if (priorFields.flow_tags !== undefined) {
    delete priorFields.flow_tags;
  }
  return AgentCardSchema.parse(priorFields);
}

/** 改写指令：旧卡全文 + 新信息 / 记忆；稳定的契约在前（prompt 前缀），逐卡内容在后。 */
export function renderAgentRewriteInstruction(prior: AgentCard, input: { readonly newInfo?: string; readonly memory?: string }, zh = true): string {
  const old = Object.fromEntries(Object.entries(prior).filter(([key]) => key !== "content"));
  const limits = REWRITE_FIELDS.map((field) => `${field}≤${AGENT_REWRITE_LIMITS[field]}字`).join("、");
  if (!zh) {
    return [
      `Current profile of "${prior.name}" (JSON): ${JSON.stringify(old)}`,
      input.newInfo?.trim() ? `New story information: ${input.newInfo.trim()}` : "",
      input.memory?.trim() ? `Accumulated experience from simulations:\n${input.memory.trim()}` : "",
      "Rewrite the card: output the complete new version of every field (not a diff, not appended text). Merge old and new facts, drop duplicates and statements contradicted by later experience, never drop established events, never invent facts absent from the inputs.",
      "Distill 0-6 skills: concrete situation → habitual tactic, each backed by evidence from the experience above; return [] when nothing repeats.",
      `Return {"card":{…all fields, name="${prior.name}"…},"skills":[{"situation":"…","tactic":"…","evidence":"…"}],"changes":"one sentence"}.`,
    ].filter(Boolean).join("\n\n");
  }
  return [
    `「${prior.name}」的当前档案（JSON）：${JSON.stringify(old)}`,
    input.newInfo?.trim() ? `新的剧情信息：${input.newInfo.trim()}` : "",
    input.memory?.trim() ? `历次推演沉淀的经历与表现：\n${input.memory.trim()}` : "",
    [
      "改写这张卡：",
      "- 每个字段输出**完整的新版本**，不是增量、不是在旧文字后面追加；新旧事实合并成一段通顺的设定。",
      "- 去掉重复和已被后来经历推翻的说法；已经发生的关键经历不能删；输入里没有的事不得编造。",
      "- 性格、手段被经历反复印证的写实；只出现过一次的表现不要上升为性格。",
      `- 长度上限：${limits}。超出就压缩，宁短勿长。`,
      "- 技能 skills：从经历中提炼 0–6 条「情境 → 惯用手段」，每条写明依据（哪段经历）；没有被反复印证的行为就返回空数组，不要空泛的形容词。",
      `- name 原样回填「${prior.name}」。`,
    ].join("\n"),
    `只返回 {"card":{…全部字段…},"skills":[{"situation":"情境","tactic":"惯用手段","evidence":"依据"}],"changes":"一句话说明这次改了什么"}。`,
  ].filter(Boolean).join("\n\n");
}

/** 解析改写结果；兼容模型直接返回整卡（无 card 包裹）的旧形状。 */
export function parseAgentRewrite(raw: unknown, name: string): AgentRewriteParsed | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const wrapped = record.card && typeof record.card === "object" ? record.card as Record<string, unknown> : null;
  const card = wrapped ?? unwrapAgentProfile(raw, name);
  if (!card) return null;
  const skills = (Array.isArray(record.skills) ? record.skills : []).flatMap((item): AgentSkill[] => {
    if (!item || typeof item !== "object") return [];
    const s = item as Record<string, unknown>;
    const situation = String(s.situation ?? "").trim();
    const tactic = String(s.tactic ?? "").trim();
    return situation && tactic ? [{ situation, tactic, evidence: String(s.evidence ?? "").trim() }] : [];
  });
  return { card: { ...card, name }, skills, changes: String(record.changes ?? "").trim() };
}

/** 改写结果并回旧卡：完整保留非空字段，空字段保留旧值。 */
export function mergeRewrittenCard(prior: AgentCard, next: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...prior };
  for (const field of REWRITE_FIELDS) {
    const value = typeof next[field] === "string" ? (next[field] as string).trim() : "";
    if (!value) continue;
    merged[field] = value;
  }
  if (typeof next.type === "string" && next.type.trim()) merged.type = next.type.trim();
  if (next.tier === "major" || prior.tier === "major") merged.tier = "major";
  const weight = Number(next.plot_weight);
  if (Number.isFinite(weight)) merged.plot_weight = Math.max(prior.plot_weight, weight);
  if (Array.isArray(next.flow_tags)) {
    merged.flow_tags = [...new Set([...(prior.flow_tags ?? []), ...next.flow_tags.filter((tag): tag is string => typeof tag === "string" && tag.length > 0)])];
  }
  // 开放 schema 的扩展字段（梦境规则、器物机制…）：模型给了非空值就收下。
  const core = new Set<string>([...REWRITE_FIELDS, "uid", "agent_uid", "name", "type", "tier", "plot_weight", "flow_tags", "content", "belongsTo", ...PROTECTED_PROFILE_EXTRA_KEYS]);
  for (const [key, value] of Object.entries(next)) {
    if (core.has(key) || value === null || value === undefined || value === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    merged[key] = value;
  }
  merged.name = prior.name;
  return merged;
}
