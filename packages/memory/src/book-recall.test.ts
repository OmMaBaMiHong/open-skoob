import { describe, expect, it } from "vitest";
import { recallBookMemory } from "./book-recall.js";
import type { MemoryIndexSearchPort } from "./native/search.js";
import type { MemoryDecisionPort } from "./decisions/port.js";
import { MEMORY_DECISION_DEFAULTS } from "./decisions/config.js";
import type { MemoryReadItem, MemoryReadSearchResult, MemoryReadSnapshot, MemoryScope, SourceEvidence } from "./contracts.js";

const scope: MemoryScope = { ownerId: "u1", domain: "book", domainId: "b1", branchKey: "main" };

function item(revisionId: string, logicalKey: string, brief: string, kind: MemoryReadItem["kind"] = "note"): MemoryReadItem {
  return { logicalKey, revisionId, kind, brief, contentHash: "0".repeat(64), evidence: [], evidenceCount: 1, evidenceNextOffset: null };
}

function makeSnapshot(entries: number): MemoryReadSnapshot {
  return {
    schemaVersion: 1,
    scope,
    sources: [{ type: "source", sourceRef: "book-file:chapters/1", revisionId: "r-src", contentHash: "0".repeat(64) }],
    entries: Array.from({ length: entries }, (_, index) => ({
      logicalKey: `k${index}`, revisionId: `r${index}`, contentHash: "0".repeat(64),
    })),
    digest: "0".repeat(64),
  };
}

interface StoreHarness {
  store: Record<string, unknown>;
  pgQueries: string[];
}

function makeStore(pgResult: MemoryReadItem[]): StoreHarness {
  const pgQueries: string[] = [];
  const snapshot = makeSnapshot(3);
  const searchRead = async (_snap: unknown, query: string): Promise<MemoryReadSearchResult> => {
    pgQueries.push(query);
    return { snapshotDigest: snapshot.digest, items: pgResult, nextOffset: null };
  };
  const store = {
    async listSources(): Promise<MemorySource[]> {
      return [{ sourceRef: "book-file:chapters/1", revisionId: "r-src", contentHash: "0".repeat(64), contentRef: "c", deleted: false }];
    },
    async freezeRead(): Promise<MemoryReadSnapshot> { return snapshot; },
    async assertReadSnapshot(): Promise<void> {},
    async listReadProjections() {
      return { collectionKey: "skoob-memory-x", projections: snapshot.entries.map(entry => ({
        revisionId: entry.revisionId, digest: "d", chunkIds: [`c-${entry.revisionId}`],
      })) };
    },
    async requestReadReindex(): Promise<void> {},
    searchRead,
    async rankedRead(_snap: unknown, revisions: readonly string[]): Promise<MemoryReadSearchResult> {
      return { snapshotDigest: snapshot.digest, items: revisions.map(id => item(id, `key-${id}`, `brief ${id}`)), nextOffset: null };
    },
  };
  return { store, pgQueries };
}

import type { MemorySource } from "./contracts.js";

function hybridPort(ordered: string[]): MemoryIndexSearchPort {
  return {
    async search(_collectionKey: string, chunkIds: string[]): Promise<string[]> {
      // 返回的是 chunk id（c-<revisionId>），按「相关性序」
      return ordered.map(id => `c-${id}`).filter(id => chunkIds.includes(id));
    },
  };
}

function decisionPort(outcome: { probabilities: Record<string, number> } | null, calls: string[] = []): MemoryDecisionPort {
  return {
    async evaluate(operation: string) {
      calls.push(operation);
      if (!outcome) return null;
      return { ...outcome, model: "test" };
    },
  };
}

const request = { chapterNumber: 5, goal: "林晚调查账本 查出亏空", outlineNode: undefined, mustKeep: [] as readonly string[] };

