import { beforeEach, expect, it, vi } from "vitest";

const data = vi.hoisted(() => ({ index: vi.fn(), query: vi.fn(), graph: vi.fn() }));
vi.mock("../knowledge-graph-book-index.js", () => ({ readKnowledgeGraphBookIndex: data.index }));
vi.mock("@skoob/core/db", () => ({ queryStrict: data.query }));
import { recommendNovelReferences, createNovelReferenceRecommendationTool } from "./novel-reference-recommendations.js";

const port = { executeRead: data.graph };
const getGraph = async () => port;
function directory() {
  return {
    contentGraphs: ["complete", "partial", "writing", "unknown", "private"].map(id => ({ id, label: id })),
    readableGraphs: new Set(["complete", "partial", "writing", "unknown"]),
    catalogByGraph: new Map([
      ["complete", { slug: "complete-source", title: "同名书", ready: true, book_chapters: 13 }],
      ["partial", { slug: "partial-source", title: "同名书", ready: false, book_chapters: 100 }],
    ]),
    ownBooks: [
      { slug: "writing-book", graph_id: "writing", title: "正在写的书", status: "writing", target_chapters: 200 },
      { slug: "private-book", graph_id: "private", title: "别人的私有书", status: "completed", target_chapters: 10 },
    ],
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  data.index.mockResolvedValue(directory());
  data.graph.mockResolvedValue([
    { graphId: "complete", numbers: [1, 2, 3] },
    { graphId: "partial", numbers: [4, 2, 1, 2, { toNumber: () => 6 }] },
  ]);
  data.query.mockResolvedValue([{ book_id: "writing-book", chapters: 8, confirmed: 3 }]);
});

it("keeps partial and unknown works, reporting actual scope separately from planned or imported totals", async () => {
  const result = await recommendNovelReferences("owner", getGraph);
  expect(result.sources.map(source => source.graphId)).toEqual(["complete", "partial", "writing", "unknown"]);
  expect(result.sources[1]).toMatchObject({
    importedChapters: 100, deconstructionStatus: "not_completed", graphChapters: 4,
    graphChapterRanges: [{ from: 1, to: 2 }, { from: 4, to: 4 }, { from: 6, to: 6 }],
  });
  expect(result.sources[2]).toMatchObject({ writingStatus: "writing", writingChapters: 8, confirmedWritingChapters: 3, plannedChapters: 200 });
  expect(result.sources[3]).toMatchObject({ deconstructionStatus: "unknown", writingStatus: "unknown", graphChapters: 0, importedChapters: null });
  expect(result.sources[0]).toMatchObject({ deconstructionStatus: "completed", importedChapters: 13, graphChapters: 3 });
});

it("uses the user's shared graph directory and only queries chapter detail for readable graphs", async () => {
  await recommendNovelReferences("current-user", getGraph);
  expect(data.index).toHaveBeenCalledWith(port, "current-user");
  expect(data.graph.mock.calls[0][1]).toEqual({ graphIds: ["complete", "partial", "writing", "unknown"] });
  expect(data.query.mock.calls[0][1]).toEqual([["writing-book"]]);
  expect(data.query.mock.calls[0][0]).toContain("status<>'planned'");
});
it("ranks completed local material first while retaining partial and unknown sources",async()=>{
  const index=directory();
  index.contentGraphs.reverse();
  index.ownBooks[0]!.status="completed";
  data.index.mockResolvedValue(index);
  const result=await recommendNovelReferences("owner",getGraph);
  expect(result.sources.map(source=>source.graphId)).toEqual(["writing","complete","unknown","partial"]);
  expect(result.sources.find(source=>source.graphId==="complete")).toMatchObject({importedChapters:13,statusLabel:"库内原件已拆解验收完成"});
});

it("retains separate graph identities for equal titles and limits detail reads to search matches", async () => {
  const result = await createNovelReferenceRecommendationTool("owner", getGraph).execute("recommend", { title: "同名书" });
  expect(result.details).toMatchObject({ sources: [{ graphId: "complete" }, { graphId: "partial" }] });
  expect(data.graph.mock.calls[0][1]).toEqual({ graphIds: ["complete", "partial"] });
  expect(data.query).not.toHaveBeenCalled();
});

it("does not invent an empty result on query failure, or fetch chapters for an empty directory", async () => {
  data.index.mockRejectedValueOnce(new Error("database unavailable"));
  await expect(recommendNovelReferences("owner", getGraph)).rejects.toThrow("database unavailable");
  data.graph.mockRejectedValueOnce(new Error("graph unavailable"));
  await expect(recommendNovelReferences("owner", getGraph)).rejects.toThrow("graph unavailable");
  data.index.mockResolvedValue({ ...directory(), contentGraphs: [] });
  data.graph.mockClear(); data.query.mockClear();
  expect((await recommendNovelReferences("owner", getGraph)).sources).toEqual([]);
  expect(data.graph).not.toHaveBeenCalled(); expect(data.query).not.toHaveBeenCalled();
});

 it("shares exact reference candidates and identities with screenplay discovery without reading source bodies", async () => {
  const reference = await recommendNovelReferences("owner", getGraph);
  const screenplay = await createNovelReferenceRecommendationTool("owner", getGraph).execute("screenplay", {purpose:"screenplay"});
  expect(screenplay.details).toMatchObject({purpose:"screenplay", sources:reference.sources});
  expect(reference.sources[0]).toMatchObject({kind:"source",id:"complete-source",graphId:"complete"});
  expect(reference.sources[2]).toMatchObject({kind:"book",id:"writing-book",graphId:"writing"});
  expect(reference.sources[3]).toMatchObject({kind:"graph",id:"unknown",graphId:"unknown"});
  data.graph.mock.calls.forEach(([query])=>expect(query).toContain("HAS_CHAPTER"));
});
