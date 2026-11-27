import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { queryStrict, type GeneralRunLease } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { GeneralSkillAuthoringService } from "./general-agent/skill-authoring.js";
import { readTemplateResource } from "./template-resource-store.js";
import { claimTemplateBounty, registerTemplateBountyRoutes, templateBountyState } from "./template-bounty.js";
const money = vi.hoisted(() => ({ quote: vi.fn(), pay: vi.fn() }));
vi.mock("./sub2api-balance.js", () => ({ quotePredefinedReward: money.quote, payPredefinedReward: money.pay }));
// 台账测试固定云端形态（.env 的 SKOOB_ROLE=client 会让 isLocalService 为真走云端转发分支）。
vi.mock("./runtime-env.js", async importOriginal => ({ ...(await importOriginal<typeof import("./runtime-env.js")>()), isLocalService: () => false }));
let pg: PgCatalogSchema, task: string;
const nodes = new Map<string, Record<string, unknown>>();
const graph = {
  async executeWrite(_sql: string, params: Record<string, unknown> = {}) {
    nodes.set(String(params.revisionId), { ...params, bundleJson: params.bundleJson, revisionId: params.revisionId });
    return [];
  },
  async executeRead<T>(_sql: string, params: Record<string, unknown> = {}): Promise<T[]> {
    const row = nodes.get(String(params.revisionId)); return row ? [row as T] : [];
  },
};
const input = () => ({ kind: "genre", name: "末日种田流", summary: "资源短缺下的末日种田与建设写法。", applicability: "适用于末日危机下的长期经营和社区建设故事。",
  content: "## 适用题材\n末日灾害让粮食、水和种子稀缺。\n## 核心推进机制\n每章明确一种资源缺口，通过协作解决，再展示收益和新代价。\n" + "禁止凭空增加产量；任何升级都要消耗工时、水和库存，并影响人物的选择。".repeat(6), bountyAssetId: task });
