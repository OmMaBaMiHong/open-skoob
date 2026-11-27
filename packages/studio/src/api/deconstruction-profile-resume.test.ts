import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { loremasterHandler, type MasterHandlerDeps, type AgentProfile } from "./deconstruction-masters.js";
import type { MasterContext } from "@skoob/core";

const card = (name:string): AgentProfile => ({name,tier:"minor",type:"supporting",persona:"谨慎",appearance:"黑衣",bio:"经历",goal:"生存",conflict:"追杀",abilities:"推理",relationships:"伙伴",plotWeight:40});
function fixture(names:string[], ready:string[]=[]) {
  const rows=names.map(name=>({name,type:"Character",count:4,first:1,summaries:["剧情"],profile:ready.includes(name)?{...card(name),plot_weight:90,profile_input_hash:createHash("sha256").update(JSON.stringify(["rev",["剧情"],4])).digest("hex")} : {plot_weight:90}}));
  const writes:string[]=[];
  const sync=vi.fn(async()=>undefined);
  const generate=vi.fn(async({entities,onResult}:any)=>{
    const profiles=[];
    for(const e of entities){const profile=card(e.name);profiles.push(profile);await onResult?.(profile,{tokens:1,costUsd:0});}
    return {profiles,usage:{tokens:profiles.length,costUsd:0}};
  });
  const deps={graphId:"b",sourceRevision:"rev",resumeProfiling:true,
    graph:{executeRead:async(q:string)=>q.includes("count(c) AS count")?rows:[],executeWrite:async(q:string,p:any)=>{writes.push(q);if(q.includes("e.profiled_at")){const row=rows.find(r=>r.name===p.name);if(row) row.profile={...card(p.name),plot_weight:p.plotWeight,profile_input_hash:p.inputHash};}}},
    loadAssets:vi.fn(async()=>{throw new Error("续接档案不应重新抽取实体关系");}),
    analyzer:{agentProfiles:generate},syncExpertTeam:sync,
  } as unknown as MasterHandlerDeps;
  const ctx={slug:"b",report:vi.fn(async()=>{}),reportUsage:vi.fn(async()=>{}),enterStage:vi.fn(async()=>{}),shouldStop:vi.fn(async()=>false)} as unknown as MasterContext;
  return {deps,ctx,rows,writes,sync,generate};
}
it("名册同步失败重试复用已有档案，不调用模型或重新抽关系",async()=>{
  const f=fixture(["甲","乙"],["甲","乙"]);
  f.sync.mockRejectedValueOnce(new Error("名册故障"));
  await expect(loremasterHandler(f.deps)(f.ctx)).resolves.toBeUndefined();
  await loremasterHandler(f.deps)(f.ctx);
  expect(f.generate).not.toHaveBeenCalled();
  expect(f.sync).toHaveBeenCalledTimes(2);
});
it("新档案逐份保存，后续生成失败不丢前面已完成项",async()=>{
  const f=fixture(["甲","乙"]);
  f.generate.mockImplementationOnce(async({onResult}:any)=>{
    await onResult(card("甲"),{tokens:1,costUsd:0});
    expect(f.rows[0]!.profile).toMatchObject({persona:"谨慎"});
    throw new Error("第二份中断");
  });
  await expect(loremasterHandler(f.deps)(f.ctx)).resolves.toBeUndefined();
  await loremasterHandler(f.deps)(f.ctx);
  expect(f.generate.mock.calls[1]![0].entities.map((e:any)=>e.name)).toEqual(["乙"]);
});
it("暂停后不开始下一份生成，已有档案保持",async()=>{
  const f=fixture(["甲"],["甲"]);
  (f.ctx.shouldStop as any).mockResolvedValue(true);
  await loremasterHandler(f.deps)(f.ctx);
  expect(f.generate).not.toHaveBeenCalled();
  expect(f.sync).not.toHaveBeenCalled();
});

it("补档先保存关系观察，再按章节证据归并繁简别名，复用已有抽取", async () => {
  const f = fixture([], []);
  const aliases = vi.fn(async () => [{ names: ["老残", "老殘"], reason: "同一人物的繁简称呼" }]);
  const reads: string[] = [];
  const onAliasMerged = vi.fn();
  const writes: Array<{ q: string; params: Record<string, unknown> }> = [];
  const graph = {
    executeRead: async (q: string) => {
      reads.push(q);
      if (q.includes("AS appearanceCount")) return [
        { name: "老残", type: "Character", appearanceCount: 4, firstChapter: 1, chapters: [1], aliases: ["铁英"] },
        { name: "老殘", type: "Character", appearanceCount: 1, firstChapter: 20, chapters: [20], aliases: ["補殘"] },
      ];
      if (q.includes("c.number AS number, c.summary AS summary")) return [
        { number: 1, summary: "老残字补残，本名铁英。" }, { number: 20, summary: "老殘接着赶路。" },
      ];
      return [];
    },
    executeWrite: async (q: string, params: Record<string, unknown> = {}) => { writes.push({ q, params }); },
  };
  const readChapterTexts = vi.fn(async () => new Map([[1, "他姓铁，号老残。此后又称补残。"], [20, "老殘继续赶路。"]]));
  await loremasterHandler({ ...f.deps, graph, onAliasMerged, readChapterTexts, analyzer: { ...f.deps.analyzer, aliasGroups: aliases } } as MasterHandlerDeps)(f.ctx);
  expect(onAliasMerged).toHaveBeenCalledTimes(1);
  expect(f.deps.loadAssets).not.toHaveBeenCalled();
  expect(aliases).toHaveBeenCalledTimes(1);
  expect(aliases.mock.calls[0]?.[0]).toMatchObject({
    entities: [{ name: "老残", chapters: [1] }, { name: "老殘", chapters: [20] }],
    evidence: [{ number: 1, excerpts: ["他姓铁，号老残。", "此后又称补残。"] }, { number: 20, excerpts: ["老殘继续赶路。"] }],
  });
  const merge = writes.find(item => item.q.includes("DETACH DELETE alias"));
  expect(merge?.q).toContain("MATCH (canon:Entity {graph_id: $graphId, name: $canonical})");
  expect(merge?.q).toContain("MATCH (alias:Entity {graph_id: $graphId, name: $alias})");
  expect(merge?.params).toMatchObject({ graphId: "b", canonical: "老残", alias: "老殘" });
  expect(merge?.q).toContain("canon.aliases = reduce");
  expect(merge?.q).toContain("MERGE (chapter)-[:FEATURES]->(canon)");
  expect(writes.find(item => item.q.includes("canon.aliases = $aliases"))?.params.aliases).toEqual(["铁英", "老殘", "補殘"]);
  expect(reads.filter(q => q.includes("RETURN o.payload_json AS payload ORDER BY o.id"))).toHaveLength(2);
});
