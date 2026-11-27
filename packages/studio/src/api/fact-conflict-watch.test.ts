import { describe, expect, it, vi } from "vitest";
import { createFactSuppressionLedger, createKeyedSerializer, syncFactsFromAuthority, type FactSyncDb } from "./fact-conflict-watch.js";
import type { Fact } from "@skoob/core";
import type { DecisionQuestion, MemoryDecisionPort } from "@skoob/memory/decisions";

const fact = (id: number | undefined, predicate: string, object: string, chapter: number): Fact => ({
  ...(id === undefined ? {} : { id }), subject: "林晚", predicate, object,
  validFromChapter: chapter, validUntilChapter: null, sourceChapter: chapter,
});

/** 内存版投影：模拟 memory_fact 的打戳/插入语义（不删行）。 */
function memoryDb(initial: Fact[]): FactSyncDb & { rows: Fact[] } {
  const rows = [...initial];
  let nextId = 1000;
  return {
    rows,
    async getCurrentFacts() { return rows.filter(row => row.validUntilChapter === null); },
    async applyFactChanges(invalidations, inserts) {
      let invalidated = 0;
      for (const change of invalidations) {
        const index = rows.findIndex(row => row.id === change.id && row.validUntilChapter === null);
        if (index >= 0) { rows[index] = { ...rows[index]!, validUntilChapter: change.untilChapter }; invalidated += 1; }
      }
      for (const insert of inserts) rows.push({ ...insert, id: nextId++ });
      return { invalidated, inserted: inserts.length };
    },
  };
}

function port(answer: (id: string) => number, actors: (string | null | undefined)[] = []): MemoryDecisionPort {
  return {
    async evaluate(_op, _state, questions: readonly DecisionQuestion[], options) {
      actors.push(options?.actorUserId);
      return { model: "t", probabilities: Object.fromEntries(questions.map(q => [q.id, answer(q.id)])) };
    },
  };
}

describe("syncFactsFromAuthority", () => {
  it("改值：旧行打 validUntil 戳保留历史（不删），新值插入", async () => {
    const db = memoryDb([fact(1, "伤势", "重伤未愈", 3)]);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await syncFactsFromAuthority({ bookId: "b", chapterNumber: 10, db, incoming: [fact(undefined, "伤势", "痊愈", 10)], decisionPort: null });
    log.mockRestore();
    expect(db.rows).toHaveLength(2);
    expect(db.rows.find(row => row.id === 1)?.validUntilChapter).toBe(10);
    expect((await db.getCurrentFacts()).map(row => row.object)).toEqual(["痊愈"]);
  });

  it("冗余判定跳过写入，并在后续同步中保持 NOOP（不再调用决策）", async () => {
    const db = memoryDb([fact(1, "身份", "账房先生", 3)]);
    const ledger = createFactSuppressionLedger();
    const actors: (string | null | undefined)[] = [];
    const decisions = port(id => id.endsWith("redundant") ? 0.95 : 0.05, actors);
    const incoming = [fact(undefined, "身份", "账房先生", 3), fact(undefined, "职务", "账房", 10)];
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const first = await syncFactsFromAuthority({ bookId: "b", chapterNumber: 10, db, incoming, decisionPort: decisions, actorUserId: "owner-1", ledger });
    const second = await syncFactsFromAuthority({ bookId: "b", chapterNumber: 11, db, incoming, decisionPort: decisions, actorUserId: "owner-1", ledger });
    log.mockRestore();
    expect(first.skippedRedundant).toHaveLength(1);
    expect(second.decisionCalls).toBe(0);
    expect(actors).toEqual(["owner-1"]);
    expect(db.rows).toHaveLength(1);
  });

  it("决策不可用时显式告警，按权威照常写入", async () => {
    const db = memoryDb([fact(1, "身份", "账房先生", 3)]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const plan = await syncFactsFromAuthority({
      bookId: "b", chapterNumber: 10, db,
      incoming: [fact(undefined, "身份", "账房先生", 3), fact(undefined, "职务", "账房", 10)],
      decisionPort: { async evaluate() { return null; } },
    });
    expect(plan.decision).toBe("unavailable");
    expect(warn.mock.calls.some(call => String(call[0]).includes("未执行"))).toBe(true);
    warn.mockRestore();
    log.mockRestore();
    expect(db.rows).toHaveLength(2);
  });
});

describe("createKeyedSerializer", () => {
  it("同一本书按提交顺序串行，不同书并行；失败不阻断后续任务", async () => {
    const serializer = createKeyedSerializer();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const a1 = serializer.run("a", async () => { await gate; order.push("a1"); });
    const a2 = serializer.run("a", async () => { order.push("a2"); throw new Error("boom"); });
    const a3 = serializer.run("a", async () => { order.push("a3"); });
    const b1 = serializer.run("b", async () => { order.push("b1"); });
    await b1;
    expect(order).toEqual(["b1"]);
    release();
    await a1;
    await expect(a2).rejects.toThrow("boom");
    await a3;
    expect(order).toEqual(["b1", "a1", "a2", "a3"]);
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(serializer.size).toBe(0);
  });
});
