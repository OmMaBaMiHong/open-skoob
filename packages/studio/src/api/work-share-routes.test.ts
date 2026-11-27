import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closePool, queryStrict, upsertAgent } from "@skoob/core/db";
import { createWorkShareRoutes } from "./work-share-routes.js";
import type { StudioTianwangRuntime } from "./tianwang-runtime.js";
import { readWorkShareGraph } from "./work-share-graph.js";
import { pickShareLandingTemplate, resolveShareLandingTemplate, shareLandingUrl } from "../../../web/src/lib/share-landing.js";

afterAll(closePool);

describe("work sharing projections", () => {
  it("selects all templates and keeps the selected style in the copied URL", () => {
    expect([0, .34, .99].map(n => pickShareLandingTemplate(() => n))).toEqual(["a", "b", "c"]);
    for (const template of ["a", "b", "c"] as const) {
      const url = new URL(shareLandingUrl("https://example.com", "/share/book/token", template));
      expect(resolveShareLandingTemplate(url.search, "token")).toBe(template);
    }
    expect(resolveShareLandingTemplate("?template=unknown", "same-token")).toBe(resolveShareLandingTemplate("", "same-token"));
  });

  it("reads all graph nodes without sampling or cross-graph endpoints", async () => {
    const nodes = Array.from({ length: 1301 }, (_, i) => ({ id: String(i), name: `角色${i}`, kind: "Character" }));
    const graph = await readWorkShareGraph({ executeRead: async <T>(query: string, params?: Record<string, unknown>) => {
      expect(params).toEqual({ graphId: "this-book" });
      expect(query).not.toMatch(/LIMIT/i);
      expect(query).toContain("(a:Entity {graph_id:$graphId})-[r]->(b:Entity {graph_id:$graphId})");
      expect(query).not.toContain("{.*");
      return [{ nodes, edges: [] }] as T[];
    } }, "this-book");
    expect(graph.nodes).toHaveLength(1301);
  });

  it("binds anonymous graph and complete dossiers to token source and book", async () => {
    const slug = `work-share-${randomUUID()}`, token = randomBytes(16).toString("hex");
    const [asset] = await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title,origin,lifecycle,visibility) VALUES('book',$1,'分享投影测试','deconstructed','ready','public') RETURNING id::text", [slug]);
    await queryStrict("INSERT INTO decon_share_token(token,asset_id,slug,source) VALUES($1,$2,$3,'deconstruction')", [token, asset.id, slug]);
    const fields = Array.from({ length: 12 }, (_, i) => ({ label: `字段${i}`, value: `内容${i}` }));
    const relations = Array.from({ length: 15 }, (_, i) => ({ name: `关系${i}`, evidence: [`依据${i}`] }));
    const app = createWorkShareRoutes({ tianwangRuntime: {
      readShareGraph: async (id, source) => { expect(id).toBe(slug); expect(source).toBe("decon"); return { nodes: [], edges: [], capturedAt: "now" }; },
      readEntityDossier: async (id, entityId) => { expect(id).toBe(slug); return entityId === "owned" ? { sections: [{ title: "人物", fields }], relations } : null; },
    } as unknown as StudioTianwangRuntime });
    const base = `/api/v1/share/decon/${token}/presentation`;
    expect((await app.request(`${base}/graph`)).status).toBe(200);
    const dossier = await (await app.request(`${base}/dossier?entityId=owned`)).json();
    expect(dossier.sections[0].fields).toHaveLength(12);
    expect(dossier.relations).toHaveLength(15);
    expect(dossier.relations[14].evidence).toEqual(["依据14"]);
    expect((await app.request(`${base}/dossier?entityId=other-book`)).status).toBe(404);
    expect((await app.request(`/api/v1/share/book/${token}/presentation/graph`)).status).toBe(404);
    await queryStrict("DELETE FROM decon_share_token WHERE token=$1", [token]);
    expect((await app.request(`${base}/graph`)).status).toBe(404);
    await queryStrict("DELETE FROM asset WHERE id=$1", [asset.id]);
  });

  it("exposes written-book profile fields while rejecting another book's agent", async () => {
    const slug = `written-share-${randomUUID()}`, token = randomBytes(16).toString("hex");
    await queryStrict("INSERT INTO book(slug,title,config) VALUES($1,'原创分享测试',$2::jsonb)", [slug, JSON.stringify({ tianyanGraphId: "written-graph" })]);
    await queryStrict("INSERT INTO decon_share_token(token,asset_id,slug,source) VALUES($1,0,$2,'book')", [token, slug]);
    const own = await upsertAgent({ name: "林舟", origin: `book:${slug}`, persona: "沉静", goal: "寻找旧友", abilities: "辨认星图", behavior: "先观察后行动" });
    const other = await upsertAgent({ name: "外书角色", origin: `book:other-${slug}`, bio: "不应公开" });
    const app = createWorkShareRoutes({ tianwangRuntime: { readShareGraph: async (id: string, source: string) => {
      expect(id).toBe("written-graph"); expect(source).toBe("book"); return { nodes: [], edges: [], capturedAt: "now" };
    } } as unknown as StudioTianwangRuntime });
    const base = `/api/v1/share/book/${token}/presentation`;
    const roster = await (await app.request(`${base}/characters`)).json();
    expect(roster.total).toBe(1); expect(roster.items[0].entityId).toBe(own.uid);
    const response = await app.request(`${base}/dossier?entityId=${own.uid}`);
    const text = await response.text();
    expect(response.status).toBe(200); expect(text).toContain("先观察后行动"); expect(text).toContain("寻找旧友"); expect(text).not.toContain("ownerUserId");
    expect((await app.request(`${base}/dossier?entityId=${other.uid}`)).status).toBe(404);
    expect((await app.request(`${base}/graph`)).status).toBe(200);
    await queryStrict("DELETE FROM decon_share_token WHERE token=$1", [token]);
    await queryStrict("DELETE FROM agent WHERE uid=ANY($1)", [[own.uid, other.uid]]);
    await queryStrict("DELETE FROM book WHERE slug=$1", [slug]);
  });
});
