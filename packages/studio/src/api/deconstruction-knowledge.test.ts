import { describe, expect, it } from "vitest";
import { knowledgeRows, withWritingKnowledge, chapterKnowledge, outlineKnowledge, profileKnowledge, openingKnowledge } from "./deconstruction-knowledge.js";
import { readAssetPage, listAssetCategories } from "./deconstruction-view.js";

describe("deconstruction writing knowledge", () => {
  it.each([
    ["climax", "none", "无爽点"], ["climax", "small", "小爽点"],
    ["rhythm", "escalation", "升级"], ["setting-type", "Resource", "资源"],
    ["setting-type", "Creature", "生灵"], ["setting-type", "Location", "地点"],
    ["setting-type", "Artifact", "器物"], ["setting-type", "Character", "角色"],
  ])("persists bilingual labels for existing %s/%s codes", (dimension, label, zh) => {
    const [row] = knowledgeRows("book", "rev", [{ dimension, label, slot: "chapter:1", evidence: "原始证据" }]);
    expect(row).toMatchObject({ label, labelCode: label, labelZh: zh, evidence: "原始证据" });
    expect(row!.labelEn).toBeTruthy();
  });
  it("passes arbitrary new bilingual types and properties from extraction to storage and reading", async () => {
    const displayLabels = [
      { dimension: "setting-type", code: "DreamEcho", zh: "梦境回声", en: "Dream echo" },
      { dimension: "asset-field", code: "resonanceTrail", zh: "共鸣轨迹", en: "Resonance trail" },
    ];
    const rows = knowledgeRows("book", "rev", chapterKnowledge({ chapterNumber: 1,
      summary: "回声留在梦里", hooks: [], hookType: "", rhythmPosition: "", climaxLevel: "",
      appearances: [{ name: "回声", type: "DreamEcho" }], resonanceTrail: "持续三章", displayLabels } as never));
    expect(rows.find(row => row.label === "DreamEcho")).toMatchObject({ labelZh: "梦境回声", labelEn: "Dream echo" });
    expect(rows.find(row => row.label === "resonanceTrail")).toMatchObject({ labelZh: "共鸣轨迹", labelEn: "Resonance trail" });
    expect(rows.some(row => row.label === "displayLabels")).toBe(false);
  });
  it("falls back without writes for old rows and does not reject malformed optional metadata", async () => {
    expect(() => knowledgeRows("book", "rev", [{ dimension: "setting-type", label: "NewType", slot: "chapter:1",
      evidence: "证据", displayLabels: [null, 1, { code: "NewType", zh: {} }] }])).not.toThrow();
  });
  const observation = { dimension: "hook", label: "设定钩子", slot: "opening-hook", chapter: 1, evidence: "祖辈算力决定修炼上限" };
  it("reuses a classification across books while keeping source observations separate", () => {
    const [a] = knowledgeRows("book-a", "rev-1", [observation]);
    const [b] = knowledgeRows("book-b", "rev-1", [{ ...observation, evidence: "献出寿命才能修炼" }]);
    expect(a!.conceptId).toBe(b!.conceptId);
    expect(a!.id).not.toBe(b!.id);
    expect(a!.evidence).toBe(observation.evidence);
    expect(b!.evidence).toBe("献出寿命才能修炼");
  });
  it("is idempotent, keeps revisions separate, and does not merge vaguely similar labels", () => {
    const [a] = knowledgeRows("book", "rev-1", [observation]);
    expect(knowledgeRows("book", "rev-1", [observation, observation])).toHaveLength(1);
    expect(knowledgeRows("book", "rev-2", [observation])[0]!.id).not.toBe(a!.id);
    expect(knowledgeRows("book", "rev-1", [{ ...observation, label: "设定悬念" }])[0]!.conceptId).not.toBe(a!.conceptId);
    expect(knowledgeRows("book", "rev-1", [{ ...observation, dimension: "setting" }])[0]!.conceptId).not.toBe(a!.conceptId);
  });
  it("normalizes formatting only and preserves the original label", () => {
    const [a] = knowledgeRows("book", "rev", [{ ...observation, label: " ＡＩ  叙事 " }]);
    const [b] = knowledgeRows("book", "rev", [{ ...observation, label: "ai 叙事" }]);
    expect(a!.conceptId).toBe(b!.conceptId);
    expect(a!.label).toBe("ＡＩ  叙事");
    expect(knowledgeRows("book", "rev", [{ ...observation, label: "无" }])).toEqual([]);
  });
  it("persists the source asset and its classified evidence in one transaction", () => {
    const query = withWritingKnowledge("MERGE (g:Graph {graph_id:$graphId}) SET g.genre=$genre");
    expect(query).toContain("CALL {");
    expect(query).toContain("MERGE (concept:WritingConcept {id: item.conceptId})");
    expect(query).toContain("MERGE (g)-[:HAS_WRITING_OBSERVATION]->(observation)");
    expect(query).toContain("observation.source_revision = $sourceRevision");
    expect(query).toContain("ON CREATE SET concept.dimension");
    expect(query).not.toContain("SET concept.evidence");
  });
  it("写法库是按维度的汇总表：次数、占比、首见章、例子；只查本书当前版本", async () => {
    const seen: string[] = [];
    const graph = { executeRead: async (query: string, params: any) => {
      seen.push(query);
      expect(params.graphId).toBe("book-a");
      if (query.includes("o.dimension IN $dims")) return [
        { d: "hook", l: "设定钩子", n: 3, first: 3, example: "原书设定用法" },
        { d: "hook", l: "悬念式", n: 1, first: 9, example: "谁在门外" },
        { d: "hook", l: "无", n: 5, first: 1, example: "" },
        { d: "climax", l: "小爽点", n: 2, first: 4, example: "当众打脸" },
      ];
      if (query.includes("signature-line")) return [{ evidence: "斗之力，三段！", label: "规则外显", chapter: 1 }];
      if (query.includes("type(r) AS type")) return [{ type: "MENTORS", n: 2, raws: [["师父"], ["师尊", "师父"]] }];
      if (query.includes("g.style")) return [{ style: JSON.stringify({ perspective: "第三人称" }) }];
      return [];
    } };
    const page = await readAssetPage(graph as never, "book-a", "writing-knowledge");
    expect(page.items.map(i => i.name)).toEqual(["文风画像", "章末钩子", "爽点量级", "关键句", "关系模式"]);
    const hooks = page.items.find(i => i.id === "hook")!;
    expect(hooks.table!.rows[0]).toEqual(["设定钩子", "3", "75%", "第 3 章", "原书设定用法"]);
    // 「无」不是一种写法，不进分布
    expect(hooks.table!.rows.some(r => r[0] === "无")).toBe(false);
    expect(page.items.find(i => i.id === "relations")!.table!.rows[0]).toEqual(["师徒", "2", "师父、师尊"]);
    expect(seen.filter(q => q.includes("WritingObservation")).every(q => q.includes("graph_id:$graphId") && q.includes("o.source_revision = g.writing_source_revision"))).toBe(true);
  });
});


