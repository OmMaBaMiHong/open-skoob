import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { registerAgentTemplateReadRoutes } from "./agent-template-routes.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
vi.mock("./auth-context.js", () => ({ identityOf: async (c: any) => ({ userId: c.req.header("x-test-user") ?? null, loggedIn: Boolean(c.req.header("x-test-user")) }) }));
let pg: PgCatalogSchema;
const read = vi.fn(async (sql: string, params: Record<string, unknown>) => [{ t: {
  id: params.id ?? "mine", name: "我的分身", zh_name: "我的分身", domain: "concept", keywords: [],
  ...(sql.includes("AS t") ? {} : { content: "完整人物设定" }),
} }]);
const graph = vi.fn(async () => ({ executeRead: read }) as never);
const app = new Hono(); registerAgentTemplateReadRoutes(app, graph);
beforeAll(async () => {
  pg = await createPgCatalogSchema("agent_template_cards");
  await pg.pool.query(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status)
    VALUES('agent','mine','我的分身','owner','private','pending'),('agent','other','别人分身','other','private','pending'),('agent','public-card','公开分身','other','public','approved')`);
}, 60_000);
beforeEach(() => { read.mockClear(); graph.mockClear(); });
afterAll(async () => { await pg?.cleanup(); });
it("scopes the graph directory before reading metadata and omits template bodies", async () => {
  const response = await app.request("/api/v1/agent-templates", { headers: { "x-test-user": "owner" } });
  expect(response.status).toBe(200);
  expect((await response.json() as any).templates[0]).toMatchObject({ id: "mine", isMine: true });
  expect(read).toHaveBeenCalledOnce();
  const [sql, params] = read.mock.calls[0];
  expect(sql).toContain("t.id IN $ids"); expect(sql).toContain("t{.id"); expect(sql).not.toContain(".content");
  expect(params.ids).toContain("mine"); expect(params.ids).not.toContain("other");
});
it("queries only the current owner's templates for the personal list", async () => {
  const response = await app.request("/api/v1/agent-templates?summary=1&scope=mine", { headers: { "x-test-user": "owner" } });
  expect(response.status).toBe(200); expect(read.mock.calls[0][1]).toEqual({ ids: ["mine"] });
});
it("reads the selected template body and refuses another owner's private template before accessing Neo4j", async () => {
  const response = await app.request("/api/v1/agent-templates/mine", { headers: { "x-test-user": "owner" } });
  expect(response.status).toBe(200); expect((await response.json() as any).template.content).toBe("完整人物设定");
  expect(read.mock.calls[0][1]).toEqual({ id: "mine" });
  read.mockClear(); graph.mockClear();
  expect((await app.request("/api/v1/agent-templates/other", { headers: { "x-test-user": "owner" } })).status).toBe(404);
  expect(graph).not.toHaveBeenCalled();
});
