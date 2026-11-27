import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import neo4j from "neo4j-driver";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import { queryStrict } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { createTemplateResourceRoutes } from "./template-resource-routes.js";
import type { TemplateResourceGraph } from "./template-resource-store.js";

// Explicit opt-in: real local Neo4j plus an isolated PostgreSQL schema.
const live = process.env.SKOOB_TEMPLATE_RESOURCE_LIVE === "1";
const runId = `template-smoke-${randomUUID()}`;
const revisions = new Set<string>();
let pg: PgCatalogSchema;
let driver: ReturnType<typeof neo4j.driver>;
let graph: TemplateResourceGraph;
let app: Hono;
let browserUser = `${runId}-author`;
let browserAdmin = false;

beforeAll(async () => {
  if (!live) return;
  const uri = process.env.SKOOB_NEO4J_URI ?? "bolt://127.0.0.1:7687";
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(uri).hostname)) throw new Error("Live smoke only accepts a local Neo4j host");
  driver = neo4j.driver(uri, neo4j.auth.basic(process.env.SKOOB_NEO4J_USER ?? "neo4j", process.env.SKOOB_NEO4J_PASSWORD ?? ""));
  await driver.verifyConnectivity();
  pg = await createPgCatalogSchema("template_live");
  graph = {
    async executeRead<T>(cypher: string, params?: Record<string, unknown>) {
      const session = driver.session();
      try { return (await session.run(cypher, params)).records.map(row => row.toObject()) as T[]; }
      finally { await session.close(); }
    },
    async executeWrite(cypher, params) {
      if (typeof params?.revisionId === "string") revisions.add(params.revisionId);
      const session = driver.session();
      try { return await session.run(cypher, params); }
      finally { await session.close(); }
    },
  };
  app = new Hono();
  app.use("*", cors({ origin: ["http://localhost:19003", "http://127.0.0.1:19003", "http://127.0.0.1:19004"], credentials: true }));
  if (process.env.SKOOB_TEMPLATE_RESOURCE_UI_SMOKE === "1") {
    app.get("/api/v1/account/status", c => c.json({ loggedIn: true, user: { username: "Local smoke", email: "smoke@example.invalid", platformAdmin: browserAdmin }, expiresAt: null, sub2apiUrl: null }));
    app.get("/api/v1/account/membership", c => c.json({ loggedIn: true, isMember: false, entitlements: [], stale: false, plan: null, expiresAt: null }));
  }
  app.route("/", createTemplateResourceRoutes({
    graph: async () => graph,
    identity: async c => ({ loggedIn: true, userId: c.req.header("X-Template-Test-User") ?? browserUser, accessToken: null, user: null }),
    isAdmin: async c => c.req.header("X-Template-Test-Admin") === "1" || browserAdmin,
  }));
}, 60_000);

afterAll(async () => {
  if (!live) return;
  if (driver) {
    const session = driver.session();
    try { await session.run("MATCH (n:TemplateResourceRevision) WHERE n.revision_id IN $ids DETACH DELETE n", { ids: [...revisions] }); }
    finally { await session.close(); await driver.close(); }
  }
  if (pg) await pg.cleanup();
});

it.runIf(live)("imports all four examples through real PG and Neo4j, shares, pins and roundtrips across route instances", async () => {
  for (const [index, name] of ["hot-blooded-protagonist", "farming-management", "wise-mentor", "mystery-investigation"].entries()) {
    const bundle = JSON.parse(await readFile(new URL(`../../../web/public/template-examples/${name}.json`, import.meta.url), "utf8"));
    bundle.sourceId = `${runId}-${name}`;
    const official = index >= 2;
    const headers = { "content-type": "application/json", ...(official ? { "X-Template-Test-Admin": "1" } : {}) };
    const saved = await app.request("/api/v1/template-resources", { method: "POST", headers, body: JSON.stringify({ bundle, official }) });
    expect(saved.status, await saved.clone().text()).toBe(201);
    const { resource } = await saved.json();
    expect(resource.state).toBe("ready");
    const stored = await queryStrict<{ content: string }>("SELECT content FROM asset_content WHERE asset_id=$1 AND path='template.md'", [resource.assetId]);
    expect(stored[0]?.content).toBe(bundle.content);
    const graphRows = await graph.executeRead<{ bundle: string }>("MATCH (n:TemplateResourceRevision {asset_id:$id,owner_id:$owner}) RETURN n.bundle_json AS bundle", { id: resource.assetId, owner: resource.ownerId });
    expect(JSON.parse(graphRows[0]!.bundle).content).toBe(bundle.content);
    const readerHeaders = { "X-Template-Test-User": `${runId}-reader`, "content-type": "application/json" };
    expect((await app.request(`/api/v1/template-resources/${resource.assetId}`, { headers: readerHeaders })).status).toBe(404);
    expect((await app.request(`/api/v1/template-resources/${resource.assetId}/visibility`, { method: "PUT", headers, body: JSON.stringify({ visibility: "public" }) })).status).toBe(200);
    if (!official) {
      const reviewed = await app.request(`/api/v1/template-resources/${resource.assetId}/review`, { method: "PUT", headers: { ...headers, "X-Template-Test-Admin": "1" }, body: JSON.stringify({ reviewStatus: "approved" }) });
      expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    }
    const used = await app.request(`/api/v1/template-resources/${resource.assetId}/use`, { method: "POST", headers: readerHeaders, body: JSON.stringify({ version: 1 }) });
    expect(used.status).toBe(200);
    expect(await used.json()).toMatchObject({ reference: { assetId: resource.assetId, version: 1 }, content: bundle.content });
    const duplicate = await app.request("/api/v1/template-resources", { method: "POST", headers, body: JSON.stringify({ bundle, official }) });
    expect(duplicate.status).toBe(200);
    const exported = await app.request(`/api/v1/template-resources/${resource.assetId}/export?version=1`, { headers: readerHeaders });
    expect(exported.status).toBe(200);
    // A fresh application instance has no process-local import registry.
    const fresh = createTemplateResourceRoutes({ graph: async () => graph, identity: async () => ({ loggedIn: true, userId: `${runId}-reader`, user: null, accessToken: null }), isAdmin: async () => false });
    const imported = await fresh.request("/api/v1/template-resources", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundle: await exported.json() }) });
    expect(imported.status).toBe(201);
    expect((await imported.json()).resource.assetId).not.toBe(resource.assetId);
  }
}, 60_000);

it.runIf(live && process.env.SKOOB_TEMPLATE_RESOURCE_UI_SMOKE === "1")("serves an isolated local API for browser acceptance", async () => {
  let done!: () => void;
  const finished = new Promise<void>(resolve => { done = resolve; });
  const browserApp = new Hono();
  browserApp.post("/__test/identity", async c => {
    const input = await c.req.json();
    browserAdmin = input.admin === true;
    browserUser = `${runId}-${input.reader ? "reader" : "author"}`;
    return c.json({ ok: true });
  });
  browserApp.post("/__test/finish", c => { done(); return c.json({ ok: true }); });
  browserApp.route("/", app);
  const server = serve({ fetch: browserApp.fetch, hostname: "127.0.0.1", port: 4579 });
  console.log("Template smoke API ready on 127.0.0.1:4579; isolated test schema, test identities, no model calls.");
  try { await finished; } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}, 600_000);