describe("recallBookMemory", () => {
  it("无索引时走 PG 关键词路径（前 3 个查询词各查一次）", async () => {
    const { store, pgQueries } = makeStore([item("r1", "账本亏空", "第三章 账本缺页")]);
    const items = await recallBookMemory(store as never, scope, request);
    expect(pgQueries.length).toBe(3);
    expect(items).toHaveLength(1);
  });

  it("索引就绪时混合检索优先，主查询为 goal+outline 原文", async () => {
    const { store, pgQueries } = makeStore([]);
    const port = hybridPort(["r2", "r1"]);
    const items = await recallBookMemory(store as never, scope, request, { index: port });
    expect(items.map(entry => entry.revisionId)).toEqual(["r2", "r1"]);
    expect(pgQueries).toHaveLength(0);
  });

  it("混合检索零命中时回退 PG 路径", async () => {
    const { store, pgQueries } = makeStore([item("r1", "账本", "账本记录")]);
    const port = hybridPort([]);
    const items = await recallBookMemory(store as never, scope, request, { index: port });
    expect(items).toHaveLength(1);
    expect(pgQueries.length).toBeGreaterThan(0);
  });

  it("再评估判「继续」时执行第二轮（trace 可观测）", async () => {
    const { store, pgQueries } = makeStore([item("r1", "账本亏空", "第三章 账本缺页")]);
    const port = hybridPort([]);
    const calls: string[] = [];
    const decisions = decisionPort({
      probabilities: { evidence_sufficient: 0.3, missing_evidence: 0.9, contradiction: 0.1, continue_useful: 0.9 },
    }, calls);
    const trace: { rounds?: number; reassess?: { action: string } } = { rounds: 0 };
    const items = await recallBookMemory(store as never, scope, request, { index: port, decisionPort: decisions, trace: trace as never });
    expect(calls).toEqual(["recall_reassess"]);
    expect(trace.reassess?.action).toBe("continue");
    expect(trace.rounds).toBe(2);
    expect(items).toHaveLength(1);
    expect(pgQueries.length).toBe(3);
  });

  it("决策口不可用时保持单轮（现状行为）", async () => {
    const { store, pgQueries } = makeStore([item("r1", "账本亏空", "第三章 账本缺页")]);
    const calls: string[] = [];
    const trace: { rounds?: number; reassess?: { action: string } } = { rounds: 0 };
    const items = await recallBookMemory(store as never, scope, request, {
      index: hybridPort([]), decisionPort: decisionPort(null, calls), trace: trace as never });
    expect(calls).toEqual(["recall_reassess"]);
    expect(trace.reassess?.action).toBe("unavailable");
    expect(trace.rounds).toBe(1);
    expect(pgQueries.length).toBe(3);
    expect(items).toHaveLength(1);
  });

  it("未来章节的源被排除（防剧透）", async () => {
    const harness = makeStore([]);
    const sources: MemorySource[] = [
      { sourceRef: "book-file:chapters/3", revisionId: "r3", contentHash: "0".repeat(64), contentRef: "c", deleted: false },
      { sourceRef: "book-file:chapters/9", revisionId: "r9", contentHash: "0".repeat(64), contentRef: "c", deleted: false },
    ];
    (harness.store as { listSources: unknown }).listSources = async () => sources;
    const grants: SourceEvidence[] = [];
    const snapshot1 = makeSnapshot(3);
    (harness.store as { freezeRead: unknown }).freezeRead = async (_scope: unknown, granted: readonly SourceEvidence[]) => {
      grants.push(...granted);
      return snapshot1;
    };
    await recallBookMemory(harness.store as never, scope, request);
    expect(grants.map(ground => ground.sourceRef)).toEqual(["book-file:chapters/3"]);
  });

  it("追加轮为新召回预留名额：首轮满 6 条时第二轮结果仍能进 top-N；判停对象是最终 top-N", async () => {
    const snapshot = makeSnapshot(12);
    const first = ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"];
    const harness = makeStore([]);
    (harness.store as { freezeRead: unknown }).freezeRead = async () => snapshot;
    (harness.store as { listReadProjections: unknown }).listReadProjections = async () => ({
      collectionKey: "k", projections: snapshot.entries.map(entry => ({ revisionId: entry.revisionId, digest: "d", chunkIds: [`c-${entry.revisionId}`] })),
    });
    let queryIndex = 0;
    const port: MemoryIndexSearchPort = {
      async search() {
        queryIndex += 1;
        return (queryIndex === 1 ? first : ["r10", "r0", "r11"]).map(id => `c-${id}`);
      },
    };
    const evidenceSeen: string[][] = [];
    const decisions: MemoryDecisionPort = {
      async evaluate(_op, state, _questions, options) {
        evidenceSeen.push((state as { evidence: string[] }).evidence);
        expect(options?.actorUserId).toBe("u1");
        return { model: "t", probabilities: { evidence_sufficient: 0.3, missing_evidence: 0.9, contradiction: 0.1, continue_useful: 0.9 } };
      },
    };
    const trace: { rounds: number; decisionCalls?: number; stopReason?: string } = { rounds: 0 };
    const items = await recallBookMemory(harness.store as never, scope, request, { index: port, decisionPort: decisions, trace: trace as never });
    expect(evidenceSeen).toHaveLength(1);
    expect(evidenceSeen[0]).toHaveLength(6);
    expect(items.map(entry => entry.revisionId)).toEqual(["r0", "r1", "r2", "r3", "r10", "r11"]);
    expect(trace.rounds).toBe(2);
    expect(trace.stopReason).toBe("stop_round_limit");
  });

  it("maxRecallRounds 真正生效（3 轮 = 2 次判停）", async () => {
    const harness = makeStore([]);
    let n = 0;
    const port: MemoryIndexSearchPort = { async search() { n += 1; return [`c-r${n % 3}`]; } };
    const calls: string[] = [];
    const decisions = decisionPort({
      probabilities: { evidence_sufficient: 0.3, missing_evidence: 0.9, contradiction: 0.1, continue_useful: 0.9 },
    }, calls);
    const trace: { rounds: number } = { rounds: 0 };
    await recallBookMemory(harness.store as never, scope, { ...request, goal: "林晚调查账本 查出亏空 沈青追查 北门守军 城南旧宅" },
      { index: port, decisionPort: decisions, trace: trace as never,
        config: { ...MEMORY_DECISION_DEFAULTS, maxRecallRounds: 3, recallMaxDecisionCalls: 5 } });
    expect(calls).toHaveLength(2);
    expect(trace.rounds).toBe(3);
  });

  it("索引未就绪（pending）时不拿整句 goal 去 PG 空跑，直接走分词路径", async () => {
    const harness = makeStore([item("r1", "账本", "账本记录")]);
    (harness.store as { listReadProjections: unknown }).listReadProjections = async () => ({ collectionKey: "k", projections: [] });
    await recallBookMemory(harness.store as never, scope, request, { index: hybridPort(["r1"]) });
    expect(harness.pgQueries).not.toContain(request.goal);
    expect(harness.pgQueries.length).toBe(3);
  });
});
