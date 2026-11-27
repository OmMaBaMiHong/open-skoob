import type { Fact } from "../narrative-memory.js";
import type { DecisionCallOptions, DecisionOutcome, DecisionQuestion, MemoryDecisionPort } from "./port.js";
import { factConflictQuestions } from "./questions.js";
import { MEMORY_DECISION_DEFAULTS, type MemoryDecisionConfig } from "./config.js";

/**
 * 事实冲突判定引擎——移植自 Jev-Mem 巩固命题（redundant/contradiction/obsolete，阈值 0.85）。
 * 处置原则（与 storage/governance.ts 无删除政策一致）：
 *   过时（obsolete）→ 旧事实打 validUntil 戳（复用双时间轴，不物理删除）；
 *   冗余（redundant）→ 跳过写入；
 *   矛盾（contradiction）→ 只上报，不动数据（第一版攒基线，处置方案二期再定）。
 * 引擎为纯逻辑：不触库、不做写入；宿主拿到报告后自行执行打戳/跳过（见 fact-sync.ts）。
 */

export interface ExistingFactInput {
  /** 真实的投影行 id（memory_fact.id）——打戳按它执行，禁止用数组下标。 */
  readonly id: number;
  readonly fact: Fact;
}

export interface FactConflictDecision {
  readonly candidateId: number;
  readonly redundant: number;
  readonly contradiction: number;
  readonly obsolete: number;
}

export interface FactConflictReport {
  readonly incoming: Fact;
  readonly decisions: readonly FactConflictDecision[];
  /** 建议打戳的既有事实 id（obsolete 达阈值且无未解矛盾）。 */
  readonly obsoleteFactIds: readonly number[];
  /** 新事实与某条既有事实冗余，建议跳过写入。 */
  readonly redundant: boolean;
  /** 检测到未解矛盾（只上报，不动作）。 */
  readonly contradictionDetected: boolean;
}

export interface FactConflictBatchResult {
  readonly reports: readonly FactConflictReport[];
  /** 因调用上限/墙钟/决策不可用而未判定的新事实（照常按权威写入，显式记账）。 */
  readonly unjudged: readonly Fact[];
  readonly decisionCalls: number;
  /** 未全部判定时的原因。 */
  readonly stopReason?: "unavailable" | "call_limit" | "wall_clock";
}

/**
 * 混合信号候选压缩（移植 Jev-Mem find_candidates 的加权思路，无 LLM）：同主语×3 + 词重合比例 + 章节邻近。
 * 与新事实既不同主语、又无任何词重合的既有事实不送判——章节邻近只参与排序，不单独构成候选，
 * 否则每条新事实都会把全库最近的几条无关事实拉去烧命题。
 */
export function pickConflictCandidates(
  existing: readonly ExistingFactInput[],
  incoming: Fact,
  limit: number = MEMORY_DECISION_DEFAULTS.factCandidateLimit,
): ExistingFactInput[] {
  const incomingTerms = factTerms(incoming);
  const scored = existing.flatMap(entry => {
    const sameSubject = entry.fact.subject === incoming.subject ? 3 : 0;
    const entryTerms = factTerms(entry.fact);
    const shared = incomingTerms.filter(term => entryTerms.includes(term)).length;
    const termRatio = incomingTerms.length ? shared / incomingTerms.length : 0;
    if (!sameSubject && termRatio === 0) return [];
    const gap = Math.abs((entry.fact.sourceChapter ?? 0) - (incoming.sourceChapter ?? 0));
    const proximity = 0.25 / (1 + gap);
    return [{ entry, score: sameSubject + termRatio + proximity }];
  });
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(entry => entry.entry);
}

/**
 * 批量判定：多条新事实合并进少量调用（每次 factsPerDecisionCall 条 × 候选 × 3 命题），
 * 受 factMaxDecisionCalls 与 factWallClockMs 双上限约束；无候选的新事实不送判（直接视为无冲突）。
 * port 不可用/返回 null 时，本批及之后的新事实记为 unjudged，由宿主按权威照常写入。
 */
