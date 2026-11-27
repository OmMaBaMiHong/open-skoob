import type { MemorySelection } from "../narrative-retrieval.js";
import type { MemoryReadItem } from "../contracts.js";

/**
 * 记忆命中诊断（评测尺子，移植 Jev-Mem evaluate_anchor_recall 思路）：
 * 给定金标（该章「应命中」的事实/伏笔/摘要/派生记忆），对一次检索结果报告命中与缺失。
 * 纯检索层，不烧答题 token——专治「效果差了点」说不清差在哪。
 */

/** factKey 约定：`${subject}\0${predicate}`（与 mergeFactsPreferSource 的主键口径一致）。 */
export function factKey(fact: { subject: string; predicate: string }): string {
  return `${fact.subject}\0${fact.predicate}`;
}

export interface MemoryGoldenExpectation {
  readonly factKeys?: readonly string[];
  readonly hookIds?: readonly string[];
  readonly summaryChapters?: readonly number[];
  readonly derivedLogicalKeys?: readonly string[];
}

export interface MemoryGoldenCase {
  readonly id: string;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly goal: string;
  readonly outlineNode?: string;
  readonly mustKeep?: readonly string[];
  readonly expect: MemoryGoldenExpectation;
}

export interface MemoryCaseReport {
  readonly id: string;
  readonly expected: number;
  readonly hit: number;
  readonly missed: readonly string[];
  readonly hitRate: number;
}

export interface MemoryEvalReport {
  readonly cases: readonly MemoryCaseReport[];
  readonly overallHitRate: number;
}

export function evaluateMemoryCase(
  goldenCase: MemoryGoldenCase,
  selection: MemorySelection,
  derived: readonly MemoryReadItem[],
): MemoryCaseReport {
  const expectations: Array<{ kind: string; key: string; hit: boolean }> = [];
  const factKeys = new Set(selection.facts.map(factKey));
  for (const key of goldenCase.expect.factKeys ?? []) {
    expectations.push({ kind: "fact", key, hit: factKeys.has(key) });
  }
  const hookIds = new Set(selection.hooks.map(hook => hook.hookId));
  for (const hookId of goldenCase.expect.hookIds ?? []) {
    expectations.push({ kind: "hook", key: hookId, hit: hookIds.has(hookId) });
  }
  const summaryChapters = new Set(selection.summaries.map(summary => summary.chapter));
  for (const chapter of goldenCase.expect.summaryChapters ?? []) {
    expectations.push({ kind: "summary", key: `chapter:${chapter}`, hit: summaryChapters.has(chapter) });
  }
  const derivedKeys = new Set(derived.map(item => item.logicalKey));
  for (const key of goldenCase.expect.derivedLogicalKeys ?? []) {
    expectations.push({ kind: "derived", key, hit: derivedKeys.has(key) });
  }
  const missed = expectations.filter(entry => !entry.hit).map(entry => `${entry.kind}:${entry.key}`);
  const hit = expectations.length - missed.length;
  return {
    id: goldenCase.id,
    expected: expectations.length,
    hit,
    missed,
    hitRate: expectations.length ? hit / expectations.length : 1,
  };
}

export function evaluateMemoryCases(
  cases: readonly { goldenCase: MemoryGoldenCase; selection: MemorySelection; derived: readonly MemoryReadItem[] }[],
): MemoryEvalReport {
  const reports = cases.map(entry => evaluateMemoryCase(entry.goldenCase, entry.selection, entry.derived));
  const totalExpected = reports.reduce((sum, report) => sum + report.expected, 0);
  const totalHit = reports.reduce((sum, report) => sum + report.hit, 0);
  return {
    cases: reports,
    overallHitRate: totalExpected ? totalHit / totalExpected : 1,
  };
}
