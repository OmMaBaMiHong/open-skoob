import { describe, it, expect } from "vitest";
import { buildBookDataFromGraph } from "./book-data-from-graph.js";

describe("open assets reach secondary creation", () => {
  it("keeps sparse profiles, new setting types, extra fields and new outline kinds", async () => {
    const queries: string[] = [];
    const result = await buildBookDataFromGraph({
      graph: { async executeRead<T>(query: string): Promise<T[]> {
        queries.push(query);
        if (query.includes("HAS_ENTITY]->(e:Entity)")) return [{ name: "镜梦", type: "梦境规则", plotWeight: 3, bio: "只有一句话", profileExtra: '{"mirrorLaw":{"cost":"记忆"}}' }] as T[];
        if (query.includes("HAS_OUTLINE")) return [{ id: "o-1", kind: "梦境嵌套", title: "层层入梦", summary: "三层梦境互相改变", payloadJson: '{"layerRules":["梦中梦"]}' }] as T[];
        if (query.includes("type(r) AS type")) return [{ from: "镜梦", to: "读者", type: "DISCOVERED_RELATION", rawKind: "共享梦境", evidence: "后段", evidenceSummaries: ["前段", "后段"] }] as T[];
        if (query.includes("HAS_CHAPTER")) return [{ number: 1, title: "一", summary: "相遇", cardPayloadJson: '{"dreamLayer":3}' }] as T[];
        if (query.includes("HAS_CYCLE")) return [{ id: "cy1", title: "入梦", summary: "相遇", start: 1, end: 1, briefJson: '{"dreamMode":"嵌套"}' }] as T[];
        return [];
      } },
      graphId: "book", title: "镜梦", author: "作者", license: "owned",
      index: { schemaVersion: 2, bookId: "book", title: "镜梦", builtAt: "2026-09-20T00:00:00.000Z", sourceRevision: "a".repeat(64), chapters: [{ id: "c1", kind: "chapter", title: "一", summary: "", chapterNumber: 1, page: 1, sourcePath: "book.txt", startOffset: 0, endOffset: 10, contentSha256: "b".repeat(64) }] },
    });
    expect(result.agents[0]?.type).toBe("梦境规则");
    expect(result.agents[0]?.plot_weight).toBe(3);
    expect(result.agents[0]?.growth).toBeUndefined();
    expect(result.agents[0]?.mirrorLaw).toEqual({ cost: "记忆" });
    expect(result.settings[0]?.domain).toBe("梦境规则");
    expect(result.outlines[0]?.kind).toBe("梦境嵌套");
    expect(result.relations[0]).toMatchObject({ type: "共享梦境", evidence: "前段\n后段" });
    expect(result.chapterCards[0]?.dreamLayer).toBe(3);
    expect(result.cycles[0]?.reversal).toBe("");
    expect(result.style.perspective).toBe("");
    expect(result.cycles[0]?.dreamMode).toBe("嵌套");
    expect(result.outlines[0]?.layerRules).toEqual(["梦中梦"]);
    expect(queries.some(query => query.includes("coalesce(e.profile_extra,e.profile_extra_json,e.profileExtra,'{}')"))).toBe(true);
  });
});