function capability(userId: string) {
  const service = new GeneralSkillAuthoringService(pg.pool, "/test", undefined, async () => graph);
  const lease = { ownerId: userId, sessionId: "test", runId: "test" } as GeneralRunLease;
  return service.capabilities(lease, { creationStrategy: "coding" }).find(c => c.tool.name === "save_template")!;
}
async function submit(userId: string) {
  await capability(userId).tool.execute("test", input());
  return (await queryStrict<{ id: string }>("SELECT id::text FROM asset WHERE type='genre' AND creator_user_id=$1", [userId]))[0].id;
}
beforeAll(async () => {
  pg = await createPgCatalogSchema("genre_bounty");
  task = (await queryStrict<{ asset_id: string }>("SELECT asset_id::text FROM template_bounty WHERE type='genre'", []))[0].asset_id;
}, 60000);
beforeEach(async () => {
  money.quote.mockReset().mockResolvedValue({ origin: "https://gateway.test", amount: 0.14 }); money.pay.mockReset().mockResolvedValue(undefined);
  await queryStrict("UPDATE template_bounty SET winner_resource_id=NULL,winner_user_id=NULL,winner_version=NULL,winner_revision=NULL,redeem_code=NULL,credit_amount=NULL,gateway_origin=NULL,claimed_at=NULL,paid_at=NULL,last_error=NULL WHERE asset_id=$1", [task]);
});
afterAll(async () => { await pg?.cleanup(); });
it("registers a real empty task and exposes authoring only in coding mode", async () => {
  expect(await templateBountyState(task, "12")).toEqual({ amountYuan: 1, status: "eligible" });
  expect(capability("12")).toBeDefined();
  expect(new GeneralSkillAuthoringService(pg.pool, "/test").capabilities({} as GeneralRunLease, { creationStrategy: "coding" }).filter(c => c.tool.name === "save_template")).toHaveLength(1);
  expect(new GeneralSkillAuthoringService(pg.pool, "/test").capabilities({} as GeneralRunLease).some(c => c.tool.name === "save_template")).toBe(false);
  await expect(capability("12").tool.execute("empty", { ...input(), content: "没有定稿" })).rejects.toThrow();
  expect(money.pay).not.toHaveBeenCalled();
});
it("saves explicit persona and setting kinds and updates the same template while preserving associated skills", async () => {
  const ownerId = "persona-author";
  const skillId = (await pg.pool.query("INSERT INTO asset(type,slug,title,summary,creator_user_id,visibility,review_status) VALUES('skill','persona-method','角色方法','分析角色方法',$1,'public','approved') RETURNING id::text", [ownerId])).rows[0].id;
  await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md','读取角色材料，再分析动机。')", [skillId]);
  const persona = { kind: "persona", name: "沉静的向导", summary: "保留原文依据、解释选择代价的向导分身。", applicability: "适用于调查事件并辅助分析角色选择的小说。",
    content: "## 动机\n追查失散同伴留下的线索。\n## 关系\n先听同行者说明，再说明自己的判断。\n" + "每次判断都要引用实际材料，区分事实、猜测和尚未确认的线索。".repeat(6),
    profile: { voice: "沉静", motivation: "追查同伴留下的线索" }, skillAssetIds: [skillId] };
  const first = await capability(ownerId).tool.execute("persona", persona) as { details: any };
  const id = first.details.assetId;
  const original = await readTemplateResource(id, ownerId);
  expect(original?.bundle.profile).toEqual({ voice: "沉静", motivation: "追查同伴留下的线索", skillAssetIds: [skillId] });
  expect((await pg.pool.query("SELECT kind FROM agent_catalog WHERE asset_id=$1", [id])).rows[0].kind).toBe("role");
  const { profile: _profile, skillAssetIds: _skills, ...fields } = persona;
  const updated = await capability(ownerId).tool.execute("persona-update", { ...fields, assetId: id, content: persona.content + "\n补充一个清楚的判断样例。" }) as { details: any };
  expect(updated.details).toMatchObject({ assetId: id, version: 2 });
  const next = await readTemplateResource(id, ownerId);
  expect(next?.bundle.sourceId).toBe(original?.bundle.sourceId);
  expect(next?.bundle.profile).toEqual(original?.bundle.profile);
  await expect(capability("foreign-author").tool.execute("foreign-template", { ...fields, assetId: id })).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  await expect(capability(ownerId).tool.execute("changed-kind", { ...fields, kind: "setting", assetId: id })).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  const setting = await capability(ownerId).tool.execute("setting", { ...fields, kind: "setting", name: "限时通行的旧桥",
    content: "## 类型\n一座城市边界的旧石桥。\n## 核心属性\n夜间封闭，白天须登记身份才能通行。\n" + "通行限制影响人物行动，但不能代替人物作出选择，也不能凭空增加外界信息。".repeat(6) }) as { details: any };
  expect((await pg.pool.query("SELECT type FROM asset WHERE id=$1", [setting.details.assetId])).rows[0].type).toBe("setting");
  expect((await pg.pool.query("SELECT kind FROM agent_catalog WHERE asset_id=$1", [setting.details.assetId])).rows[0].kind).toBe("setting");
});
it("rejects private or malformed persona skill references before publishing a template", async () => {
  const ownerId = "private-persona-author";
  const id = (await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id) VALUES('skill','private-method','私有方法',$1) RETURNING id::text", [ownerId])).rows[0].id;
  await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md','私有分析方法。')", [id]);
  const { bountyAssetId: _bounty, ...fields } = input();
  await expect(capability(ownerId).tool.execute("private-method", { ...fields, skillAssetIds: [id] })).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
  await expect(capability(ownerId).tool.execute("malformed-method", { ...fields, skillAssetIds: ["by-name"] })).rejects.toThrow();
  expect((await pg.pool.query("SELECT id FROM asset WHERE type='genre' AND creator_user_id=$1", [ownerId])).rows).toEqual([]);
  expect(money.pay).not.toHaveBeenCalled();
});
it("matches the configured task by name without requiring a technical ID in the user prompt", async () => {
  const { bountyAssetId: _id, ...draft } = input();
  await capability("17").tool.execute("name", draft);
  expect(await templateBountyState(task, "17")).toEqual({ amountYuan: 1, status: "paid" });
  expect(money.pay).toHaveBeenCalledTimes(1);
});
it("rejects malformed and overflowing task IDs before querying reward state", async () => {
  const app = new Hono(); registerTemplateBountyRoutes(app);
  for (const id of ["not-a-number", "9223372036854775808", "0"]) expect((await app.request(`/api/v1/template-bounties/${id}`)).status).toBe(400);
  await expect(capability("17").tool.execute("invalid", { ...input(), bountyAssetId: "not-a-number" })).rejects.toThrow();
  expect(money.pay).not.toHaveBeenCalled();
});
it("publishes a verified fixed version, preserves pending rewards and retries the same receipt", async () => {
  money.pay.mockRejectedValueOnce(new Error("offline"));
  const id = await submit("12");
  expect(await templateBountyState(task, "12")).toEqual({ amountYuan: 1, status: "pending" });
  const first = money.pay.mock.calls[0][0];
  expect(money.quote).toHaveBeenCalledWith(1);
  await submit("12");
  expect(money.pay.mock.calls[1][0]).toEqual(first);
  expect(await templateBountyState(task, "12")).toEqual({ amountYuan: 1, status: "paid" });
  expect((await queryStrict("SELECT status,asset_id::text FROM genre_catalog WHERE contributed_by='12'", []))[0]).toEqual({ status: "active", asset_id: id });
  await claimTemplateBounty(task, id, "12");
  expect(money.pay).toHaveBeenCalledTimes(2);
  expect((await queryStrict("SELECT version FROM asset WHERE id=$1", [id]))[0].version).toBe(1);
});
it("rejects another owner and private results before any payout", async () => {
  const id = await submit("13"); money.pay.mockClear();
  await expect(claimTemplateBounty(task, id, "14")).rejects.toThrow();
  await queryStrict("UPDATE asset SET visibility='private' WHERE id=$1", [id]);
  await expect(claimTemplateBounty(task, id, "13")).rejects.toThrow();
  expect(money.pay).not.toHaveBeenCalled();
});
it("gives a single atomic winner to concurrent completed submissions", async () => {
  const ids = await Promise.all([submit("15"), submit("16")]);
  const rows = await queryStrict<{ winner_user_id: string; winner_resource_id: string }>("SELECT winner_user_id,winner_resource_id::text FROM template_bounty WHERE asset_id=$1", [task]);
  expect(rows).toHaveLength(1); expect(["15", "16"]).toContain(rows[0].winner_user_id);
  expect(ids).toContain(rows[0].winner_resource_id);
  const codes = new Set(money.pay.mock.calls.map(call => call[0].code));
  expect(codes.size).toBe(1);
});
