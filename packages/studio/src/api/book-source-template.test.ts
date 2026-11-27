/**
 * 二创书 → 母本模板关系（迁移 091）。
 *
 * 盯的是 2026-09-20《我在魔门当人材》那个真实事故：意图卡由模型填
 * templateIds，它按书名编了 `novel-source-<书名>`，烧进不可变的 workflow plan，
 * 于是第 2 步世界观生成永远失败、重试无效——而母本其实拆完了、模板就在库里。
 */
import { beforeAll, afterAll, beforeEach, expect, it } from "vitest";
import { queryStrict } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import {
  recordBookSourceTemplates, readBookSourceTemplates, resolveBookTemplateIds,
  deleteBookSourceTemplates, countBooksUsingTemplate,
  resolveBookChatSources,
} from "./book-source-template.js";

let pg: PgCatalogSchema;
const REAL = "novel-source-general-8f6389aebfbc90631ff8ed531ecdf40354279330-81d8775bd4ab";
const REAL2 = "novel-source-general-e492e522fc449aa9015be3469a02086ec1abf069-1a905f526f82";
const REAL3 = "novel-source-general-55063640e5e5d858d2455b8e7ae4fa9feae8c052-759bf07e09ac";
const GUESSED = "novel-source-苟在初圣魔门当人材";
const BOOK = "我在魔门当人材";

const manifest = (id: string, sourceBookId: string) => ({ id, kind: "novel-source", name: "母本", description: "母本", whenToUse: "二创", version: 3,
  sourceBookId, graphId: sourceBookId, locator: { kind: "source", id: sourceBookId }, license: "owned", sourceRevision: "a".repeat(64), indexRevision: "a".repeat(64),
  capabilities: ["read-asset"], queryScope: { maxEvidenceCharactersPerCall: 4000, maxResultsPerCall: 8 } });

beforeAll(async () => {
  pg = await createPgCatalogSchema("book_source_template");
  // 二创书本体：关系表的 book_asset_id 指向它（数字外键）。
  await queryStrict(
    "INSERT INTO asset(type,slug,title,visibility,review_status) VALUES('book',$1,'二创书','private','approved')", [BOOK]);
  // 母本书本体：source_book_asset_id 指向它，回溯 book_catalog 那一跳靠它。
  await queryStrict(
    "INSERT INTO asset(type,slug,title,visibility,review_status) VALUES('book',$1,'母本书','public','approved')",
    ["general-8f6389aebfbc90631ff8ed531ecdf40354279330"]);
  const [row] = await queryStrict<{ id: string }>(
    "INSERT INTO asset(type,slug,title,visibility,review_status) VALUES('skill',$1,'母本','public','approved') RETURNING id",
    [REAL]);
  await queryStrict("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'novel-skill.json',$2)",
    [row!.id, JSON.stringify(manifest(REAL, "general-8f6389aebfbc90631ff8ed531ecdf40354279330"))]);
  for (const [slug, source] of [[REAL2, "general-e492e522fc449aa9015be3469a02086ec1abf069"], [REAL3, "general-55063640e5e5d858d2455b8e7ae4fa9feae8c052"]] as const) {
    await queryStrict("INSERT INTO asset(type,slug,title,visibility,review_status) VALUES('book',$1,'母本书','public','approved')", [source]);
    const [extra] = await queryStrict<{ id: string }>(
      "INSERT INTO asset(type,slug,title,visibility,review_status) VALUES('skill',$1,'母本','public','approved') RETURNING id", [slug]);
    await queryStrict("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'novel-skill.json',$2)",
      [extra!.id, JSON.stringify(manifest(slug, source))]);
  }
}, 60000);

beforeEach(async () => { await queryStrict("DELETE FROM book_source_template", []); });
afterAll(async () => { if (pg) await pg.cleanup(); });

