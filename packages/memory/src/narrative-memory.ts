/**
 * 时间性叙事记忆 —— 写书侧的加速索引 + 互动影游的角色档案。
 *
 * ── 存储去哪了 ──
 *
 * 原来是 node:sqlite 直开 `<bookDir>/story/memory.db` 真文件（外加 -wal/-shm
 * 两个伴生文件）。写书侧它只是**加速索引**——权威在经门面的 markdown/JSON，
 * 每章重建、空了自举回填；但互动影游侧往里写角色动机与声线，那**没有重建
 * 路径**，文件一丢数据就没了。平台化后统一进 Postgres（db/memory-store.ts，
 * 迁移 039），按路径自动分域：
 *
 *   books/<bookId>/…           → book / <bookId>
 *   interactive-films/<id>/…   → film / <id>
 *
 * ── 为什么全变成 async ──
 *
 * 原来的同步 API 是 SQLite 直读给的便利；PG 客户端只有异步。调用点本来就
 * 大多在 async 流程里（pipeline 重建、检索、会话工具），逐个补 await。
 */

import { createHash } from "node:crypto";
import { basename, isAbsolute, sep } from "node:path";
import type { NarrativeStore, MemoryDomain } from "./storage/narrative-store.js";

export interface Fact {
  readonly id?: number;
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly validFromChapter: number;
  readonly validUntilChapter: number | null;
  readonly sourceChapter: number;
}

export interface StoredSummary {
  readonly chapter: number;
  readonly title: string;
  readonly characters: string;
  readonly events: string;
  readonly stateChanges: string;
  readonly hookActivity: string;
  readonly mood: string;
  readonly chapterType: string;
}

export interface StoredHook {
  readonly hookId: string;
  readonly startChapter: number;
  readonly type: string;
  readonly status: string;
  readonly lastAdvancedChapter: number;
  readonly expectedPayoff: string;
  readonly payoffTiming?: string;
  readonly notes: string;
  // Phase 7 — hook causality / promotion metadata.
  readonly dependsOn?: ReadonlyArray<string>;
  readonly paysOffInArc?: string;
  readonly coreHook?: boolean;
  readonly halfLifeChapters?: number;
  readonly advancedCount?: number;
  // Phase 7 hotfix 2 — whether the seed has been promoted into the live ledger
  // (architect-time structural rules + consolidator-time advanced_count rule).
  // Reviewer uses this to gate critical-severity escalation.
  readonly promoted?: boolean;
}

/**
 * 绝对路径 → 记忆分域。认路径里最后一个 `books/` 或 `interactive-films/` 段，
 * 与 book-fs 门面同一套思路：调用点只管给目录，归属由路径自己说。
 * 两者都不是 → 抛错（调用方按「索引不可用」回落 markdown）。
 */
export function splitMemoryPath(bookDir: string): { domain: MemoryDomain; domainId: string } {
  if (!isAbsolute(bookDir)) {
    throw new Error(`MemoryDB: path must be absolute: ${bookDir}`);
  }
  const parts = bookDir.split(sep).filter(Boolean);
  for (let at = parts.length - 2; at >= 0; at -= 1) {
    const segment = parts[at];
    const id = parts[at + 1];
    if (!id) continue;
    if (segment === "books" || segment === "interactive-films") {
      // 域 id 带上「段之前那截根路径」的摘要：同一 id 在不同 projectRoot 下
      // （测试夹具、两个本地项目）不得共用一个记忆域；生产里同一本书的
      // bookDir 稳定，摘要在写读两侧一致，不影响按 id 取数。
      const rootPrefix = parts.slice(0, at).join("/");
      const digest = createHash("sha256").update(rootPrefix).digest("hex").slice(0, 8);
      return {
        domain: segment === "books" ? "book" : "film",
        domainId: `${id}-${digest}`,
      };
    }
  }
  // 兜底：临时目录/CLI 场景的路径不认段。用「末段 + 全路径摘要」做域 id，
  // 既能看懂又保证不同路径互不串数据。生产调用点传的都是上面两种标准形状。
  const leaf = basename(bookDir) || "memory";
  const digest = createHash("sha256").update(bookDir).digest("hex").slice(0, 8);
  return { domain: "book", domainId: `${leaf}-${digest}` };
}

