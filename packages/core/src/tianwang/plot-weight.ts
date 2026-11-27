/** 公共剧情权重：出场频次、关系广度、已证实时间跨度。
 * 戏份与影响力分别按全书对数归一后取高值，避免少露面的幕后角色被平均压低。
 */

/** 一个实体的原始统计量，全部来自图谱现成的数据。 */
export interface EntityStats {
  readonly name: string;
  readonly appearances: number;
  /** 规范关系连接的不同实体数（广度），同义边和重复证据不重复计数。 */
  readonly degree: number;
  readonly firstChapter: number;
  /** 最后一次出场的章号。首末之差 = 贯穿度。 */
  readonly lastChapter: number;
  /** 自身关系/事件证据支持的最早影响章号；不得使用邻居首次登场替代。 */
  readonly networkFirstChapter: number;
  /** 自身影响的最后一章；缺失时只采用实际出场时间。 */
  readonly influenceLastChapter?: number;
}

export interface WeightedEntity extends EntityStats {
  /** 戏份分（对数刻度，0~100）。 */
  readonly screenScore: number;
  /** 影响力分（对数刻度，0~100）。 */
  readonly influenceScore: number;
  /** 最终权重 = 两者取高。 */
  readonly plotWeight: number;
}

/** 把一个章号差值折成 0~1 的时间系数。 */
function chapterRatio(delta: number, totalChapters: number): number {
  if (totalChapters <= 0) return 0;
  return Math.min(1, Math.max(0, delta / totalChapters));
}

/** 对数刻度归一到 1~100。幂律分布用线性刻度等于没有刻度。 */
function logScale(value: number, max: number): number {
  if (max <= 0) return 1;
  const ratio = Math.log1p(Math.max(0, value)) / Math.log1p(max);
  return Math.min(100, Math.max(1, Math.round(ratio * 100)));
}

/** 广度 × 影响跨度。早期幕后影响必须由本人的关系/事件证据支持。 */
function influenceRaw(stats: EntityStats, totalChapters: number): number {
  const first = Math.min(stats.firstChapter || Infinity, stats.networkFirstChapter || Infinity);
  const last = Math.max(stats.lastChapter, stats.influenceLastChapter ?? 0);
  return stats.degree * (1 + chapterRatio(last - first, totalChapters));
}

/**
 * 戏份原始值 = 出场次数 × (1 + 贯穿度)。
 *
 * **贯穿度**是第三个独立信号：出场 20 次集中在第 100~110 章，和出场 20 次
 * 从第 1 章铺到第 364 章，完全是两回事——后者是贯穿全书的存在。
 * 《诡律禁区》实测：`敲门鬼` 只出场 12 次，却从第 26 章贯穿到第 357 章，
 * 光看次数完全体现不出它的分量。
 *
 * 时间维度用乘法不用加法：贯穿度本身不代表重要（只在第 1 章和最后一章
 * 各出现一次的东西跨度也是满的），它是**放大器**——只有本来就有戏份的，
 * 贯穿才有意义。两个维度因此是对称的：
 *
 *     戏份   = 出场次数 × (1 + 贯穿度)   ← 存在感 × 时间跨度
 *     影响力 = 关系广度 × (1 + 影响跨度) ← 牵连面 × 证实时间
 */
function screenRaw(stats: EntityStats, totalChapters: number): number {
  const span = chapterRatio(stats.lastChapter - stats.firstChapter, totalChapters);
  return stats.appearances * (1 + span);
}

/**
 * 算全书的剧情权重。
 *
 * 取 max 而不是加权平均：主角两个维度都高，取 max 仍然是他；幕后者戏份低、
 * 影响力高，取 max 让他浮出来。平均会把幕后者埋掉——0.1 和 0.9 平均是 0.5，
 * 正好落在一堆中等角色里，等于没区分。
 */
export function computePlotWeights(
  entities: ReadonlyArray<EntityStats>, totalChapters: number,
): WeightedEntity[] {
  if (entities.length === 0) return [];
  const screens = entities.map((e) => screenRaw(e, totalChapters));
  const influences = entities.map((e) => influenceRaw(e, totalChapters));
  const maxScreen = Math.max(...screens);
  const maxInfluence = Math.max(...influences);
  return entities.map((e, i) => {
    const screenScore = logScale(screens[i]!, maxScreen);
    const influenceScore = logScale(influences[i]!, maxInfluence);
    return { ...e, screenScore, influenceScore, plotWeight: Math.max(screenScore, influenceScore) };
  });
}

/** Versioned once for every consumer; counts must come from the governed book graph. */
export const PLOT_WEIGHT_VERSION = "plot-weight-v1";
export const ENTITY_PROFILE_MODEL_MIN_WEIGHT = 80;

/** This checks eligibility, not coercion: invalid or legacy counts never authorize a model. */
export function canAnalyzeEntityProfile(weight: unknown): weight is number {
  return typeof weight === "number" && Number.isFinite(weight)
    && weight >= ENTITY_PROFILE_MODEL_MIN_WEIGHT && weight <= 100;
}

/** Storage/display compatibility only. Never use clamping to authorize a model call. */
export function clampPlotWeight(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value)));
}