it("建书时把选中的母本登记成关系，连带母本书 slug 与二创模式", async () => {
  const kept = await recordBookSourceTemplates(BOOK, [REAL, "remold-policy"], "reader");
  expect(kept).toEqual([REAL]);

  const [rel] = await readBookSourceTemplates(BOOK);
  expect(rel?.templateSlug).toBe(REAL);
  // 母本书本体被解析成数字外键，回溯不再靠书名。
  const [srcAsset] = await queryStrict<{ id: string }>(
    "SELECT id::text FROM asset WHERE type='book' AND slug=$1",
    ["general-8f6389aebfbc90631ff8ed531ecdf40354279330"]);
  expect(rel?.sourceBookAssetId).toBe(srcAsset!.id);
  expect(rel?.mode).toBe("remold-policy");
  expect(rel?.templateAssetId).toMatch(/^[1-9]\d*$/);
});

it("按书名编出来的 id 在建书这一刻就被拒，不留下任何行", async () => {
  await expect(recordBookSourceTemplates(BOOK, [GUESSED, "remold-policy"], "reader"))
    .rejects.toThrow(/母本模板/);
  expect(await readBookSourceTemplates(BOOK)).toEqual([]);
});

it("本地或云端母本不能配原创弱参考，拒绝时保留原有母本关系", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, "remold-policy"], "reader");
  for (const source of [REAL, "cloud:chosen-source"]) {
    await expect(recordBookSourceTemplates(BOOK, [source, "fresh-policy"], "reader"))
      .rejects.toThrow(/已选择母本，不能使用原创弱参考/);
    expect((await readBookSourceTemplates(BOOK))[0]?.mode).toBe("remold-policy");
  }
});

it("没有权限看到的模板同样拒绝——口径与创作侧加载一致", async () => {
  const hidden = "novel-source-general-hidden-000000000000";
  await queryStrict(
    "INSERT INTO asset(type,slug,title,visibility,review_status,creator_user_id) VALUES('skill',$1,'私有母本','private','approved','someone-else')",
    [hidden]);
  await expect(recordBookSourceTemplates(BOOK, [hidden], "reader")).rejects.toThrow(/母本模板/);
});

it("重复登记是幂等的（同一本书重开创作不该堆行）", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, "remold-policy"], "reader");
  await recordBookSourceTemplates(BOOK, [REAL, "sequel-policy"], "reader");
  const rels = await readBookSourceTemplates(BOOK);
  expect(rels).toHaveLength(1);
  expect(rels[0]?.mode).toBe("sequel-policy");
});

it("同人单独保存与恢复模式，不冒充续作", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, "fanfic-policy"], "reader");
  expect((await readBookSourceTemplates(BOOK))[0]?.mode).toBe("fanfic-policy");
  expect(await resolveBookTemplateIds(BOOK, [GUESSED])).toEqual([REAL, "fanfic-policy"]);
});

it("自愈：plan 里是按书名编的坏 id，有关系行就按关系走", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, "remold-policy"], "reader");
  const ids = await resolveBookTemplateIds(BOOK, [GUESSED, "remold-policy"]);
  expect(ids).toContain(REAL);
  expect(ids).toContain("remold-policy");
  expect(ids).not.toContain(GUESSED);
});

it("聊天刷新/空选择/禁用技能仍恢复作品必用母本与模式", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, "remold-policy"], "reader");
  expect(await resolveBookChatSources(BOOK, ["other-skill", "fresh-policy"], [REAL, "remold-policy", "other-skill"]))
    .toEqual({ requestedSkills: [REAL, "remold-policy", "other-skill"], disabledSkills: ["other-skill"], requiredSources: [REAL] });
  expect((await resolveBookChatSources(BOOK, [], [])).requestedSkills).toEqual([REAL, "remold-policy"]);
});

it("历史书没有关系行时从作品 config 恢复母本，含云端母本", async () => {
  await queryStrict("INSERT INTO book(slug,title,config) VALUES('legacy-source','历史作品',$1::jsonb)", [JSON.stringify({ templateIds: [REAL, "cloud:moon", "mixed-policy"] })]);
  expect(await resolveBookTemplateIds("legacy-source", [])).toEqual([REAL, "cloud:moon", "mixed-policy"]);
});