export async function judgeFactConflictsBatch(
  port: MemoryDecisionPort | null | undefined,
  existing: readonly ExistingFactInput[],
  incoming: readonly Fact[],
  config: MemoryDecisionConfig = MEMORY_DECISION_DEFAULTS,
  callOptions: DecisionCallOptions = {},
): Promise<FactConflictBatchResult> {
  const reports: FactConflictReport[] = [];
  const pending: { fact: Fact; candidates: ExistingFactInput[] }[] = [];
  for (const fact of incoming) {
    const candidates = pickConflictCandidates(existing, fact, config.factCandidateLimit);
    if (!candidates.length) {
      reports.push({ incoming: fact, decisions: [], obsoleteFactIds: [], redundant: false, contradictionDetected: false });
    } else {
      pending.push({ fact, candidates });
    }
  }
  if (!pending.length) return { reports, unjudged: [], decisionCalls: 0 };
  if (!port) return { reports, unjudged: pending.map(entry => entry.fact), decisionCalls: 0, stopReason: "unavailable" };

  const deadline = Date.now() + config.factWallClockMs;
  const perCall = Math.max(1, config.factsPerDecisionCall);
  let decisionCalls = 0;
  let stopReason: FactConflictBatchResult["stopReason"];
  let cursor = 0;
  while (cursor < pending.length) {
    if (decisionCalls >= config.factMaxDecisionCalls) { stopReason = "call_limit"; break; }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) { stopReason = "wall_clock"; break; }
    const batch = pending.slice(cursor, cursor + perCall);
    const signal = combineSignals(callOptions.signal, remainingMs);
    decisionCalls += 1;
    let outcome: DecisionOutcome | null;
    try {
      outcome = await port.evaluate("fact_conflict", batchState(batch), batchQuestions(batch),
        { ...callOptions, signal });
    } catch (error) {
      if (callOptions.signal?.aborted) throw error;
      outcome = null;
      if (Date.now() >= deadline) { stopReason = "wall_clock"; break; }
    }
    if (!outcome) { stopReason ??= "unavailable"; break; }
    batch.forEach((entry, factIndex) => {
      reports.push(reportFromOutcome(outcome, entry.fact, entry.candidates, config, `f${factIndex}_`));
    });
    cursor += batch.length;
  }
  return {
    reports,
    unjudged: pending.slice(cursor).map(entry => entry.fact),
    decisionCalls,
    ...(stopReason && cursor < pending.length ? { stopReason } : {}),
  };
}

function batchState(batch: readonly { fact: Fact; candidates: readonly ExistingFactInput[] }[]) {
  const existingById = new Map<number, ExistingFactInput>();
  for (const entry of batch) for (const candidate of entry.candidates) existingById.set(candidate.id, candidate);
  return {
    incoming_facts: batch.map((entry, index) => ({
      index,
      subject: entry.fact.subject,
      predicate: entry.fact.predicate,
      object: entry.fact.object,
      source_chapter: entry.fact.sourceChapter,
    })),
    existing_facts: [...existingById.values()].map(candidate => ({
      id: candidate.id,
      subject: candidate.fact.subject,
      predicate: candidate.fact.predicate,
      object: candidate.fact.object,
      source_chapter: candidate.fact.sourceChapter,
    })),
  };
}

function batchQuestions(batch: readonly { fact: Fact; candidates: readonly ExistingFactInput[] }[]): DecisionQuestion[] {
  return batch.flatMap((entry, factIndex) => entry.candidates.flatMap((candidate, candidateIndex) =>
    factConflictQuestions().map(question => ({
      ...question,
      id: `f${factIndex}_c${candidateIndex}_${question.id}`,
      instructions: `【本题对象】incoming_fact = incoming_facts 中 index=${factIndex} 的那条；`
        + `existing_fact = existing_facts 中 id=${candidate.id} 的那条。${question.instructions}`,
    }))));
}

/** 纯函数：从判定概率汇总报告（便于单测）。keyPrefix 用于批量调用里区分不同新事实。 */
export function reportFromOutcome(
  outcome: DecisionOutcome,
  incoming: Fact,
  candidates: readonly ExistingFactInput[],
  config: MemoryDecisionConfig = MEMORY_DECISION_DEFAULTS,
  keyPrefix = "",
): FactConflictReport {
  const threshold = config.factActionThreshold;
  const decisions: FactConflictDecision[] = candidates.map((candidate, index) => ({
    candidateId: candidate.id,
    redundant: outcome.probabilities[`${keyPrefix}c${index}_redundant`] ?? NaN,
    contradiction: outcome.probabilities[`${keyPrefix}c${index}_contradiction`] ?? NaN,
    obsolete: outcome.probabilities[`${keyPrefix}c${index}_obsolete`] ?? NaN,
  }));
  const obsoleteFactIds = candidates
    .filter((_, index) => {
      const decision = decisions[index]!;
      return decision.obsolete >= threshold && decision.contradiction < threshold;
    })
    .map(candidate => candidate.id);
  return {
    incoming,
    decisions,
    obsoleteFactIds,
    redundant: decisions.some(decision => decision.redundant >= threshold),
    contradictionDetected: decisions.some(decision => decision.contradiction >= threshold),
  };
}

/** 调用方信号 + 剩余墙钟合成一个信号（任一触发即取消模型请求）。 */
export function combineSignals(outer: AbortSignal | undefined, remainingMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, remainingMs));
  return outer ? AbortSignal.any([outer, timeout]) : timeout;
}

function factTerms(fact: Fact): string[] {
  const text = `${fact.subject} ${fact.object}`;
  const english = text.match(/[a-z]{4,}/giu)?.map(term => term.toLowerCase()) ?? [];
  const chinese = text.match(/[一-鿿]{2,}/gu)?.flatMap(segment => {
    const terms: string[] = [];
    for (let size = 2; size <= Math.min(4, segment.length); size += 1) {
      terms.push(segment.slice(0, size));
    }
    return terms;
  }) ?? [];
  return [...new Set([...english, ...chinese])];
}