export class MemoryDB {
  private readonly domain: MemoryDomain;
  private readonly domainId: string;

  /** 纯路径解析，不做任何 I/O——不会再有「打不开文件」这种构造失败。 */
  constructor(bookDir: string, private readonly store: NarrativeStore) {
    const at = splitMemoryPath(bookDir);
    this.domain = at.domain;
    this.domainId = at.domainId;
  }

  // ---------------------------------------------------------------------------
  // Facts (temporal)
  // ---------------------------------------------------------------------------

  /** Add a new fact. */
  async addFact(fact: Omit<Fact, "id">): Promise<number> {
    return this.store.insertMemoryFact(this.domain, this.domainId, {
      subject: fact.subject,
      predicate: fact.predicate,
      object: fact.object,
      validFromChapter: fact.validFromChapter,
      validUntilChapter: fact.validUntilChapter,
      sourceChapter: fact.sourceChapter,
    });
  }

  /** Invalidate a fact (set valid_until). */
  async invalidateFact(id: number, untilChapter: number): Promise<void> {
    await this.store.invalidateMemoryFact(this.domain, this.domainId, id, untilChapter);
  }

  /** Get all currently valid facts (valid_until is null). */
  async getCurrentFacts(): Promise<ReadonlyArray<Fact>> {
    return this.store.currentMemoryFacts(this.domain, this.domainId);
  }

  /** Get facts about a specific subject that are valid at a given chapter. */
  async getFactsAt(subject: string, chapter: number): Promise<ReadonlyArray<Fact>> {
    return this.store.memoryFactsAt(this.domain, this.domainId, subject, chapter);
  }

  /** Get all facts about a subject (including historical). */
  async getFactHistory(subject: string): Promise<ReadonlyArray<Fact>> {
    return this.store.memoryFactHistory(this.domain, this.domainId, subject);
  }

  /** Search facts by predicate (e.g., all "location" facts). */
  async getFactsByPredicate(predicate: string): Promise<ReadonlyArray<Fact>> {
    return this.store.memoryFactsByPredicate(this.domain, this.domainId, predicate);
  }

  /** Get facts relevant to a set of character names. */
  async getFactsForCharacters(names: ReadonlyArray<string>): Promise<ReadonlyArray<Fact>> {
    return this.store.memoryFactsForCharacters(this.domain, this.domainId, names);
  }

  /**
   * 事实增量同步落库（见 fact-sync.ts 的 planFactSync）：失效打戳 + 插入一条语句原子完成，
   * 不物理删除任何行。替代旧的 replaceCurrentFacts（删当前层再全量重插）。
   */
  async applyFactChanges(
    invalidations: ReadonlyArray<{ readonly id: number; readonly untilChapter: number }>,
    inserts: ReadonlyArray<Omit<Fact, "id">>,
  ): Promise<{ invalidated: number; inserted: number }> {
    return this.store.applyMemoryFactChanges(this.domain, this.domainId, invalidations, inserts);
  }

  /** 某章时点有效的全部事实（双时间轴）。 */
  async getAllFactsAt(chapter: number): Promise<ReadonlyArray<Fact>> {
    return this.store.memoryAllFactsAt(this.domain, this.domainId, chapter);
  }

  async resetFacts(): Promise<void> {
    await this.store.clearMemoryFacts(this.domain, this.domainId);
  }

  // ---------------------------------------------------------------------------
  // Chapter summaries
  // ---------------------------------------------------------------------------

  /** Upsert a chapter summary. */
  async upsertSummary(summary: StoredSummary): Promise<void> {
    await this.store.upsertMemorySummary(this.domain, this.domainId, summary);
  }

  async replaceSummaries(summaries: ReadonlyArray<StoredSummary>): Promise<void> {
    await this.store.clearMemorySummaries(this.domain, this.domainId);
    for (const summary of summaries) {
      await this.upsertSummary(summary);
    }
  }

