import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { listAgents, countAgents, upsertAgent, queryStrict, agentBooks } from "@skoob/core/db";
import { syncDeconstructionExpertTeam } from "./deconstruction-expert-team.js";
import { GeneralExpertTeamTools } from "./general-agent/expert-team-tools.js";
import { createTianyanRoutes } from "./tianyan-routes.js";
import { bookTeamOf } from "../../../web/src/types/teams.js";

it("分批档案进入可召唤名册，重试不重复，不提前发布母本", async () => {
  const slug = `general-${randomUUID()}`;
  await queryStrict(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,chapter_count,owner_user_id)
    VALUES ($1,'诡律禁区','','utf-8','original','canonical','novel.txt',364,'team-owner')`, [slug]);
  await queryStrict(`INSERT INTO asset(type,slug,title,creator_user_id,graph_id,visibility,review_status)
    VALUES ('book',$1,'诡律禁区','team-owner',$1,'private','pending')`, [slug]);
  let persona = "谨慎";
  const graph = { executeRead: async () => [
    { nodeId: "entity-1", entity: { agent_uid: `a_${slug}`, name: "姜烬", type: "Character", persona, goal: "生存", conflict: "规则", abilities: "推理", bio: "前十章经历" } },
    { entity: { name: "空档案", type: "Rule", persona: "" } },
  ], executeWrite: async () => undefined };
  expect(await syncDeconstructionExpertTeam(graph as never, slug)).toBe(1);
  const first = await listAgents({ origin: `book:${slug}` });
  expect(first[0]).toMatchObject({ name: "姜烬", ownerUserId: "team-owner", graphId: slug, kind: "character", status: "active", persona });
  persona = "谨慎且果断";
  await syncDeconstructionExpertTeam(graph as never, slug);
  const next = await listAgents({ origin: `book:${slug}` });
  expect(next).toHaveLength(1);
  expect(next[0]).toMatchObject({ uid: first[0]!.uid, persona });
  expect(await agentBooks(first[0]!.uid)).toEqual([{ bookId: slug, role: "cast" }]);
  expect((await queryStrict("SELECT state,chapter_count FROM tianwang_source WHERE source_id=$1", [slug]))[0])
    .toMatchObject({ state: "undeconstructed", chapter_count: 364 });
  expect((await queryStrict("SELECT visibility,review_status,agent_count FROM asset WHERE slug=$1", [slug]))[0])
    .toMatchObject({ visibility: "private", review_status: "pending", agent_count: 1 });
  const catalogGraph = { executeRead: async (query: string) => query.includes(" AS count") ? [{ count: 10 }] : [] };
  const experts = new GeneralExpertTeamTools(async () => catalogGraph as never);
  expect(await experts.context("team-owner", { kind: "book-team", id: slug }))
    .toMatchObject({ title: "诡律禁区", analyzedChapters: 10, totalChapters: 364, members: [{ uid: first[0]!.uid, name: "姜烬" }] });
  await expect(experts.context("stranger", { kind: "book-team", id: slug })).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  expect(await experts.context("team-owner", { kind: "book-agent", id: first[0]!.uid }))
    .toMatchObject({ profile: { uid: first[0]!.uid, persona } });
  await expect(experts.context("stranger", { kind: "book-agent", id: first[0]!.uid })).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  const tools = experts.capabilities({ ownerId: "team-owner" } as never, { capabilityRefs: [{ kind: "book-team", id: slug }] } as never);
  expect((await tools.find(t => t.tool.name === "read_book_expert")!.tool.execute("read", { uid: first[0]!.uid })).details).toMatchObject({ agent: { persona, bio: "前十章经历" } });
  expect((await tools.find(t => t.tool.name === "read_book_assets")!.tool.execute("read", { bookId: slug })).details).toHaveProperty("categories");
  const foreign = experts.capabilities({ ownerId: "stranger" } as never, { capabilityRefs: [{ kind: "book-team", id: slug }] } as never);
  await expect(foreign.find(t => t.tool.name === "read_book_expert")!.tool.execute("read", { uid: first[0]!.uid })).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  await expect(foreign.find(t => t.tool.name === "read_book_assets")!.tool.execute("read", { bookId: slug, kind: "chapters" })).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  const app = createTianyanRoutes({ runsRoot: "/unused", getEngine: async () => ({} as never) });
  const data = await (await app.request(`/api/v1/tianyan/agents?graphId=${slug}`, {
    headers: { Authorization: "Bearer test-token", "X-Skoob-User": "team-owner" },
  })).json() as { agents: any[] };
  expect(data.agents[0]).toMatchObject({ bookTitle: "诡律禁区", name: "姜烬" });
  const team = bookTeamOf(slug, data.agents[0].bookTitle, [{ ...data.agents[0], sourceScope: { analyzedChapters: 10, totalChapters: 364 } }]);
  expect(team.name).toBe("《诡律禁区》专家团");
  expect(team.tagline).toContain("10/364");
  await queryStrict("UPDATE asset SET visibility='public',review_status='approved' WHERE slug=$1", [slug]);
  expect(await experts.context("stranger", { kind: "book-team", id: slug })).toMatchObject({ title: "诡律禁区" });
  await queryStrict("UPDATE asset SET required_entitlement='world.simulate' WHERE slug=$1", [slug]);
  expect(await experts.context("stranger", { kind: "book-team", id: slug })).toMatchObject({ title: "诡律禁区" });
  expect(await experts.context("team-owner", { kind: "book-team", id: slug })).toMatchObject({ title: "诡律禁区" });
});


it("synchronizes a one-line profile with a new kind and no growth", async () => {
  const slug = `general-${randomUUID()}`;
  await queryStrict(`INSERT INTO asset(type,slug,title,creator_user_id,graph_id) VALUES ('book',$1,'开放档案','owner',$1)`, [slug]);
  const graph={ executeRead:async()=>[{nodeId:"node", entity:{agent_uid:`a_${slug}`,name:"钟声",type:"回声生命",bio:"只在钟响时出现",growth:"",profile_extra:JSON.stringify({resonance:"三声"})}}], executeWrite:async()=>undefined };
  expect(await syncDeconstructionExpertTeam(graph as never,slug)).toBe(1);
  const [saved]=await listAgents({origin:`book:${slug}`});
  expect(saved).toMatchObject({kind:"回声生命",name:"钟声",bio:"只在钟响时出现",growth:"",profileExtra:{resonance:"三声"}});
  expect(await agentBooks(saved!.uid)).toEqual([{ bookId: slug, role: "cast" }]);
});

it("来源 ID 与图谱 ID 不同也绑定真实母本，改名重放不新增名册或虚构书籍", async () => {
  const sourceId = `source-${randomUUID()}`;
  const graphId = `graph-${randomUUID()}`;
  await queryStrict(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,chapter_count,owner_user_id)
    VALUES ($1,'真实母本','','utf-8','original','canonical','novel.txt',10,'team-owner')`, [sourceId]);
  let name = "旧名";
  const uid = `a_${randomUUID()}`;
  const graph = { executeRead: async () => [{ nodeId: "original", entity: { agent_uid: uid, name, type: "Character", bio: "源文事实", source_asset_refs: JSON.stringify([{ sourceId, chapterNumber: 1 }]) } }], executeWrite: async () => undefined };
  await syncDeconstructionExpertTeam(graph as never, sourceId, graphId);
  name = "新名";
  await syncDeconstructionExpertTeam(graph as never, sourceId, graphId);
  expect(await listAgents({ origin: `book:${graphId}` })).toMatchObject([{ uid, name: "新名", graphId, ownerUserId: "team-owner", sourceAssetRefs: expect.arrayContaining([{ sourceId, chapterNumber: 1 }, { graphId, entityId: "original" }]) }]);
  expect(await listAgents({ origin: `book:${graphId}` })).toHaveLength(1);
  expect(await agentBooks(uid)).toEqual([{ bookId: sourceId, role: "cast" }]);
  expect(await queryStrict("SELECT slug FROM book WHERE slug=ANY($1::text[])", [[sourceId, graphId]])).toEqual([]);
  expect(await queryStrict("SELECT slug FROM asset WHERE type='book' AND slug=ANY($1::text[])", [[sourceId, graphId]])).toEqual([]);
});

