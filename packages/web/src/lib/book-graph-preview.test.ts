import { describe, expect, it } from "vitest";
import { buildBookGraphPreview } from "./book-graph-preview";
import type { AssetItem, GraphData, GraphEdge, GraphNode } from "./api";

const character = (id: string, label = id, weight = 0): GraphNode => ({ id, label, kind: "Character", weight });
const edge = (id: string, source: string, target: string, type = "MENTORS"): GraphEdge => ({ id, source, target, type });
const opening: AssetItem[] = [{ id: "worldview", name: "世界观", fields: [{ label: "主角", value: "吕阳：持有百世书。" }] }];

describe("book protagonist preview", () => {
  it("uses the explicit protagonist instead of the highest weighted character and counts distinct semantic relations", () => {
    const graph: GraphData = {
      nodes: [character("main", "吕阳", 50), character("mentor", "荡魔真人", 100), { id: "book", label: "本书", kind: "Book" }, { id: "artifact", label: "百世书", kind: "Artifact" }],
      edges: [edge("1", "mentor", "main"), edge("duplicate", "mentor", "main"), edge("2", "main", "artifact", "OWNS"), edge("3", "main", "mentor", "ALLIED_WITH"), edge("4", "book", "main", "HAS_ENTITY"), edge("5", "main", "mentor", "SAME_AS"), edge("6", "main", "main"), edge("7", "missing", "main")],
    };
    const result = buildBookGraphPreview(graph, opening)!;
    expect(result.protagonist.id).toBe("main");
    expect(result.relationCount).toBe(3);
    expect(result.neighborCount).toBe(2);
    expect(result.neighbors.map(node => node.label)).toEqual(["荡魔真人", "百世书"]);
    expect(result.edges.map(item => item.id)).toEqual(["1", "2", "3"]);
  });
  it("bounds the rendered neighborhood while retaining whole-book relation counts", () => {
    const others = Array.from({ length: 40 }, (_, i) => character(`person-${i}`));
    const result = buildBookGraphPreview({ nodes: [character("main", "吕阳"), ...others], edges: others.map(node => edge(node.id, "main", node.id)) }, opening)!;
    expect(result.neighbors).toHaveLength(8);
    expect(result.edges).toHaveLength(8);
    expect(result.neighborCount).toBe(40);
    expect(result.relationCount).toBe(40);
  });
  it("does not fabricate a protagonist when evidence is absent or belongs to a different book", () => {
    const graph = { nodes: [character("other", "另一本书主角", 100)], edges: [] };
    expect(buildBookGraphPreview(graph, [])).toBeNull();
    expect(buildBookGraphPreview(graph, opening)).toBeNull();
  });
});
