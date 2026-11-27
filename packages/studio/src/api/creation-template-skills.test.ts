import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { queryStrict } from "@skoob/core/db";
import { createSkillRegistry, UnifiedBookSkillSchema } from "@skoob/core";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { loadCreationTemplateSkills } from "./creation-template-skills.js";

// 母本事实按 skill 的链接到图谱现查：这里替掉图谱查询，渲染用真实实现。
const readFacts = vi.hoisted(() => vi.fn());
vi.mock("./novel-source-service.js", async (original) => ({
  ...await original<typeof import("./novel-source-service.js")>(),
  readNovelSourceCreationContexts: readFacts,
}));
let pg: PgCatalogSchema;
let rawManifest = "";
const id = "novel-source-general-8f6389aebfbc90631ff8ed531ecdf40354279330-81d8775bd4ab";
beforeAll(async () => {
  pg = await createPgCatalogSchema("creation_template");
  await queryStrict("INSERT INTO asset(type,slug,title,graph_id,creator_user_id,visibility) VALUES('book','source-1','母本','source-1','owner','public')", []);
  const [row] = await queryStrict<{id:string}>("INSERT INTO asset(type,slug,title,visibility,review_status) VALUES('skill',$1,'母本','public','approved') RETURNING id", [id]);
  await queryStrict("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md',$2),($1,'novel-skill.json',$3)", [row!.id,
    "---\nid: "+id+"\nkind: novel-source\nname: 母本\ndescription: 已拆书\n---\n模板资料说明",
    JSON.stringify(UnifiedBookSkillSchema.parse({ id, kind: "novel-source", version: 3, name: "母本", description: "已拆书", whenToUse: "二创", body: "", source: "db",
      sourceBookId: "source-1", graphId: "source-1", locator: { kind: "source", id: "source-1" }, license: "owned",
      sourceRevision: "a".repeat(64), indexRevision: "a".repeat(64), capabilities: ["read-asset"], queryScope: { maxEvidenceCharactersPerCall: 4000, maxResultsPerCall: 8 } }))]);
  rawManifest = (await queryStrict<{ content: string }>("SELECT content FROM asset_content WHERE path='novel-skill.json'", []))[0]!.content;
  readFacts.mockResolvedValue([{
    sourceKind: "source", sourceId: "source-1", genre: "fantasy", genreLabel: "玄幻", subGenre: "", synopsis: "轮回成长",
    skillId: id, title: "母本", graphId: "source-1", style: {},
    worldview: { era: "", setting: "人材按寿元分品", socialOrder: "", powerSystem: "", coreConflict: "", hardRules: ["缴纳资粮"] },
    outlines: [{ id: "outline-1", kind: "story-engine", title: "百世书轮回", summary: "弱者逆袭引擎", evidenceNodeIds: ["chapter-1"], structuredFields: [{ key: "turningPoints", value: "第三次轮回主动破局" }] }],
    opening: { protagonistDebut: "弱势开局", goldFinger: "", firstHook: { type: "悬念", chapter: 1 }, approach: "先困境后破局", observations: [], cautions: [], platformFit: "" },
    onDemandCatalog: [{ kind: "events", label: "全书事件流", retrieval: "按当前剧情检索" }],
  }]);
}, 60000);
afterAll(async()=>{if(pg)await pg.cleanup();});
it("loads an explicitly selected public template into the foundation registry without installing it", async()=>{
  const skills=await loadCreationTemplateSkills([id,"remold-policy"],"reader");
  expect(createSkillRegistry({skills}).getSkill(id)?.body).toContain("模板资料说明");
  expect(skills[0]!.body).not.toContain("混改至少需要两本");
  const stored = await queryStrict<{content:string}>("SELECT content FROM asset_content WHERE path='SKILL.md'", []);
  expect(stored[0]!.content).toContain("模板资料说明");
});
it("queries source facts live through the skill's link instead of reading a snapshot from the skill",async()=>{
  const [skill]=await loadCreationTemplateSkills([id],"reader");
  expect(readFacts).toHaveBeenCalledWith([id]);
  expect(skill!.body).toContain("人材按寿元分品");
  expect(skill!.body).toContain("缴纳资粮");
  expect(skill!.body).toContain("百世书轮回");
  expect(skill!.body).toContain("第三次轮回主动破局");
  // 开篇 / 黄金三章写法不再进二创上下文（2026-10-01：每章同一个金句开场标准）。
  expect(skill!.body).not.toContain("先困境后破局");
  expect(skill!.body).toContain("全书事件流");
});
it("treats fanfic as a mode and does not load it as an asset", async () => {
  expect(await loadCreationTemplateSkills(["fanfic-policy"], "reader")).toEqual([]);
});
it("retains the selected source requirement when reading its core assets fails", async () => {
  readFacts.mockRejectedValueOnce(new Error("graph temporarily unavailable"));
  await expect(loadCreationTemplateSkills([id], "reader")).rejects.toThrow(/graph temporarily unavailable/);
});
it("rejects a guessed template before creation", async()=>{
  await expect(loadCreationTemplateSkills(["novel-source-母本"],"reader")).rejects.toThrow(/模板|母本/);
});
it("resolves cloud references through the authorized cloud loader, not the local skill table",async()=>{
  const id="cloud:contributed-test";
  const [skill]=await loadCreationTemplateSkills([id,"fresh-policy"],"reader",async(owner,ref)=>{
    expect(owner).toBe("reader");expect(ref).toBe(id);
    return {id:ref,name:"母本",description:"云端",whenToUse:"二创",source:"external",body:"真实世界规则",triggers:[],sessionKinds:[],promptPacks:[],toolHints:[],contextNeeds:[]};
  });
  expect(createSkillRegistry({skills:[skill!]}).getSkill(id)?.body).toBe("真实世界规则");
  await expect(loadCreationTemplateSkills([id],"reader")).rejects.toThrow("云端");
  await expect(loadCreationTemplateSkills([id],"reader",async()=>{throw new Error("会员权益不足")})).rejects.toThrow("会员权益不足");
});
it("rejects missing template content instead of silently treating it as original writing",async()=>{
  await queryStrict("UPDATE asset_content SET content='' WHERE path='novel-skill.json'",[]);
  await expect(loadCreationTemplateSkills([id],"reader")).rejects.toThrow(/模板|母本/);
});
it("a paid public book grant authorizes its mother Skill but never a private book", async () => {
  const [book] = await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title,graph_id,creator_user_id,visibility) VALUES('book','private-source','母本','private-source','owner','private') RETURNING id::text", []);
  const manifest = { ...JSON.parse(rawManifest), sourceBookId: "private-source", graphId: "private-source", locator: { kind: "source", id: "private-source" } };
  await queryStrict("UPDATE asset_content SET content=$1 WHERE path='novel-skill.json'", [JSON.stringify(manifest)]);
  await queryStrict("UPDATE asset SET visibility='private',creator_user_id='owner' WHERE type='skill' AND slug=$1", [id]);
  await expect(loadCreationTemplateSkills([id], "reader")).rejects.toThrow(/无权访问/);
  await queryStrict("INSERT INTO decon_reuse_grant(asset_id,asset_slug,user_id) VALUES($1,'private-source','reader')", [book!.id]);
  await expect(loadCreationTemplateSkills([id], "reader")).rejects.toMatchObject({ status: 404 });
  await queryStrict("UPDATE asset SET visibility='public',unlock_price_yuan=2,origin='deconstructed',lifecycle='ready' WHERE id=$1", [book!.id]);
  expect(await loadCreationTemplateSkills([id], "reader")).toHaveLength(1);
});
