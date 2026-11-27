import { describe, expect, it, vi } from "vitest";
import { GraphBuilderService } from "./graph-builder";

function setup(rows: Array<{ name: string; matches: number }>) {
  const executeWrite = vi.fn().mockResolvedValue([]);
  const executeRead = vi.fn().mockResolvedValue(rows);
  const extract = vi.fn();
  const graph = new GraphBuilderService({ executeRead, executeWrite } as never, {} as never, { extract } as never);
  return { graph, executeRead, executeWrite, extract };
}

describe("structured creation graph projection", () => {
  it("projects supplied relations without another text extraction or new profile", async () => {
    const { graph, executeRead, executeWrite, extract } = setup([{ name: "林迟", matches: 1 }, { name: "杨间", matches: 1 }]);
    const result = await graph.projectStructuredRelations("book-graph", {
      entities: [{ name: "林迟", type: "人物" }, { name: "杨间", type: "人物" }],
      relations: [{ from: "林迟", to: "杨间", type: "同伴", evidence: "两人结伴离开。", chapters: [2] }],
    });
    expect(result).toEqual({ processed: 1, pending: [] });
    expect(extract).not.toHaveBeenCalled();
    expect(executeRead).toHaveBeenCalledWith(expect.stringContaining("graph_id: $graphId"), { graphId: "book-graph", names: ["林迟", "杨间"] });
    expect(executeWrite.mock.calls.some(([query]) => /MERGE \(n:Entity/.test(String(query)))).toBe(false);
    expect(executeWrite.mock.calls.some(([query]) => String(query).includes("MERGE (a)-[e:"))).toBe(true);
  });

  it("preserves relations with missing or ambiguous endpoints without assigning identities", async () => {
    const { graph, executeWrite, extract } = setup([{ name: "林迟", matches: 2 }]);
    const relation = { from: "林迟", to: "杨间", type: "同伴", evidence: "两人结伴离开。" };
    expect(await graph.projectStructuredRelations("book-graph", { relations: [relation] })).toEqual({ processed: 0, pending: [relation] });
    expect(executeWrite).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
  });

  it("does no graph work for an explicit empty relation list", async () => {
    const { graph, executeRead, executeWrite, extract } = setup([]);
    expect(await graph.projectStructuredRelations("book-graph", { relations: [] })).toEqual({ processed: 0, pending: [] });
    expect(executeRead).not.toHaveBeenCalled();
    expect(executeWrite).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
  });
});
