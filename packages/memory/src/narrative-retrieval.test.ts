import { describe, expect, it, vi } from "vitest";
import { retrieveNarrativeMemory } from "./narrative-retrieval.js";
import type { Fact } from "./narrative-memory.js";

function makeFact(overrides: Partial<Fact>): Fact {
  return {
    subject: "林策",
    predicate: "当前位置",
    object: "北岸",
    validFromChapter: 1,
    validUntilChapter: null,
    sourceChapter: 1,
    ...overrides,
  };
}

function source(facts: readonly Fact[]) {
  return { facts, hooks: [], summaries: [], volumeSummariesMarkdown: "" };
}

describe("narrative memory chapter bounds", () => {
  it("reads projected facts as of the target chapter instead of using current ledger rows", async () => {
    const active = makeFact({ object: "北岸" });
    const future = makeFact({ object: "西门", validFromChapter: 20, sourceChapter: 20 });
    const getFactsAt = vi.fn(async (subject: string, chapter: number) =>
      subject === "林策" && chapter === 5 ? [active] : [],
    );
    const selection = await retrieveNarrativeMemory({
      bookDir: "/books/test",
      chapterNumber: 5,
      goal: "林策的位置",
    }, {
      load: async () => source([]),
      openProjection: async () => ({
        getSummaries: async () => [],
        getCurrentFacts: async () => [active, future],
        getFactsAt,
        getActiveHooks: async () => [],
        close: () => undefined,
      }),
      projectionLocation: () => "memory.db",
    });

    expect(getFactsAt).toHaveBeenCalledWith("林策", 5);
    expect(selection.facts).toEqual([active]);
  });

  it("merges source facts with target-chapter history from the projection", async () => {
    const name = makeFact({ predicate: "姓名", object: "林策" });
    const futureLocation = makeFact({ predicate: "当前位置", object: "西门", validFromChapter: 20, sourceChapter: 20 });
    const pastLocation = makeFact({ predicate: "当前位置", object: "北岸", validUntilChapter: 20, sourceChapter: 1 });
    const getFactsAt = vi.fn(async (subject: string, chapter: number) =>
      subject === "林策" && chapter === 5 ? [name, pastLocation] : [],
    );
    const selection = await retrieveNarrativeMemory({
      bookDir: "/books/test",
      chapterNumber: 5,
      goal: "林策 当前的位置",
    }, {
      load: async () => source([name, futureLocation]),
      openProjection: async () => ({
        getSummaries: async () => [],
        getCurrentFacts: async () => [name, futureLocation],
        getFactsAt,
        getActiveHooks: async () => [],
        close: () => undefined,
      }),
      projectionLocation: () => "memory.db",
    });

    expect(new Set(selection.facts.map((fact) => `${fact.predicate}:${fact.object}`))).toEqual(
      new Set(["姓名:林策", "当前位置:北岸"]),
    );
  });

  it("uses projected facts only to fill predicates missing from the source", async () => {
    const sourceLocation = makeFact({ predicate: "当前位置", object: "南城" });
    const sourceRelationA = makeFact({ predicate: "关系", object: "顾青" });
    const sourceRelationB = makeFact({ predicate: "关系", object: "盟友" });
    const projectedLocation = makeFact({ predicate: "当前位置", object: "北岸" });
    const projectedSect = makeFact({ predicate: "所属门派", object: "玄门" });
    const projectedFacts = [projectedLocation, projectedSect];
    const selection = await retrieveNarrativeMemory({
      bookDir: "/books/test",
      chapterNumber: 5,
      goal: "林策的位置和关系",
      mustKeep: ["当前位置 南城", "关系 顾青 盟友", "所属门派 玄门"],
    }, {
      load: async () => source([sourceLocation, sourceRelationA, sourceRelationB]),
      openProjection: async () => ({
        getSummaries: async () => [],
        getCurrentFacts: async () => projectedFacts,
        getFactsAt: async () => projectedFacts,
        getActiveHooks: async () => [],
        close: () => undefined,
      }),
      projectionLocation: () => "memory.db",
    });

    expect(new Set(selection.facts.map((fact) => `${fact.predicate}:${fact.object}`))).toEqual(
      new Set(["当前位置:南城", "关系:顾青", "关系:盟友", "所属门派:玄门"]),
    );
  });

  it("filters loaded facts to those effective at the target chapter when projection is unavailable", async () => {
    const active = makeFact({ object: "北岸" });
    const future = makeFact({ object: "西门", validFromChapter: 20, sourceChapter: 20 });
    const expired = makeFact({ object: "旧城", validUntilChapter: 2, sourceChapter: 2 });
    const selection = await retrieveNarrativeMemory({
      bookDir: "/books/test",
      chapterNumber: 5,
      goal: "林策的位置",
    }, {
      load: async () => source([future, expired, active]),
      openProjection: async () => null,
      projectionLocation: () => "unused",
    });

    expect(selection.facts).toEqual([active]);
  });
});