describe("open asset observations", () => {
  it("keeps different discoveries at the same position instead of overwriting", () => {
    const base = { dimension: "新文风", label: "叠叙", slot: "chapter:1", stage: "chaptering" };
    const rows = knowledgeRows("book", "rev", [
      { ...base, evidence: "前半章用法", payload: { mechanism: "第一种" } },
      { ...base, evidence: "后半章用法", payload: { mechanism: "第二种" } },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.conceptId).toBe(rows[1]!.conceptId);
    expect(rows[0]!.payloadJson).toContain("第一种");
    expect(rows[0]!.stage).toBe("chaptering");
  });
  it("registers new outline kinds and preserves the entire conclusion", () => {
    const result = outlineKnowledge([{ id: "new", kind: "群像交织", title: "两组叙事", summary: "完整结论", newField: { thread: "支线" } }]);
    expect(result).toContainEqual(expect.objectContaining({ dimension: "outline-kind", label: "群像交织", stage: "outlining", payload: expect.objectContaining({ newField: { thread: "支线" } }) }));
  });
  it("registers unknown chapter and profile properties", () => {
    const chapter = chapterKnowledge({ chapterNumber: 2, hooks: [], appearances: [], summary: "内容", hookType: "无", rhythmPosition: "日常过渡", climaxLevel: "余韵", newTechnique: { name: "回声" } } as never);
    expect(chapter).toContainEqual(expect.objectContaining({ dimension: "climax", label: "余韵" }));
    expect(chapter).toContainEqual(expect.objectContaining({ dimension: "asset-field", label: "newTechnique", payload: { name: "回声" } }));
    const profile = profileKnowledge({ name: "路人", type: "回声实体", bio: "一句话", growth: "", resonance: "余音" }, "entity-1");
    expect(profile).toContainEqual(expect.objectContaining({ dimension: "entity-kind", label: "回声实体" }));
    expect(profile).toContainEqual(expect.objectContaining({ dimension: "asset-field", label: "resonance", payload: "余音" }));
  });
});

it("exposes new entity types and complete observation payloads", async()=>{
 const graph={executeRead:async(q:string)=> q.includes("AS type, count(e)") ? [{type:"回声生命",n:2}] : q.includes("RETURN count(o)") ? [{n:1}] : q.includes("concept.id AS conceptId") ? [{id:"o",label:"新设定",dimension:"setting",evidence:"摘要",payload:JSON.stringify({mechanism:"完整细节"}),stage:"chaptering"}] : [{n:0}]};
 const categories=await listAssetCategories(graph as never,"book");
 expect(categories).toContainEqual(expect.objectContaining({kind:"entity:回声生命",count:2}));
 // 拆书内部记账（完整资产载荷、asset-field）不出现在写法库里
 const page=await readAssetPage(graph as never,"book","writing-knowledge");
 expect(JSON.stringify(page)).not.toContain("完整细节");
});