it("本地关系与云端 config 一起恢复，不丢融合母本", async () => {
  await queryStrict("INSERT INTO book(slug,title,config) VALUES($1,$1,$2::jsonb)", [BOOK, JSON.stringify({ templateIds: [REAL, "cloud:moon", "mixed-policy"] })]);
  await recordBookSourceTemplates(BOOK, [REAL, "cloud:moon", "mixed-policy"], "reader");
  expect(await resolveBookTemplateIds(BOOK, [])).toEqual([REAL, "mixed-policy", "cloud:moon"]);
  await queryStrict("DELETE FROM book WHERE slug=$1", [BOOK]);
});

it("没有关系行时原样用 plan 的值——不改老书的行为", async () => {
  expect(await resolveBookTemplateIds("别的书", [REAL, "remold-policy"]))
    .toEqual([REAL, "remold-policy"]);
});

it("数字主键关系覆盖污染的 plan：图谱 ID 不再作为 Skill，模式按已保存关系恢复", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, "fanfic-policy"], "reader");
  const graphId = "general-8f6389aebfbc90631ff8ed531ecdf40354279330";
  const [source] = await queryStrict<{ id: string }>("SELECT id::text FROM asset WHERE type='book' AND slug=$1", [graphId]);
  const ids = await resolveBookTemplateIds(BOOK, [graphId, source!.id, GUESSED, "remold-policy", "写书-章节正文"]);
  expect(ids).toEqual([REAL, "fanfic-policy", "写书-章节正文"]);
});

it("母本内容没有对应书资产主键时拒绝绑定，保留已有关系", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, "fanfic-policy"], "reader");
  const missing = "novel-source-missing-book-revision";
  const [asset] = await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title,visibility,review_status) VALUES('skill',$1,'缺失书资产','public','approved') RETURNING id", [missing]);
  await queryStrict("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'novel-skill.json',$2)",
    [asset!.id, JSON.stringify({ id: missing, kind: "novel-source", sourceBookId: "absent-book" })]);
  await expect(recordBookSourceTemplates(BOOK, [missing, "fanfic-policy"], "reader")).rejects.toThrow(/母本书资产/);
  expect((await readBookSourceTemplates(BOOK))[0]?.templateSlug).toBe(REAL);
});

it("模式 id 与内置技能 id 原样透传，不当成母本去解析", async () => {
  await recordBookSourceTemplates(BOOK, [REAL], "reader");
  const ids = await resolveBookTemplateIds(BOOK, ["fresh-policy", "写书-章节正文"]);
  expect(ids).toEqual([REAL, "fresh-policy", "写书-章节正文"]);
});

// ── 多母本：一本书基于好几本书做二创（mixed-policy 融合的常态）──

it("多母本按选择次序落库，position 0 就是主母本", async () => {
  const kept = await recordBookSourceTemplates(BOOK, [REAL2, REAL, REAL3, "mixed-policy"], "reader");
  expect(kept).toEqual([REAL2, REAL, REAL3]);

  const rels = await readBookSourceTemplates(BOOK);
  expect(rels.map((r) => r.templateSlug)).toEqual([REAL2, REAL, REAL3]);
  expect(rels.map((r) => r.position)).toEqual([0, 1, 2]);
  expect(rels.every((r) => r.mode === "mixed-policy")).toBe(true);
  // 每个母本各自一行、各自的资产 id，不会串。
  expect(new Set(rels.map((r) => r.templateAssetId)).size).toBe(3);
});

it("多母本里只要有一个解析不到，整批都不落库", async () => {
  await expect(recordBookSourceTemplates(BOOK, [REAL, GUESSED, REAL2, "mixed-policy"], "reader"))
    .rejects.toThrow(/母本模板/);
  expect(await readBookSourceTemplates(BOOK)).toEqual([]);
});

it("改选择：去掉的母本不再留着，次序按新选择重排", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, REAL2, REAL3, "mixed-policy"], "reader");
  await recordBookSourceTemplates(BOOK, [REAL3, REAL, "remold-policy"], "reader");

  const rels = await readBookSourceTemplates(BOOK);
  expect(rels.map((r) => r.templateSlug)).toEqual([REAL3, REAL]);
  expect(rels.map((r) => r.position)).toEqual([0, 1]);
  expect(rels.every((r) => r.mode === "remold-policy")).toBe(true);
});

