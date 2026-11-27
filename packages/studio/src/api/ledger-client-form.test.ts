import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
vi.mock("./runtime-env.js", async importOriginal => ({ ...(await importOriginal<typeof import("./runtime-env.js")>()), isLocalService: () => true }));
import { Hono } from "hono";
import { queryStrict } from "@skoob/core/db";
import { setCredentialResolver } from "@skoob/core";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { currentIdentity, identityMiddleware } from "./auth-context.js";
import { predefinedBountyBooks, registerPredefinedBountyRoutes, seedPredefinedBounties } from "./predefined-book-bounty.js";
import { registerTemplateBountyRoutes } from "./template-bounty.js";
import { saveTemplateResource } from "./template-resource-store.js";

interface Call { url: string; method: string; headers: Record<string, string>; body?: any }
const calls: Call[] = [];
let responder: (call: Call) => { status: number; body: any };
let pg: PgCatalogSchema;
const auth = { Authorization: "Bearer client-token", "X-Skoob-User": "7", "Content-Type": "application/json" };
const nodes = new Map<string, Record<string, unknown>>();
const graph = {
  async executeWrite(_sql: string, params: Record<string, unknown> = {}) {
    nodes.set(String(params.revisionId), { ...params });
    return [];
  },
  async executeRead<T>(_sql: string, params: Record<string, unknown> = {}): Promise<T[]> {
    const row = nodes.get(String(params.revisionId)); return row ? [row as T] : [];
  },
};

beforeAll(async () => {
  pg = await createPgCatalogSchema("ledger_client", { reuseSessionRole: true, pruneStale: false });
  process.env.SKOOB_CLOUD_ORIGIN = "https://cloud.test";
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
    const call: Call = { url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const result = responder(call);
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { "content-type": "application/json" } });
  }));
}, 60_000);
beforeEach(async () => {
  await pg.truncateAll();
  calls.length = 0;
  responder = () => ({ status: 200, body: {} });
  setCredentialResolver({ hasIdentity: () => Boolean(currentIdentity().userId), userId: () => currentIdentity().userId, apiKey: async () => null });
});
afterAll(async () => { vi.unstubAllGlobals(); delete process.env.SKOOB_CLOUD_ORIGIN; setCredentialResolver(null); await pg?.cleanup(); });

function clientApp() {
  const app = new Hono();
  app.use("*", identityMiddleware);
  registerPredefinedBountyRoutes(app);
  registerTemplateBountyRoutes(app, { graph: async () => graph });
  return app;
}

it("client form never seeds or writes the local ledger and reads tasks from the cloud with the user token", async () => {
  expect(await seedPredefinedBounties()).toBe(0);
  expect(calls).toHaveLength(0);
  responder = () => ({ status: 200, body: { tasks: [{ id: "95", slug: "douluo_dalu", title: "斗罗大陆", author: "唐家三少", claimed: false }] } });
  const app = clientApp();
  const tasks = await app.request("/api/v1/platform/reward-tasks", { headers: auth });
  expect(tasks.status).toBe(200);
  expect((await tasks.json() as { tasks: { id: string }[] }).tasks[0]!.id).toBe("95");
  expect(calls[0]!.url).toBe("https://cloud.test/api/v1/platform/reward-tasks");
  expect(calls[0]!.headers.authorization).toBe("Bearer client-token");
  responder = () => ({ status: 200, body: { bounty: { amountYuan: 1, status: "eligible" } } });
  const state = await app.request("/api/v1/template-bounties/5", { headers: auth });
  expect((await state.json() as { bounty: { status: string } }).bounty.status).toBe("eligible");
  expect(calls[1]!.url).toBe("https://cloud.test/api/v1/template-bounties/5");
  responder = () => ({ status: 200, body: { bounties: [{ asset_id: "5", type: "genre", amount_yuan: "1", winner_resource_id: null, winner_user_id: null, paid_at: null }] } });
  const list = await app.request("/api/v1/template-bounties", { headers: auth });
  expect(list.status).toBe(200);
  expect((await list.json() as { bounties: { asset_id: string }[] }).bounties[0]!.asset_id).toBe("5");
  expect(calls[2]!.url).toBe("https://cloud.test/api/v1/template-bounties");
  responder = () => ({ status: 200, body: { tasks: [{ id: "95", slug: "douluo_dalu", title: "斗罗大陆", author: "唐家三少", claimed: false }] } });
  expect(await predefinedBountyBooks()).toHaveLength(1);
});

