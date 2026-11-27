import type { AgentMemoryStore } from "./storage/agent-memory-store.js";
import type { MemoryScope, MemoryReadItem, SourceEvidence } from "./contracts.js";
import { extractQueryTerms } from "./narrative-retrieval.js";
import { createMemorySearch, type MemoryIndexSearchPort, type MemorySearchRepository } from "./native/search.js";
import type { MemoryDecisionPort } from "./decisions/port.js";
import { recallStoppingQuestions } from "./decisions/questions.js";
import { decideRecallContinuation, type RecallAction, type RecallReassess } from "./decisions/recall-reassess.js";
import type { DecisionOutcome } from "./decisions/port.js";
import { MEMORY_DECISION_DEFAULTS, type MemoryDecisionConfig } from "./decisions/config.js";
import { combineSignals } from "./decisions/fact-conflict.js";

/** 召回停止原因（观测用；与 RecallAction 的判停动作合流）。 */
export type RecallStopReason =
  | RecallAction
  | "no_decision_port"
  | "empty"
  | "no_remaining_terms"
  | "call_limit"
  | "wall_clock";

/** 召回过程观测（供日志与评测；不影响返回值形状）。 */
export interface RecallTrace {
  mode?: "pg" | "hybrid";
  rounds: number;
  /** 最后一次判停结果。 */
  reassess?: RecallReassess;
  /** 每一轮的判停结果（按时间序）。 */
  decisions?: RecallReassess[];
  decisionCalls?: number;
  stopReason?: RecallStopReason;
}

export interface RecallBookMemoryOptions {
  /** 混合检索口（tianwang 向量+全文+RRF+重排）；为 null 或投影未就绪时走 PG 关键词兜底。 */
  index?: MemoryIndexSearchPort | null;
  /** 记忆决策口（召回停止判定）；为 null 时保持单轮行为。 */
  decisionPort?: MemoryDecisionPort | null;
  trace?: RecallTrace;
  /** 调用方取消信号（透传给决策调用与混合检索）。 */
  signal?: AbortSignal;
  config?: MemoryDecisionConfig;
}

/** 混合检索要求完整的读仓库能力；无 index 时实际只用其中三个方法。 */
type RecallStore = MemorySearchRepository & Pick<AgentMemoryStore, "listSources" | "freezeRead">;

/** RRF 常数（对照 Jev-Mem / 混合检索口的 k=60）。 */
const RRF_K = 60;

