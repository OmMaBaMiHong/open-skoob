/**
 * 智能体（Character Card）的**类型**。
 *
 * 存储本身在 Postgres 的 `agent` 表（见 @skoob/core/db 的 agent-store）——
 * 这里原来还有一个 `AgentCardStore`（SQLite，`.skoob/character-cards.db`），
 * 名册收敛之后生产已零实例化，连同 `DatabaseSync` 一起删掉了。
 *
 * 留下的 `AgentCardLookup` 是天衍引擎取卡的接口：**允许返回 Promise**，
 * 所以同步实现和走数据库的实现都能满足它，引擎代码不用为换存储改一行。
 */

/** 智能体类别(对应智能体实体类型)。 */
export type CharacterKind =
  | "character"     // 人物
  | "organization"  // 势力
  | "faction"       // 派系
  | "artifact"      // 器物
  | "ability"       // 术法
  | "creature"      // 生物
  | "concept";      // 概念

export interface CharacterCard {
  readonly id: string;
  readonly name: string;
  readonly kind: CharacterKind;
  /** 人设(可注入画像生成改写)。 */
  readonly persona: string;
  /** 简介/经历。 */
  readonly bio: string;
  /** 身份倾向(主角型/反派型/势力代表…,可被改写)。 */
  readonly agentType?: string;
  /** 参与度权重 0-100。 */
  readonly plotParticipation?: number;
  /** 题材标签(都市/玄幻/高武/修仙…)。 */
  readonly tags: ReadonlyArray<string>;
  /** 来源:tianmo(公共) | book:<书id>(带书标签)。 */
  readonly origin: string;
  /** 新闻源/书/事件证据。 */
  readonly source?: string;
  readonly status: "draft" | "active";
  /** 魔改来源卡 id(父子关系,原卡保留,新卡新增)。 */
  readonly parentId?: string;
  /** 注入来源模板名(这本书从哪张卡改写来的)。 */
  readonly fromTemplate?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CharacterCardUpsertInput {
  readonly id?: string;
  readonly name: string;
  readonly kind: CharacterKind;
  readonly persona?: string;
  readonly bio?: string;
  readonly agentType?: string;
  readonly plotParticipation?: number;
  readonly tags?: ReadonlyArray<string>;
  readonly origin: string;
  readonly source?: string;
  readonly status?: "draft" | "active";
  readonly parentId?: string;
  readonly fromTemplate?: string;
}

/**
 * 查卡接口 —— 天衍引擎生成画像时按模板匹配用的最小面。
 *
 * 有意允许返回 Promise：同步实现与走数据库的异步实现
 * 都能满足它。引擎侧 `await` 一个非 Promise 值是安全的，所以两种实现可以并存，
 * 存储从 SQLite 迁到 PG 时不必改引擎。
 */
export interface AgentCardLookup {
  get(id: string): CharacterCard | null | Promise<CharacterCard | null>;
  findByName(
    name: string,
    kind?: CharacterKind,
  ): ReadonlyArray<CharacterCard> | Promise<ReadonlyArray<CharacterCard>>;
}

export interface CharacterCardListFilter {
  readonly kind?: CharacterKind;
  readonly origin?: string;
  readonly status?: "draft" | "active";
  readonly tag?: string;
  readonly name?: string;
  readonly limit?: number;
}

interface CardRow {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly persona: string;
  readonly bio: string;
  readonly agentType: string | null;
  readonly plotParticipation: number | null;
  readonly tagsJson: string;
  readonly origin: string;
  readonly source: string | null;
  readonly status: string;
  readonly parentId: string | null;
  readonly fromTemplate: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function toCard(row: CardRow): CharacterCard {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as CharacterKind,
    persona: row.persona,
    bio: row.bio,
    ...(row.agentType ? { agentType: row.agentType } : {}),
    ...(row.plotParticipation !== null ? { plotParticipation: row.plotParticipation } : {}),
    tags: JSON.parse(row.tagsJson) as unknown as string[],
    origin: row.origin,
    ...(row.source ? { source: row.source } : {}),
    status: row.status as "draft" | "active",
    ...(row.parentId ? { parentId: row.parentId } : {}),
    ...(row.fromTemplate ? { fromTemplate: row.fromTemplate } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/*
 * `AgentCardStore`（SQLite 实现）已退役：名册收敛到 Postgres 的 `agent` 表
 * （见 @skoob/core/db 的 agent-store）。这里只留**类型** —— 天衍引擎按
 * `AgentCardLookup` 取卡，谁来实现它不关引擎的事。
 */
