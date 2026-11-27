import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { UnifiedBookSkillSchema, buildSourceLocator, mergeRunIntoDigest } from "@skoob/core";
import { requirePool, syncUserFromSub2api, upsertAgent } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { findPublishedNovelSources, readNovelSourceSelections, resolveNovelSourceSkillId } from "./novel-source-service.js";
import { findPublishedSkillId } from "./deconstruction-record.js";
import { GeneralExpertTeamTools } from "./general-agent/expert-team-tools.js";
import { authorizeGeneralCreation } from "./general-agent/creation-access.js";

let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("source_selection"); }, 60_000);
afterAll(async () => pg.cleanup());

async function publish(owner: string, graph: string, revision: string, visibility = "private") {
  const skill = UnifiedBookSkillSchema.parse({ id: `novel-source-${graph}-${revision.slice(0, 12)}`, name: "同名母本 Skill",
    description: "母本入口", whenToUse: "参考母本", kind: "novel-source", version: 3, sourceBookId: graph,
    locator: { kind: "source", id: graph }, graphId: graph, license: "licensed", sourceRevision: revision, indexRevision: revision,
    capabilities: ["query-index"], queryScope: { maxEvidenceCharactersPerCall: 2000, maxResultsPerCall: 5 } });
  const asset = await requirePool().query("INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status,version) VALUES('skill',$1,'同名母本',$2,$3,'approved',1) RETURNING id::text", [skill.id, owner, visibility]);
  await requirePool().query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'novel-skill.json',$2)", [asset.rows[0].id, JSON.stringify(skill)]);
  return { skill, assetId: asset.rows[0].id as string };
}

it("keeps same-title graphs separate, resolves asset IDs, and validates mother-book reuse", async () => {
  const owner = randomUUID(), other = randomUUID();
  await syncUserFromSub2api({ id: owner }); await syncUserFromSub2api({ id: other });
  const graph = `private-${randomUUID()}`, publicGraph = `public-${randomUUID()}`;
  await requirePool().query("INSERT INTO asset(type,slug,graph_id,title,creator_user_id,visibility,review_status,version) VALUES('book',$1,$1,'同名母本',$2,'private','approved',1),('book',$3,$3,'同名母本',NULL,'public','approved',1)", [graph, owner, publicGraph]);
  const old = await publish(owner, graph, "a".repeat(64));
  const current = await publish(owner, graph, "b".repeat(64));
  const publicSource = await publish(other, publicGraph, "c".repeat(64), "public");
  const broken = await requirePool().query("INSERT INTO asset(type,slug,title,visibility,review_status,version) VALUES('skill','novel-source-unmigrated','旧母本','public','approved',1) RETURNING id");
  await requirePool().query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'novel-skill.json',$2)", [broken.rows[0].id, JSON.stringify({ version: 1 })]);
  expect((await findPublishedNovelSources(owner, { title: "同名母本" })).map(s => s.skillId)).toEqual([publicSource.skill.id, current.skill.id]);
  expect((await readNovelSourceSelections([current.assetId, old.skill.id])).map(s => s.skillId)).toEqual([current.skill.id, old.skill.id]);
  expect(await resolveNovelSourceSkillId(graph)).toBe(current.skill.id);
  expect(await findPublishedSkillId("/unused", graph)).toBe(current.skill.id);
  const locator = buildSourceLocator({ sourceId: graph, graphId: graph, indexRevision: old.skill.indexRevision });
  await requirePool().query(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,locator)
    VALUES ($1,$1,'test','utf-8',$2,$2,'source.txt',$3::jsonb)`, [graph, locator.indexRevision, JSON.stringify(locator)]);
  expect(await resolveNovelSourceSkillId(graph)).toBe(old.skill.id);
  expect((await findPublishedNovelSources(owner, { bookId: graph })).map(source => source.skillId)).toEqual([old.skill.id]);
  await expect(readNovelSourceSelections(["novel-source-unmigrated"])).rejects.toThrow();
  expect((await findPublishedNovelSources(other, { title: "同名母本" })).map(s => s.graphId)).toEqual([publicGraph]);
  const intent = { title: "同人", genre: "仙侠", instruction: "参考母本创作", platform: "qidian" as const, language: "zh" as const,
    targetChapters: 10, chapterWordCount: 2000, strategy: "fast" as const, model: { service: "fixture", model: "fixture" }, templateIds: [current.skill.id, "fanfic-policy"] };
  await expect(authorizeGeneralCreation(owner, intent)).resolves.toBeUndefined();
  await requirePool().query("INSERT INTO user_asset_subscription(user_id,asset_id,source,enabled) VALUES($1,$2,'user',true)", [other, current.assetId]);
  await expect(authorizeGeneralCreation(other, intent)).rejects.toMatchObject({ status: 404 });
});

it("reads a team beyond 1000 members by page/search and preserves its member memory", async () => {
  const owner = randomUUID(), graph = `team-${randomUUID()}`;
  await requirePool().query("INSERT INTO asset(type,slug,graph_id,title,creator_user_id,visibility,version) VALUES('book',$1,$1,'大专家团',$2,'private',1)", [graph, owner]);
  await requirePool().query("INSERT INTO agent(uid,name,origin,kind,plot_weight) SELECT $1||'-'||n,'档案'||n,'book:'||$1,'concept',100 FROM generate_series(1,1001) n", [graph]);
  const digest = mergeRunIntoDigest(null, { name: "林凡", experiences: ["在北岸救下旧友"], relations: [], facts: [], fails: [], claims: [], dmSentTo: {}, dmReceivedFrom: {}, posts: 0, active: true },
    { runId: "memory-run", stage: "chapter", agents: [], world: [] });
  const member = await upsertAgent({ name: "林凡", origin: `book:${graph}`, kind: "character", plotWeight: 1, profileExtra: { memoryDigest: digest } });
  const tools = new GeneralExpertTeamTools(async () => ({ executeRead: async () => [] }));
  const context = await tools.context(owner, { kind: "book-team", id: graph });
  expect(context).toMatchObject({ totalMembers: 1002, nextOffset: 40 });
  const caps = tools.capabilities({ ownerId: owner }, { capabilityRefs: [{ kind: "book-team", id: graph }] });
  const list = caps.find(c => c.tool.name === "list_book_experts")!.tool;
  expect((await list.execute("last-page", { bookId: graph, offset: 1000 })).details).toMatchObject({ total: 1002, nextOffset: null, members: expect.arrayContaining([expect.objectContaining({ uid: member.uid })]) });
  expect((await list.execute("find", { bookId: graph, query: "林凡", kind: "character" })).details).toMatchObject({ total: 1, members: [expect.objectContaining({ uid: member.uid, kind: "character" })] });
  expect((await list.execute("find-by-title", { bookId: "大专家团", query: "林凡" })).details).toMatchObject({ bookId: graph, total: 1 });
  expect((await list.execute("find-by-mother", { bookId: "母本", query: "林凡" })).details).toMatchObject({ bookId: graph, total: 1 });
  const read = caps.find(c => c.tool.name === "read_book_expert")!.tool;
  expect((await read.execute("memory", { uid: member.uid })).details).toMatchObject({ agent: { memory: expect.stringContaining("在北岸救下旧友") } });
  await expect(tools.context(randomUUID(), { kind: "book-team", id: graph })).rejects.toMatchObject({ status: 404 });
});
