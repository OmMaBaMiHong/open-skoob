import { describe, expect, it } from "vitest";
import { evaluateMemoryCase, factKey } from "./anchor-recall.js";
import type { MemorySelection } from "./narrative-retrieval.js";
import type { MemoryReadItem } from "./contracts.js";

const selection: MemorySelection = {
  summaries: [{ chapter: 2, title: "账本疑云", characters: "林晚", events: "", stateChanges: "", hookActivity: "", mood: "", chapterType: "" }],
  hooks: [{ hookId: "h1", startChapter: 2, type: "悬念", status: "open", lastAdvancedChapter: 3, expectedPayoff: "", payoffTiming: null, notes: "" }],
  activeHooks: [],
  recyclableHooks: [],
  facts: [{ subject: "林晚", predicate: "主角状态", object: "重伤", validFromChapter: 3, validUntilChapter: null, sourceChapter: 3 }],
  volumeSummaries: [],
};
const derived: MemoryReadItem[] = [
  { logicalKey: "ledger-gap", revisionId: "r1", kind: "note", brief: "账本缺页", contentHash: "0".repeat(64), evidence: [], evidenceCount: 1, evidenceNextOffset: null },
];

describe("evaluateMemoryCase", () => {
  it("全命中 hitRate=1", () => {
    const report = evaluateMemoryCase({
      id: "c1", bookDir: "/books/b", chapterNumber: 4, goal: "g",
      expect: { factKeys: [factKey({ subject: "林晚", predicate: "主角状态" })], hookIds: ["h1"], summaryChapters: [2], derivedLogicalKeys: ["ledger-gap"] },
    }, selection, derived);
    expect(report.hitRate).toBe(1);
    expect(report.missed).toEqual([]);
  });

  it("部分命中列出缺失项", () => {
    const report = evaluateMemoryCase({
      id: "c2", bookDir: "/books/b", chapterNumber: 4, goal: "g",
      expect: { factKeys: [factKey({ subject: "林晚", predicate: "主角状态" }), "沈青\0位置"], derivedLogicalKeys: ["ledger-gap", "missing-key"] },
    }, selection, derived);
    expect(report.expected).toBe(4);
    expect(report.hit).toBe(2);
    expect(report.missed).toEqual(["fact:沈青\0位置", "derived:missing-key"]);
  });
});