it("把母本全部取消掉，关系要清干净（不能留成取消不掉的母本）", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, REAL2, "mixed-policy"], "reader");
  expect(await recordBookSourceTemplates(BOOK, ["fresh-policy"], "reader")).toEqual([]);
  expect(await readBookSourceTemplates(BOOK)).toEqual([]);
});

it("重复选中同一个母本只记一次，次序不塌", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, REAL2, REAL, "mixed-policy"], "reader");
  const rels = await readBookSourceTemplates(BOOK);
  expect(rels.map((r) => r.templateSlug)).toEqual([REAL, REAL2]);
  expect(rels.map((r) => r.position)).toEqual([0, 1]);
});

it("自愈也认多母本：plan 里只有坏 id，照样按关系把三本母本都带回来", async () => {
  await recordBookSourceTemplates(BOOK, [REAL2, REAL, REAL3, "mixed-policy"], "reader");
  const ids = await resolveBookTemplateIds(BOOK, [GUESSED, "mixed-policy"]);
  expect(ids).toEqual([REAL2, REAL, REAL3, "mixed-policy"]);
});

// ── 没有外键，级联靠代码 ──

it("删二创书要连带清掉关系行（没有 ON DELETE CASCADE 替我们做）", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, REAL2, "mixed-policy"], "reader");
  expect(await deleteBookSourceTemplates(BOOK)).toBe(2);
  expect(await readBookSourceTemplates(BOOK)).toEqual([]);
});

it("删母本模板前能查到还有几本书在用（原本靠外键 RESTRICT）", async () => {
  expect(await countBooksUsingTemplate(REAL)).toBe(0);
  await recordBookSourceTemplates(BOOK, [REAL, "remold-policy"], "reader");
  expect(await countBooksUsingTemplate(REAL)).toBe(1);
  expect(await countBooksUsingTemplate(REAL3)).toBe(0);
});

it("母本关系表不依赖数据库外键，清理由应用层负责", async () => {
  const [row] = await queryStrict<{ count: string }>(
    `SELECT count(*) AS count FROM pg_constraint
      WHERE contype = 'f' AND conrelid = 'book_source_template'::regclass`, []);
  expect(Number(row!.count)).toBe(0);
});

it("母本书与模板里的图谱不一致时拒绝绑定，不串到另一张图", async () => {
  await recordBookSourceTemplates(BOOK, [REAL, "fanfic-policy"], "reader");
  const mismatched = "novel-source-mismatched-graph";
  const [asset] = await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title,visibility,review_status) VALUES('skill',$1,'错误图谱','public','approved') RETURNING id", [mismatched]);
  await queryStrict("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'novel-skill.json',$2)",
    [asset!.id, JSON.stringify({ ...manifest(mismatched, "general-8f6389aebfbc90631ff8ed531ecdf40354279330"), graphId: "wrong-graph" })]);
  await expect(recordBookSourceTemplates(BOOK, [mismatched, "fanfic-policy"], "reader")).rejects.toThrow(/母本书资产/);
  expect((await readBookSourceTemplates(BOOK))[0]?.templateSlug).toBe(REAL);
});

it("已授权的母本书使用同一套门禁，关联不要求另买 Skill", async () => {
  await queryStrict("UPDATE asset SET visibility='private' WHERE type='skill' AND slug=$1", [REAL]);
  try {
    expect(await recordBookSourceTemplates(BOOK, [REAL, "fanfic-policy"], "reader")).toEqual([REAL]);
  } finally { await queryStrict("UPDATE asset SET visibility='public' WHERE type='skill' AND slug=$1", [REAL]); }
});


it("accepts single-source fusion and records only the selected mother", async () => {
  expect(await recordBookSourceTemplates(BOOK, [REAL, "mixed-policy"], "reader")).toEqual([REAL]);
  const relations = await readBookSourceTemplates(BOOK);
  expect(relations).toHaveLength(1);
  expect(relations[0]!.mode).toBe("mixed-policy");
});
