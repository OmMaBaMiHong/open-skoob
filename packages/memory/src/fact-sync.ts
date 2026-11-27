import type { Fact } from "./narrative-memory.js";
import type { DecisionCallOptions, MemoryDecisionPort } from "./decisions/port.js";
import { MEMORY_DECISION_DEFAULTS, type MemoryDecisionConfig } from "./decisions/config.js";
import { judgeFactConflictsBatch, type FactConflictReport } from "./decisions/fact-conflict.js";

/**
 * 结算回写的事实增量同步（Mem0 式 ADD/UPDATE/NOOP + Zep 式失效打戳）。
 *
 * 权威是 story/state/current_state.json（结算师每章整份重写）；PG memory_fact 是它的
 * 时间性投影。旧实现每章「删当前层 → 全量重插」，既违反无删除政策，也让双时间轴
 * 历史永远建不起来（getFactsAt 取不到旧值）。现在按三元组比对：
 *   完全相同            → NOOP（不动行）
 *   权威里消失/被改值    → 旧行打 validUntil = 本章（不删）
 *   权威里新增/改后的新值 → 插入
 * 然后只对「新增或改值」的事实跑冲突判定（不是全量）：
 *   redundant ≥ 阈值  → 跳过插入
 *   obsolete  ≥ 阈值  → 给候选旧行打戳
 *   contradiction    → 只记账
 */

export interface FactSyncChange {
  readonly id: number;
  readonly untilChapter: number;
  readonly reason: "authority_removed" | "authority_changed" | "judged_obsolete";
}

export interface FactSyncPlan {
  readonly chapterNumber: number;
  readonly unchanged: number;
  readonly inserts: readonly Omit<Fact, "id">[];
  readonly invalidations: readonly FactSyncChange[];
  readonly skippedRedundant: readonly Fact[];
  /** 判定后被抑制重插的权威三元组（宿主记进台账，下次同步视为 NOOP，见 suppressed）。 */
  readonly newlySuppressed: readonly string[];
  readonly contradictions: readonly FactConflictReport[];
  readonly judged: number;
  readonly unjudged: number;
  readonly decisionCalls: number;
  readonly decision: "off" | "not_needed" | "ok" | "partial" | "unavailable";
  readonly decisionStopReason?: string;
}

export interface PlanFactSyncOptions {
  readonly decisionPort?: MemoryDecisionPort | null;
  readonly config?: MemoryDecisionConfig;
  readonly callOptions?: DecisionCallOptions;
  /**
   * 已被判定抑制的权威三元组（冗余跳过 / 判过时打戳）。权威文件仍携带它们时视为 NOOP，
   * 避免每章「重插 → 再判 → 再打戳」来回翻。权威不再携带时由宿主从台账移除。
   */
  readonly suppressed?: ReadonlySet<string>;
}

export function factTripleKey(fact: Pick<Fact, "subject" | "predicate" | "object">): string {
  return `${fact.subject}\u0000${fact.predicate}\u0000${fact.object}`;
}

function slotKey(fact: Pick<Fact, "subject" | "predicate">): string {
  return `${fact.subject}\u0000${fact.predicate}`;
}

export interface CurrentFactDiff {
  readonly unchanged: readonly Fact[];
  readonly added: readonly Fact[];
  /** 权威里已不存在的当前行；changedSlots 标记其 subject+predicate 是否有新值顶替。 */
  readonly removed: readonly (Fact & { readonly id: number })[];
  readonly changedSlots: ReadonlySet<string>;
}

/** 纯函数：当前投影 vs 权威当前事实的三元组差异。重复三元组按一条计。 */
export function diffCurrentFacts(previous: readonly Fact[], incoming: readonly Fact[]): CurrentFactDiff {
  const incomingByKey = new Map<string, Fact>();
  for (const fact of incoming) {
    if (fact.validUntilChapter !== null && fact.validUntilChapter !== undefined) continue;
    if (!incomingByKey.has(factTripleKey(fact))) incomingByKey.set(factTripleKey(fact), fact);
  }
  const previousKeys = new Set<string>();
  const unchanged: Fact[] = [];
  const removed: (Fact & { id: number })[] = [];
  for (const fact of previous) {
    const key = factTripleKey(fact);
    if (incomingByKey.has(key) && !previousKeys.has(key)) {
      previousKeys.add(key);
      unchanged.push(fact);
    } else if (typeof fact.id === "number") {
      // 权威已不含，或投影里同三元组的重复行（历史上整层重插的并发残留）→ 失效。
      removed.push(fact as Fact & { id: number });
    }
  }
  const added = [...incomingByKey.entries()].filter(([key]) => !previousKeys.has(key)).map(([, fact]) => fact);
  const addedSlots = new Set(added.map(slotKey));
  const changedSlots = new Set(removed.map(slotKey).filter(slot => addedSlots.has(slot)));
  return { unchanged, added, removed, changedSlots };
}

