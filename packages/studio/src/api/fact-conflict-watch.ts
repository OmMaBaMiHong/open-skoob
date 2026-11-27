import type { Fact } from "@skoob/core";
import { factTripleKey, planFactSync, type FactSyncPlan } from "@skoob/memory/fact-sync";
import type { MemoryDecisionPort } from "@skoob/memory/decisions";

/**
 * 结算后的事实增量同步（宿主侧接线）：
 *   权威 story/state/current_state.json → planFactSync（三元组 diff + 只对新增/改值判冲突）
 *   → 一条语句原子落库（打戳 + 插入，不物理删除）。
 * 判定结果真正生效：冗余跳过写入、判过时打戳、矛盾只记账（见 @skoob/memory/fact-sync）。
 * 同一本书的同步按提交顺序串行（连写两章不会乱序覆盖），不阻塞写章主链路。
 */

export interface FactSyncDb {
  getCurrentFacts(): Promise<ReadonlyArray<Fact>>;
  applyFactChanges(
    invalidations: ReadonlyArray<{ readonly id: number; readonly untilChapter: number }>,
    inserts: ReadonlyArray<Omit<Fact, "id">>,
  ): Promise<{ invalidated: number; inserted: number }>;
}

/** 按 key 串行执行：同 key 的任务按提交顺序排队，不同 key 互不阻塞；链尾完成即回收。 */
export function createKeyedSerializer() {
  const chains = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const previous = chains.get(key) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(task);
      chains.set(key, next);
      void next.catch(() => undefined).finally(() => {
        if (chains.get(key) === next) chains.delete(key);
      });
      return next;
    },
    get size(): number { return chains.size; },
  };
}

/**
 * 判定抑制台账（进程内）：被判冗余而跳过、或被判过时而打戳的**权威三元组**。
 * 权威文件仍携带它们时下次同步视为 NOOP，避免「重插 → 再判 → 再打戳」每章来回翻；
 * 权威不再携带时自动移除。进程重启后台账清空，最坏是对这些三元组再判一次（结果一致即再打戳），
 * 不引入新表（记忆 v2 零新表原则）。
 */
export function createFactSuppressionLedger(maxPerBook = 2000) {
  const books = new Map<string, Set<string>>();
  return {
    get(bookId: string): ReadonlySet<string> { return books.get(bookId) ?? new Set(); },
    record(bookId: string, keys: readonly string[]): void {
      if (!keys.length) return;
      const set = books.get(bookId) ?? new Set<string>();
      for (const key of keys) set.add(key);
      while (set.size > maxPerBook) set.delete(set.values().next().value as string);
      books.set(bookId, set);
    },
    /** 权威已不携带的条目移除（权威删了它，就不存在「重插翻转」的问题）。 */
    prune(bookId: string, authorityKeys: ReadonlySet<string>): void {
      const set = books.get(bookId);
      if (!set) return;
      for (const key of [...set]) if (!authorityKeys.has(key)) set.delete(key);
      if (!set.size) books.delete(bookId);
    },
  };
}

export type FactSuppressionLedger = ReturnType<typeof createFactSuppressionLedger>;

export async function syncFactsFromAuthority(params: {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly db: FactSyncDb;
  readonly incoming: readonly Fact[];
  readonly decisionPort: MemoryDecisionPort | null | undefined;
  readonly actorUserId?: string | null;
  readonly ledger?: FactSuppressionLedger;
  readonly signal?: AbortSignal;
}): Promise<FactSyncPlan> {
  const { bookId, chapterNumber, db, incoming, ledger } = params;
  ledger?.prune(bookId, new Set(incoming.map(factTripleKey)));
  const previous = await db.getCurrentFacts();
  const plan = await planFactSync(previous, incoming, chapterNumber, {
    decisionPort: params.decisionPort ?? null,
    callOptions: { actorUserId: params.actorUserId ?? null, ...(params.signal ? { signal: params.signal } : {}) },
    ...(ledger ? { suppressed: ledger.get(bookId) } : {}),
  });
  const applied = await db.applyFactChanges(plan.invalidations, plan.inserts);
  ledger?.record(bookId, plan.newlySuppressed);
  const byReason = (reason: string) => plan.invalidations.filter(change => change.reason === reason).length;
  console.log(`[memory-facts] book=${bookId} ch${chapterNumber}: +${applied.inserted} 失效${applied.invalidated}`
    + `（改值${byReason("authority_changed")}/移除${byReason("authority_removed")}/判过时${byReason("judged_obsolete")}）`
    + ` 不变${plan.unchanged} 冗余跳过${plan.skippedRedundant.length} 矛盾${plan.contradictions.length}`
    + ` decision=${plan.decision} calls=${plan.decisionCalls} unjudged=${plan.unjudged}`
    + (plan.decisionStopReason ? ` stop=${plan.decisionStopReason}` : ""));
  if (plan.contradictions.length) {
    console.warn(`[memory-conflict] book=${bookId} ch${chapterNumber}: ${plan.contradictions.length} 条新事实检测到未解矛盾（只上报；对象: `
      + `${plan.contradictions.map(report => `${report.incoming.subject}|${report.incoming.predicate}`).join("、")}）`);
  }
  if (plan.decision === "unavailable" || plan.decision === "partial") {
    console.warn(`[memory-conflict] book=${bookId} ch${chapterNumber}: 冲突判定${plan.decision === "partial" ? "部分" : "全部"}未执行`
      + `（${plan.unjudged} 条新事实按权威照常写入；原因 ${plan.decisionStopReason ?? "unknown"}）`);
  }
  return plan;
}