export async function recallBookMemory(store: RecallStore,
  scope: MemoryScope, request: { chapterNumber: number; goal: string; outlineNode?: string; mustKeep?: readonly string[] },
  options: RecallBookMemoryOptions = {},
): Promise<MemoryReadItem[]> {
  const config = options.config ?? MEMORY_DECISION_DEFAULTS;
  const limit = Math.max(1, config.recallResultLimit);
  const signal = options.signal;
  const trace = options.trace;
  const sources = await store.listSources(scope);
  const grants: SourceEvidence[] = sources.flatMap(source => {
    if (source.deleted || !source.contentHash) return [];
    const chapter = /^book-file:chapters\/(\d+)/u.exec(source.sourceRef);
    if (chapter && Number(chapter[1]) >= request.chapterNumber) return [];
    return [{ type: "source" as const, sourceRef: source.sourceRef,
      revisionId: source.revisionId, contentHash: source.contentHash }];
  });
  if (!grants.length) return [];
  const snapshot = await store.freezeRead(scope, grants);
  if (!snapshot.entries.length) return [];
  const terms = extractQueryTerms(request.goal, request.outlineNode, request.mustKeep ?? []).slice(0, 6);

  // 多路结果用 RRF 融合（替代旧的「第 N 个查询词 rank+1000×N」——那会让首个词独占排序）。
  const items = new Map<string, MemoryReadItem>();
  const fusedScore = new Map<string, number>();
  const fuse = (list: readonly MemoryReadItem[], into = fusedScore) => {
    list.forEach((item, index) => {
      items.set(item.revisionId, item);
      into.set(item.revisionId, (into.get(item.revisionId) ?? 0) + 1 / (RRF_K + index + 1));
    });
  };
  const ordered = (scores: ReadonlyMap<string, number>): MemoryReadItem[] => {
    const ranks = new Map([...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id], index) => [id, index] as const));
    return rankBookMemory([...scores.keys()].map(id => items.get(id)!), terms, Date.now(), ranks);
  };

  const hybrid = options.index ? await createMemorySearch(store, snapshot, options.index) : null;
  // 索引未就绪（pending/unavailable）时整句 goal 去 PG 做子串匹配必然落空，直接走分词路径。
  const hybridReady = hybrid?.indexState === "ready";
  const runQuery = async (query: string): Promise<readonly MemoryReadItem[]> => {
    signal?.throwIfAborted();
    if (hybrid && hybridReady) {
      const page = await hybrid(query, 0, signal);
      if (trace && page.retrieval.mode === "hybrid") trace.mode = "hybrid";
      return page.items;
    }
    return (await store.searchRead(snapshot, query, { offset: 0, limit })).items;
  };

  let unusedTerms = [...terms];
  // 首轮：混合检索优先（语义召回，不再受字面切词限制），PG 关键词兜底保持旧行为。
  if (hybrid && hybridReady) {
    const primaryQuery = `${request.goal} ${request.outlineNode ?? ""}`.trim().slice(0, 200);
    fuse(await runQuery(primaryQuery || terms[0] || ""));
  }
  if (!fusedScore.size) {
    if (trace) trace.mode = "pg";
    const firstTerms = terms.slice(0, 3);
    unusedTerms = terms.slice(3);
    const pages = await Promise.all((firstTerms.length ? firstTerms : [""]).map(query =>
      store.searchRead(snapshot, query, { offset: 0, limit })));
    for (const page of pages) fuse(page.items);
  }
  if (!fusedScore.size && terms.length) {
    const fallback = await store.searchRead(snapshot, "", { offset: 0, limit: 4 });
    fuse(fallback.items);
  }
  let current = ordered(fusedScore).slice(0, limit);

  // 再评估：对「即将真正进上下文的这份证据」（最终 top-N）判停；不足且有用才追加一轮。
  // 追加轮为新召回预留名额，否则首轮满额时追加轮永远挤不进 top-N（审计 P1-4）。
  let rounds = 1;
  let decisionCalls = 0;
  let stopReason: RecallStopReason | undefined;
  const decisions: RecallReassess[] = [];
  const deadline = Date.now() + config.recallWallClockMs;
  if (!options.decisionPort) stopReason = "no_decision_port";
  while (options.decisionPort && !stopReason) {
    if (!current.length) { stopReason = "empty"; break; }
    if (rounds >= config.maxRecallRounds) { stopReason = "stop_round_limit"; break; }
    if (!unusedTerms.length) { stopReason = "no_remaining_terms"; break; }
    if (decisionCalls >= config.recallMaxDecisionCalls) { stopReason = "call_limit"; break; }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) { stopReason = "wall_clock"; break; }
    decisionCalls += 1;
    const evidence = current.map(item => `[${item.kind}] ${item.logicalKey}: ${item.brief}`);
    let outcome: DecisionOutcome | null;
    try {
      outcome = await options.decisionPort.evaluate("recall_reassess",
        { query: request.goal, evidence }, recallStoppingQuestions(),
        { signal: combineSignals(signal, remainingMs), actorUserId: scope.ownerId });
    } catch (error) {
      if (signal?.aborted) throw error;
      outcome = null;
    }
    const decision = decideRecallContinuation(outcome, rounds, config);
    decisions.push(decision);
    if (decision.action !== "continue") {
      stopReason = outcome === null && Date.now() >= deadline ? "wall_clock" : decision.action;
      break;
    }
    const roundTerms = unusedTerms.slice(0, 2);
    unusedTerms = unusedTerms.slice(2);
    const roundScores = new Map<string, number>();
    const lists = await Promise.all(roundTerms.map(runQuery));
    for (const list of lists) { fuse(list, roundScores); fuse(list); }
    const currentIds = new Set(current.map(item => item.revisionId));
    const fresh = ordered(roundScores).filter(item => !currentIds.has(item.revisionId));
    const reserved = Math.min(config.recallReservedSlotsPerRound, limit);
    const added = fresh.slice(0, reserved);
    const keep = Math.max(0, Math.min(current.length, limit - added.length));
    current = [...current.slice(0, keep), ...added];
    rounds += 1;
  }
  if (trace) {
    trace.rounds = rounds;
    trace.decisionCalls = decisionCalls;
    trace.decisions = decisions;
    if (decisions.length) trace.reassess = decisions[decisions.length - 1];
    if (stopReason) trace.stopReason = stopReason;
  }
  return current;
}

export function renderDerivedMemory(items: readonly MemoryReadItem[]): string {
  if (!items.length) return "";
  return ["Derived memory hints (may be incomplete; original story sources remain authoritative):",
    ...items.map(item => `[${item.kind}] ${item.logicalKey}: ${item.brief} (memory:${item.revisionId})`),
  ].join("\n");
}

/** Relevance dominates; freshness is at most 0.05 and never removes old material. */
export function rankBookMemory(
  items: readonly MemoryReadItem[],
  terms: readonly string[],
  now = Date.now(),
  /** Optional pre-computed rank from upstream hybrid search (lower = higher priority).
   *  When present, this becomes the primary sort key; substring relevance acts as tiebreaker. */
  ranks?: ReadonlyMap<string, number>,
): MemoryReadItem[] {
  const score = (item: MemoryReadItem) => {
    const text = `${item.logicalKey} ${item.brief}`.toLowerCase();
    const relevance = terms.reduce((total, term) => total + Number(text.includes(term.toLowerCase())), 0);
    const timestamp = item.createdAt ? Date.parse(item.createdAt) : NaN;
    const ageDays = Number.isFinite(timestamp) ? Math.max(0, (now - timestamp) / 86_400_000) : Infinity;
    return relevance + 0.05 / (1 + ageDays / 30);
  };
  if (!ranks || ranks.size === 0) {
    return [...items].sort((a, b) => score(b) - score(a));
  }
  // ranks provided → upstream hybrid search order is primary, substring is tiebreaker.
  return [...items].sort((a, b) => {
    const ra = ranks.get(a.revisionId) ?? Infinity;
    const rb = ranks.get(b.revisionId) ?? Infinity;
    if (ra !== rb) return ra - rb;
    return score(b) - score(a);
  });
}