  /** Get summaries for a range of chapters. */
  async getSummaries(fromChapter: number, toChapter: number): Promise<ReadonlyArray<StoredSummary>> {
    return this.store.memorySummaries(this.domain, this.domainId, fromChapter, toChapter);
  }

  /** Get summaries matching any of the given character names. */
  async getSummariesByCharacters(names: ReadonlyArray<string>): Promise<ReadonlyArray<StoredSummary>> {
    return this.store.memorySummariesByCharacters(this.domain, this.domainId, names);
  }

  /** Get total chapter count. */
  async getChapterCount(): Promise<number> {
    return this.store.memoryChapterCount(this.domain, this.domainId);
  }

  /** Get the most recent N summaries. */
  async getRecentSummaries(count: number): Promise<ReadonlyArray<StoredSummary>> {
    return this.store.recentMemorySummaries(this.domain, this.domainId, count);
  }

  // ---------------------------------------------------------------------------
  // Hooks
  // ---------------------------------------------------------------------------

  async upsertHook(hook: StoredHook): Promise<void> {
    const meta: Record<string, unknown> = {};
    if (hook.dependsOn?.length) meta.dependsOn = hook.dependsOn;
    if (hook.paysOffInArc) meta.paysOffInArc = hook.paysOffInArc;
    if (hook.coreHook !== undefined) meta.coreHook = hook.coreHook;
    if (hook.halfLifeChapters !== undefined) meta.halfLifeChapters = hook.halfLifeChapters;
    if (hook.advancedCount !== undefined) meta.advancedCount = hook.advancedCount;
    if (hook.promoted !== undefined) meta.promoted = hook.promoted;
    await this.store.upsertMemoryHook(this.domain, this.domainId, {
      hookId: hook.hookId,
      startChapter: hook.startChapter,
      type: hook.type,
      status: hook.status,
      lastAdvancedChapter: hook.lastAdvancedChapter,
      expectedPayoff: hook.expectedPayoff,
      payoffTiming: hook.payoffTiming ?? "",
      notes: hook.notes,
      meta,
    });
  }

  async replaceHooks(hooks: ReadonlyArray<StoredHook>): Promise<void> {
    await this.store.clearMemoryHooks(this.domain, this.domainId);
    for (const hook of hooks) {
      await this.upsertHook(hook);
    }
  }

  async getActiveHooks(): Promise<ReadonlyArray<StoredHook>> {
    const rows = await this.store.activeMemoryHooks(this.domain, this.domainId);
    return rows.map(row => {
      const m = (row.meta ?? {}) as Record<string, unknown>;
      return {
        hookId: row.hookId,
        startChapter: row.startChapter,
        type: row.type,
        status: row.status,
        lastAdvancedChapter: row.lastAdvancedChapter,
        expectedPayoff: row.expectedPayoff,
        payoffTiming: row.payoffTiming,
        notes: row.notes,
        ...(Array.isArray(m.dependsOn) ? { dependsOn: m.dependsOn.map(String) } : {}),
        ...(typeof m.paysOffInArc === "string" ? { paysOffInArc: m.paysOffInArc } : {}),
        ...(typeof m.coreHook === "boolean" ? { coreHook: m.coreHook } : {}),
        ...(typeof m.halfLifeChapters === "number" ? { halfLifeChapters: m.halfLifeChapters } : {}),
        ...(typeof m.advancedCount === "number" ? { advancedCount: m.advancedCount } : {}),
        ...(typeof m.promoted === "boolean" ? { promoted: m.promoted } : {}),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /** 连接由池统一管理；留着是为了调用点的 try/finally 不用改。 */
  close(): void {
    /* no-op */
  }
}

/** 检索侧调试回显用：不再是文件路径，说明数据在哪个分域。 */
export function memoryLocation(bookDir: string): string {
  const at = splitMemoryPath(bookDir);
  return `pg:memory/${at.domain}/${at.domainId}`;
}
