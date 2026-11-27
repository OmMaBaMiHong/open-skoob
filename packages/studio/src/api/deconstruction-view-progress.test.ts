import { beforeEach, expect, it, vi } from "vitest";
import { readDeconstructionDetail } from "./deconstruction-view.js";

const mocks = vi.hoisted(() => ({ state: vi.fn(), facts: vi.fn() }));
vi.mock("@skoob/core/db", async importOriginal => ({ ...await importOriginal<typeof import("@skoob/core/db")>(), readDeconstructionState: mocks.state }));
vi.mock("./deconstruction-audit.js", () => ({ collectDeconstructionFacts: mocks.facts }));
vi.mock("./deconstruction-record.js", () => ({ findPublishedSkillId: async () => undefined }));

beforeEach(() => {
  mocks.state.mockResolvedValue({ slug: "book", title: "测试书", stage: "failed", failedStage: "chaptering",
    bookChapters: 988, stageDone: 456, stageTotal: 988, scopeChapters: 456, hasCompleted: false });
  mocks.facts.mockResolvedValue({ indexChapters: 988, chapterNodesWithSummary: 456, chaptersUnanalyzable: 0 });
});

it.each([988, 500])("checks the requested %i chapters, not the 456 saved chapters", async total => {
  mocks.state.mockResolvedValue({ slug: "book", title: "测试书", stage: "failed", failedStage: "chaptering",
    bookChapters: 988, stageDone: 456, stageTotal: total, scopeChapters: 456, hasCompleted: false });
  const result = await readDeconstructionDetail({ slug: "book", root: "/unused", sourceRevision: "rev",
    indexChapters: 988, indexVolumes: 1, volumesDeclared: false, graph: { executeRead: async () => [] } });
  const gate = result?.masters.find(master => master.id === "chronicler")?.gates.find(gate => gate.id === "chapter-cards-complete");
  expect(gate).toMatchObject({ ok: false, expected: `${total} 章已处理`, actual: "456 章有摘要" });
});

it.each([true, false])("checks the 86 stored entities while retaining extractionStored=%s", async extractionStored => {
  mocks.state.mockResolvedValue({ slug: "book", title: "测试书", stage: "profiling",
    bookChapters: 988, stageDone: 86, stageTotal: 86, scopeChapters: 30, hasCompleted: false });
  mocks.facts.mockResolvedValue({ indexChapters: 988, entityNodes: 86, extractedEntities: 0,
    mergedAliases: 4, extractionStored });
  const result = await readDeconstructionDetail({ slug: "book", root: "/unused", sourceRevision: "rev",
    indexChapters: 988, indexVolumes: 1, volumesDeclared: false, graph: { executeRead: async () => [] } });
  const gate = result?.masters.find(master => master.id === "loremaster")?.gates.find(gate => gate.id === "entities-extracted");
  expect(gate).toMatchObject({ ok: extractionStored, expected: "86 个 Entity", actual: "落库 86 个（另有 4 个别名已归并）" });
});

it("compares surviving graph entities with the independently saved roster count", async () => {
  mocks.state.mockResolvedValue({ slug: "book", title: "测试书", stage: "profiling", agentCount: 86,
    bookChapters: 988, stageDone: 86, stageTotal: 86, scopeChapters: 30, hasCompleted: false });
  mocks.facts.mockResolvedValue({ indexChapters: 988, entityNodes: 24, extractedEntities: 0, mergedAliases: 0, extractionStored: true });
  const result = await readDeconstructionDetail({ slug: "book", root: "/unused", sourceRevision: "rev",
    indexChapters: 988, indexVolumes: 1, volumesDeclared: false, graph: { executeRead: async () => [] } });
  expect(result?.masters.find(master => master.id === "loremaster")?.gates.find(gate => gate.id === "entities-extracted"))
    .toMatchObject({ ok: false, expected: "86 个 Entity", actual: "落库 24 个（另有 0 个别名已归并）" });
});