export async function planFactSync(
  previous: readonly Fact[],
  incoming: readonly Fact[],
  chapterNumber: number,
  options: PlanFactSyncOptions = {},
): Promise<FactSyncPlan> {
  const config = options.config ?? MEMORY_DECISION_DEFAULTS;
  const suppressed = options.suppressed ?? new Set<string>();
  const diff = diffCurrentFacts(previous, incoming);
  const invalidations: FactSyncChange[] = diff.removed.map(fact => ({
    id: fact.id,
    untilChapter: chapterNumber,
    reason: diff.changedSlots.has(slotKey(fact)) ? "authority_changed" : "authority_removed",
  }));
  const candidates = diff.added.filter(fact => !suppressed.has(factTripleKey(fact)));
  const suppressedNoop = diff.added.length - candidates.length;
  const base = {
    chapterNumber,
    unchanged: diff.unchanged.length + suppressedNoop,
    invalidations,
  };
  const existing = diff.unchanged
    .filter((fact): fact is Fact & { id: number } => typeof fact.id === "number")
    .map(fact => ({ id: fact.id, fact }));
  if (!candidates.length || !existing.length || !options.decisionPort) {
    return {
      ...base,
      inserts: candidates.map(stripId),
      skippedRedundant: [],
      newlySuppressed: [],
      contradictions: [],
      judged: 0,
      unjudged: options.decisionPort || !candidates.length || !existing.length ? 0 : candidates.length,
      decisionCalls: 0,
      decision: !options.decisionPort ? "off" : "not_needed",
    };
  }

  const batch = await judgeFactConflictsBatch(options.decisionPort, existing, candidates, config, options.callOptions);
  const reportByKey = new Map(batch.reports.map(report => [factTripleKey(report.incoming), report]));
  const inserts: Omit<Fact, "id">[] = [];
  const skippedRedundant: Fact[] = [];
  const newlySuppressed = new Set<string>();
  const stampIds = new Set<number>();
  for (const fact of candidates) {
    const report = reportByKey.get(factTripleKey(fact));
    if (report?.redundant && !report.contradictionDetected) {
      skippedRedundant.push(fact);
      newlySuppressed.add(factTripleKey(fact));
      continue;
    }
    inserts.push(stripId(fact));
    for (const id of report?.obsoleteFactIds ?? []) stampIds.add(id);
  }
  const alreadyInvalidated = new Set(invalidations.map(change => change.id));
  const judgedObsolete: FactSyncChange[] = [];
  for (const entry of existing) {
    if (!stampIds.has(entry.id) || alreadyInvalidated.has(entry.id)) continue;
    judgedObsolete.push({ id: entry.id, untilChapter: chapterNumber, reason: "judged_obsolete" });
    newlySuppressed.add(factTripleKey(entry.fact));
  }
  const judged = batch.reports.filter(report => report.decisions.length > 0).length;
  return {
    ...base,
    invalidations: [...invalidations, ...judgedObsolete],
    inserts,
    skippedRedundant,
    newlySuppressed: [...newlySuppressed],
    contradictions: batch.reports.filter(report => report.contradictionDetected),
    judged,
    unjudged: batch.unjudged.length,
    decisionCalls: batch.decisionCalls,
    decision: batch.decisionCalls === 0 ? "not_needed"
      : !batch.unjudged.length ? "ok"
      : judged > 0 ? "partial" : "unavailable",
    ...(batch.stopReason ? { decisionStopReason: batch.stopReason } : {}),
  };
}

function stripId(fact: Fact): Omit<Fact, "id"> {
  return {
    subject: fact.subject,
    predicate: fact.predicate,
    object: fact.object,
    validFromChapter: fact.validFromChapter,
    validUntilChapter: null,
    sourceChapter: fact.sourceChapter,
  };
}
