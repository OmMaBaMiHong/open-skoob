import { expect, it, vi } from "vitest";
import { extractAndStoreRealmLadder } from "./realm-ladder-extract.js";
import type { GraphWritePort } from "./deconstruction-masters.js";

it.each([
  { prior: "旧全书天梯", numbers: undefined, update: false },
  { prior: "旧全书天梯", numbers: [1, 2, 3, 4], update: false },
  { prior: "旧本范围天梯", numbers: [1, 2, 3], update: true },
  { prior: "旧较小范围天梯", numbers: [1, 2], update: true },
  { prior: "", numbers: undefined, update: true },
])("preserves a larger/unknown realm ladder and reuses stable scope output: %j", async ({ prior, numbers, update }) => {
  const writes: Array<{ cypher: string; params: Record<string, unknown> }> = [];
  const graph: GraphWritePort = {
    executeRead: async <T,>(cypher: string) => (cypher.includes("AS powerSystem")
      ? [{ realmJson: prior, realmChapterNumbers: numbers, realmSourceRevision: "rev1" }] : []) as T[],
    executeWrite: async (cypher, params = {}) => { writes.push({ cypher, params }); return null; },
  };
  const result = { ladders: [{ role: "main", name: "本范围天梯", tiers: [{ name: "第一阶" }] }] } as never;
  const analyze = vi.fn(async () => result);
  const scope = { key: "scope-stable", sourceRevision: "rev1", chapterNumbers: [1, 2, 3], entityNames: [] };
  await extractAndStoreRealmLadder(graph, "book", [], analyze, scope);
  await extractAndStoreRealmLadder(graph, "book", [], analyze, scope);
  expect(writes.some(write => write.cypher.includes("SET g.realm_ladder ="))).toBe(update);
  const outlines = writes.filter(write => write.cypher.includes("MERGE (o:Outline"));
  expect(outlines).toHaveLength(2);
  expect(outlines.map(write => write.params.id)).toEqual(["scope-stable:realm-ladder", "scope-stable:realm-ladder"]);
  expect(JSON.parse(String(outlines[0]?.params.json))).toEqual(result);
});