it("重复图谱 UID 不能把两个实体覆写成同一张名册卡", async () => {
  const slug = `source-${randomUUID()}`;
  await queryStrict(`INSERT INTO asset(type,slug,title,creator_user_id,graph_id) VALUES ('book',$1,'母本','owner',$1)`, [slug]);
  const graph = { executeRead: async () => [
    { nodeId: "one", entity: { agent_uid: "a_duplicate", name: "实体一", bio: "事实" } },
    { nodeId: "two", entity: { agent_uid: "a_duplicate", name: "实体二", bio: "事实" } },
  ], executeWrite: async () => undefined };
  await expect(syncDeconstructionExpertTeam(graph as never, slug)).rejects.toThrow("UID 不唯一");
  expect(await listAgents({ origin: `book:${slug}` })).toEqual([]);
});

it("专家团按实体类别的别名查询时列表和总数一致", async () => {
  const slug = `general-${randomUUID()}`;
  await queryStrict(`INSERT INTO asset(type,slug,title,creator_user_id,graph_id) VALUES ('book',$1,'地点名册','owner',$1)`, [slug]);
  const graph = { executeRead: async () => [{ nodeId: "port", entity: { agent_uid: `a_${slug}`, name: "港口", type: "Location", agent_type: "Location", bio: "贸易枢纽" } }], executeWrite: async () => undefined };
  await syncDeconstructionExpertTeam(graph as never, slug);
  const experts = new GeneralExpertTeamTools(async () => graph as never);
  const tools = experts.capabilities({ ownerId: "owner" } as never, { capabilityRefs: [{ kind: "book-team", id: slug }] } as never);
  const result = await tools.find(t => t.tool.name === "list_book_experts")!.tool.execute("list", { bookId: slug, kind: "Location" });
  expect(result.details).toMatchObject({ total: 1, nextOffset: null, members: [{ name: "港口", kind: "location", role: "background" }] });
});


it("keeps independent local agents usable and counts filtered pages without exposing another owner", async () => {
  const owner = randomUUID(); const graph = async () => { throw new Error("independent agent has no graph"); };
  const member = await upsertAgent({ name: `本地档案-${owner}`, origin: "custom:local", ownerUserId: owner, persona: "本地真实档案" });
  await upsertAgent({ name: `另一档案-${owner}`, origin: "custom:local", ownerUserId: randomUUID() });
  expect(await countAgents({ ownerUserId: owner, q: "本地档案", limit: 1, offset: 100 })).toBe(1);
  const experts = new GeneralExpertTeamTools(graph);
  expect(await experts.context(owner, { kind: "book-agent", id: member.uid })).toMatchObject({ profile: { persona: "本地真实档案" } });
  await expect(experts.context("another-owner", { kind: "book-agent", id: member.uid })).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND", httpStatus: 404 });
});