it("client book claim reports local completion facts then claims on the cloud, never writing a local winner", async () => {
  await queryStrict(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,normalized_encoding,original_sha256,canonical_sha256,original_file_name,chapter_count,owner_user_id)
    VALUES ('source-9','book','author','utf-8','utf-8',$1,$1,'book.txt',100,'7')`, ["d".repeat(64)]);
  const [asset] = await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title,creator_user_id,visibility,graph_id) VALUES ('book','source-9','book','7','public','source-9') RETURNING id::text", []);
  await queryStrict(`INSERT INTO book_catalog(slug,title,asset_id,graph_id,source_blob_key,agent_count,stage,deconstruction_status,deconstructed_at,deconstructed_by,book_chapters,scope_chapters,audit_report)
    VALUES ('source-9','book',$1,'source-9','test-source',1,'ready','ready',now(),'7',100,100,'{"passed":true,"completion":{"assetsProcessed":true,"bookChapters":100,"analyzedChapters":100}}')`, [asset!.id]);
  responder = call => call.url.endsWith("/reward-report")
    ? { status: 200, body: { bounty: { amountYuan: 5, status: "pending" } } }
    : { status: 200, body: { bounty: { amountYuan: 5, status: "paid" } } };
  const app = clientApp();
  const claim = await app.request("/api/v1/deconstructions/source-9/reward", { method: "POST", headers: auth });
  expect(claim.status).toBe(200);
  expect((await claim.json() as { bounty: { status: string } }).bounty.status).toBe("paid");
  expect(calls.map(call => [call.method, call.url])).toEqual([
    ["GET", "https://cloud.test/api/v1/platform/reward-state?sourceId=source-9"],
    ["POST", "https://cloud.test/api/v1/platform/reward-report"],
    ["POST", "https://cloud.test/api/v1/deconstructions/source-9/reward"],
  ]);
  expect(calls[1]!.body).toMatchObject({ sourceId: "source-9", sourceSha256: "d".repeat(64), chapterCount: 100, completed: true, public: true });
  expect(calls[1]!.headers.authorization).toBe("Bearer client-token");
  expect(calls[2]!.headers["x-skoob-user"]).toBe("7");
  const [local] = await queryStrict<{ winner: string | null }>("SELECT winner_source_id AS winner FROM predefined_book_bounty", []);
  expect(local).toBeUndefined();
});

it("client template claim registers the finished bundle on the cloud and claims with the cloud resource id", async () => {
  const [shell] = await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES ('genre','bounty-shell','末日种田流','platform','public') RETURNING id::text", []);
  await queryStrict("INSERT INTO template_bounty(asset_id,type,amount_yuan) VALUES ($1,'genre',1)", [shell!.id]);
  const saved = await saveTemplateResource({ schemaVersion: 1, type: "genre", sourceId: `bounty:${shell!.id}`, name: "末日种田流",
    summary: "资源短缺下的末日种田与建设写法。", tags: [], applicability: "适用于末日危机下的长期经营和社区建设故事。",
    content: "## 适用题材\n末日灾害让粮食、水和种子稀缺。\n## 核心推进机制\n每章明确一种资源缺口，通过协作解决，再展示收益和新代价。\n" + "禁止凭空增加产量；任何升级都要消耗工时、水和库存，并影响人物的选择。".repeat(6), source: {} },
  { ownerId: "7", official: false, draft: false, graph });
  expect(saved.ok, JSON.stringify(saved)).toBe(true);
  if (!saved.ok) return;
  await queryStrict("UPDATE asset SET visibility='public',review_status='approved' WHERE id=$1", [saved.resource.assetId]);
  responder = call => call.url.endsWith("/report")
    ? { status: 200, body: { resourceId: "900" } }
    : { status: 200, body: { bounty: { amountYuan: 1, status: "paid" } } };
  const app = clientApp();
  const claim = await app.request(`/api/v1/template-bounties/${shell!.id}/reward`, { method: "POST", headers: auth, body: JSON.stringify({ resourceId: saved.resource.assetId }) });
  expect(claim.status).toBe(200);
  expect(calls.map(call => call.url)).toEqual([
    `https://cloud.test/api/v1/template-bounties/${shell!.id}/report`,
    `https://cloud.test/api/v1/template-bounties/${shell!.id}/reward`,
  ]);
  expect(calls[0]!.body.bundle.sourceId).toBe(`bounty:${shell!.id}`);
  expect(calls[1]!.body).toEqual({ resourceId: "900" });
  const [local] = await queryStrict<{ winner: string | null }>("SELECT winner_resource_id AS winner FROM template_bounty", []);
  expect(local!.winner).toBeNull();
});

it("cloud ledger outage surfaces as 502 CLOUD_UNAVAILABLE and cloud-only endpoints stay unregistered on the client", async () => {
  responder = () => { throw new Error("offline"); };
  const app = clientApp();
  const claim = await app.request("/api/v1/deconstructions/source-9/reward", { method: "POST", headers: auth });
  expect(claim.status).toBe(502);
  expect((await claim.json() as { error: { code: string } }).error.code).toBe("CLOUD_UNAVAILABLE");
  const state = await app.request("/api/v1/template-bounties/5", { headers: auth });
  expect(state.status).toBe(502);
  expect((await app.request("/api/v1/template-bounties", { headers: auth })).status).toBe(502);
  responder = () => ({ status: 200, body: {} });
  expect((await app.request("/api/v1/platform/reward-state?sourceId=x", { headers: auth })).status).toBe(404);
  expect((await app.request("/api/v1/platform/reward-tasks/1/verification-start", { method: "POST", headers: auth, body: "{}" })).status).toBe(404);
});