import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { queryStrict, requirePool } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { createTemplateResourceRoutes } from "./template-resource-routes.js";
import { TemplateResourceBundleSchema, templateResourceReadiness, templateResourceEvolution, templateResourceDigest, templateResourceSecurityIssue } from "./template-resource-bundle.js";
import type { TemplateResourceGraph } from "./template-resource-store.js";
import { listTemplateResourceCards } from "./template-resource-store.js";

class MemoryTemplateGraph implements TemplateResourceGraph {
  readonly nodes = new Map<string, { revisionId: string; namespace: string; revision: string; bundleJson: string }>();
  readonly executeWrite = vi.fn(async (_cypher: string, params: Record<string, unknown> = {}) => {
    if (this.failWrites > 0) {
      this.failWrites -= 1;
      throw new Error("graph offline");
    }
    const revisionId = String(params.revisionId);
    if (!this.nodes.has(revisionId)) this.nodes.set(revisionId, {
      revisionId,
      namespace: String(params.namespace),
      revision: String(params.revision),
      bundleJson: String(params.bundleJson),
    });
    return [];
  });
  readonly executeRead = vi.fn(async (_cypher: string, params: Record<string, unknown> = {}) => {
    if (this.failReads > 0) {
      this.failReads -= 1;
      throw new Error("graph read unavailable");
    }
    const node = this.nodes.get(String(params.revisionId));
    return node ? [node] : [];
  });
  failWrites = 0;
  failReads = 0;
}

const graph = new MemoryTemplateGraph();
const app = createTemplateResourceRoutes({
  graph: async () => graph,
  isAdmin: async (c) => c.req.header("x-test-admin") === "yes",
});
let pg: PgCatalogSchema;

const headers = (owner: string) => ({ Authorization: "Bearer template-resource-test", "X-Skoob-User": owner, "Content-Type": "application/json" });
const adminHeaders = { Authorization: "Bearer template-resource-admin", "X-Test-Admin": "yes", "Content-Type": "application/json" };

it("reads original profile sections without changing canonical content or granting experience", () => {
  const original = TemplateResourceBundleSchema.parse({ ...bundle("advisor", "v1", "agent"),
    content: "## 动机\n帮助作者\n## 性格与行为边界\n耐心，不替作者决定\n## 能力代价\n分析关系，不能推断现实人格\n## 声音样例\n先核对依据，再给建议" });
  const digest = templateResourceDigest(original);
  expect(templateResourceEvolution(original).stage).toBe(1);
  expect(templateResourceDigest(original)).toBe(digest);
  expect(templateResourceEvolution(TemplateResourceBundleSchema.parse(bundle())).stage).toBeNull();
  expect(templateResourceSecurityIssue({ ...original, profile: { evolution: { stage: 3 }, userMemory: { experiences: 99 } } })).toBeTruthy();
});
it("recognizes the existing complete archetype format without inventing lived experience", async () => {
  const content = await readFile(new URL("../../../core/archetypes/protagonist.md", import.meta.url), "utf8");
  const original = TemplateResourceBundleSchema.parse({ ...bundle("legacy-protagonist", "v1", "agent"), name: "热血主角", content });
  expect(templateResourceEvolution(original).stage).toBe(1);
});

function bundle(sourceId = "source-A", contentSuffix = "v1", type: "genre" | "agent" | "setting" = "genre") {
  const labels = type === "genre"
    ? [["適用題材", "適用范围是仙侠与成长故事"], ["核心推进机制", "冲突逐层升级并推动人物作出不可逆选择"]]
    : type === "agent"
      ? [["动机", "角色希望保护家人并证明自己的判断"], ["能力代价", "每次使用力量都会损失一段重要记忆"]]
      : [["核心属性", "遗迹会记录进入者的记忆并改变空间结构"], ["作用与限制", "只在月夜开启，无法带出其中的物品"]];
  const content = `${labels.map(([heading, text]) => `## ${heading}\n${text}`).join("\n\n")}\n\n${contentSuffix}。${"用于创作的具体行为边界和叙事例子。".repeat(8)}`;
  return {
    schemaVersion: 1,
    type,
    sourceId,
    name: `${type} ${sourceId}`,
    summary: "可复用的创作模板，说明主要用途。",
    applicability: "适用于仙侠成长故事中的长期创作阶段。",
    tags: ["成长", type],
    content,
    source: { author: "Skoob", url: "", license: "CC0-1.0", upstreamVersion: "2026-09-26" },
  };
}

const post = (owner: string, data: unknown) => app.request("/api/v1/template-resources", { method: "POST", headers: headers(owner), body: JSON.stringify(data) });
async function linkedSkill(ownerId: string) {
  const id = (await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id) VALUES('skill',$1,'角色分析方法',$2) RETURNING id::text", [`method-${Date.now()}`, ownerId])).rows[0].id;
  await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md','读取原文中的角色行动，再说明判断依据。')", [id]);
  return id;
}
async function storedResource(assetId: string) {
  return {
    asset: (await pg.pool.query("SELECT to_jsonb(a) AS data FROM asset a WHERE id=$1", [assetId])).rows,
    versions: (await pg.pool.query("SELECT version,content FROM asset_version WHERE asset_id=$1 ORDER BY version", [assetId])).rows,
    files: (await pg.pool.query("SELECT path,content FROM asset_content WHERE asset_id=$1 ORDER BY path", [assetId])).rows,
  };
}

async function waitForAdvisoryWaiters(lockKey: string, count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await pg.pool.query<{ count: string }>(
      `WITH lock_key AS (SELECT hashtextextended($1,0) AS key)
       SELECT count(*)::text AS count FROM pg_locks l, lock_key k
        WHERE l.locktype='advisory' AND NOT l.granted AND l.objsubid=1
          AND l.classid::bigint=((k.key >> 32) & 4294967295)
          AND l.objid::bigint=(k.key & 4294967295)`, [lockKey],
    );
    if (Number(result.rows[0]?.count ?? 0) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${count} advisory lock waiter(s).`);
}

function capPgPoolAtOneCheckedOutClient(pool: PgCatalogSchema["pool"]): () => void {
  type Client = {
    query<T = unknown>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[] }>;
    release(error?: Error): void;
  };
  type PoolMethods = {
    connect(): Promise<Client>;
    query<T = unknown>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[] }>;
  };
  const target = pool as unknown as PoolMethods;
  const originalConnect = target.connect.bind(pool);
  const originalQuery = target.query.bind(pool);
  let occupied = false;
  const waiters: Array<() => void> = [];
  const takeSlot = async (): Promise<void> => {
    if (!occupied) {
      occupied = true;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error("Single-connection test pool acquisition timed out."));
      }, 350);
      waiters.push(waiter);
    });
  };
  const releaseSlot = () => {
    const next = waiters.shift();
    if (next) next();
    else occupied = false;
  };
  const connect = async (): Promise<Client> => {
    await takeSlot();
    try {
      const client = await originalConnect();
      const release = client.release.bind(client);
      let released = false;
      client.release = (error?: Error) => {
        if (released) return;
        released = true;
        release(error);
        releaseSlot();
      };
      return client;
    } catch (error) {
      releaseSlot();
      throw error;
    }
  };
  target.connect = connect;
  target.query = async <T>(sql: string, params?: readonly unknown[]) => {
    const client = await connect();
    try { return await client.query<T>(sql, params); }
    finally { client.release(); }
  };
  return () => {
    target.connect = originalConnect;
    target.query = originalQuery;
  };
}

describe.runIf(Boolean(process.env.SKOOB_DATABASE_URL))("template resource routes", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("template-resources"); }, 60_000);
  beforeEach(async () => { await pg.truncateAll(); graph.nodes.clear(); graph.executeWrite.mockClear(); graph.executeRead.mockClear(); graph.failWrites = 0; graph.failReads = 0; });
  afterAll(async () => { await pg?.cleanup(); });

  it("lists metadata in one query, preserves owner and published-version boundaries, and loads content only in detail", async () => {
    const created = (await (await post("alice", { bundle: bundle("cards"), originalText: "raw upload" })).json()).resource;
    await post("bob", { bundle: bundle("private-bob") });
    await app.request(`/api/v1/template-resources/${created.assetId}/visibility`, { method: "PUT", headers: headers("alice"), body: JSON.stringify({ visibility: "public" }) });
    await app.request(`/api/v1/template-resources/${created.assetId}/review`, { method: "PUT", headers: adminHeaders, body: JSON.stringify({ reviewStatus: "approved" }) });
    await post("alice", { bundle: { ...bundle("cards", "draft-v2"), name: "新版草稿" }, assetId: created.assetId, draft: true });
    const query = vi.spyOn(requirePool(), "query");
    try {
      const cards = await listTemplateResourceCards({ type: "genre", scope: "public", userId: null });
      expect(query).toHaveBeenCalledOnce();
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ assetId: created.assetId, name: created.name, version: 1, currentVersion: 1 });
      expect(cards[0]).not.toHaveProperty("bundle");
      expect(cards[0]).not.toHaveProperty("originalText");
      query.mockClear();
      expect(await listTemplateResourceCards({ type: "genre", scope: "mine", userId: "alice" })).toEqual([expect.objectContaining({ assetId: created.assetId, name: "新版草稿", state: "draft", currentVersion: 1 })]);
      expect(query).toHaveBeenCalledOnce();
    } finally { query.mockRestore(); }
    expect((await app.request("/api/v1/template-resources?type=genre&scope=mine&summary=1")).status).toBe(401);
    expect((await (await app.request("/api/v1/template-resources?type=genre&scope=public&summary=1")).json()).items[0]).not.toHaveProperty("bundle");
    expect((await (await app.request(`/api/v1/template-resources/${created.assetId}`)).json()).resource.bundle.content).toBe(created.bundle.content);
  });

  it("persists a ready version, exports it, deduplicates canonical retries, and isolates private owners", async () => {
    expect(templateResourceReadiness(TemplateResourceBundleSchema.parse(bundle()))).toEqual({ ready: true, missing: [] });
    const first = await post("alice", { bundle: bundle() });
    expect(first.status, JSON.stringify(await first.clone().json())).toBe(201);
    const created = await first.json();
    expect(created.resource).toMatchObject({ state: "ready", ownerId: "alice", version: 1, currentVersion: 1 });

    const reordered = { ...bundle(), source: { license: "CC0-1.0", upstreamVersion: "2026-09-26", url: "", author: "Skoob" } };
    const duplicate = await post("alice", { bundle: reordered });
    expect(duplicate.status).toBe(200);
    expect((await duplicate.json()).resource.assetId).toBe(created.resource.assetId);
    expect(graph.executeWrite).toHaveBeenCalledTimes(1);
    expect(await queryStrict("SELECT id FROM asset_version WHERE asset_id=$1", [created.resource.assetId])).toHaveLength(1);
    expect(await queryStrict("SELECT path FROM asset_content WHERE asset_id=$1 ORDER BY path", [created.resource.assetId])).toEqual([
      { path: "template-resource.json" }, { path: "template.md" },
    ]);

    expect((await app.request(`/api/v1/template-resources/${created.resource.assetId}`, { headers: headers("bob") })).status).toBe(404);
    expect((await app.request(`/api/v1/template-resources/${created.resource.assetId}`, { headers: headers("alice") })).status).toBe(200);
    expect((await app.request(`/api/v1/template-resources?type=genre&scope=mine`, { headers: headers("bob") })).status).toBe(200);
  });

  it("keeps failed candidates retryable, preserves the previous public version, and reuses a committed version after readback failure", async () => {
    const initial = await post("alice", { bundle: bundle("recover") });
    const v1 = (await initial.json()).resource;
    expect((await app.request(`/api/v1/template-resources/${v1.assetId}/visibility`, {
      method: "PUT", headers: headers("alice"), body: JSON.stringify({ visibility: "public" }),
    })).status).toBe(200);
    const approved = await app.request(`/api/v1/template-resources/${v1.assetId}/review`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ reviewStatus: "approved" }),
    });
    expect((await approved.json()).resource.reviewStatus).toBe("approved");

    graph.failWrites = 1;
    const failedOriginalText = '{"schemaVersion":1,"discardedImportField":"kept for retry"}';
    const failed = await post("alice", { bundle: bundle("recover", "v2"), assetId: v1.assetId, originalText: failedOriginalText });
    expect(failed.status).toBe(503);
    expect((await failed.json()).resource).toMatchObject({ state: "failed", currentVersion: 1, originalText: failedOriginalText });
    expect(await queryStrict("SELECT version FROM asset WHERE id=$1", [v1.assetId])).toEqual([{ version: 1 }]);
    const publicCurrent = await app.request(`/api/v1/template-resources/${v1.assetId}`);
    expect(publicCurrent.status).toBe(200);
    expect((await publicCurrent.json()).resource).toMatchObject({ state: "ready", version: 1, currentVersion: 1 });

    const retry = await app.request(`/api/v1/template-resources/${v1.assetId}/retry`, { method: "POST", headers: headers("alice") });
    expect(retry.status).toBe(200);
    expect((await retry.json()).resource).toMatchObject({ state: "ready", version: 2, currentVersion: 2, originalText: failedOriginalText });
    const old = await app.request(`/api/v1/template-resources/${v1.assetId}?version=1`, { headers: headers("alice") });
    expect((await old.json()).resource.bundle.content).toBe(bundle("recover").content);

    const committedBundle = bundle("post-commit-readback");
    const { saveTemplateResource } = await import("./template-resource-store.js");
    const committed = await saveTemplateResource(committedBundle, {
      ownerId: "carol", graph,
      postPromoteReadback: async () => null,
    });
    expect(committed).toMatchObject({ ok: false, code: "RESOURCE_READBACK_FAILED", status: 503 });
    const id = (committed as { resource?: { assetId: string } }).resource?.assetId
      ?? (await queryStrict<{ asset_id: string }>("SELECT asset_id::text FROM template_resource_revision WHERE owner_id='carol' AND source_id='post-commit-readback' ORDER BY updated_at DESC LIMIT 1"))[0]!.asset_id;
    expect(await queryStrict("SELECT version FROM asset WHERE id=$1", [id])).toEqual([{ version: 1 }]);
    const repeat = await app.request(`/api/v1/template-resources/${id}/retry`, { method: "POST", headers: headers("carol") });
    expect(repeat.status).toBe(200);
    expect((await repeat.json()).resource.version).toBe(1);
    expect(await queryStrict("SELECT version FROM asset WHERE id=$1", [id])).toEqual([{ version: 1 }]);
  });

  it("persists a candidate before graph connection and before a failed PostgreSQL promotion", async () => {
    const { saveTemplateResource } = await import("./template-resource-store.js");
    const graphFactoryFailure = await saveTemplateResource(bundle("graph-factory-failure"), {
      ownerId: "factory-owner",
      graph: async () => { throw new Error("graph factory unavailable"); },
    });
    expect(graphFactoryFailure).toMatchObject({ ok: false, code: "TEMPLATE_INGEST_FAILED", status: 503 });
    const factoryCandidate = await queryStrict<{ state: string; error: string | null }>(
      "SELECT state,error FROM template_resource_revision WHERE owner_id='factory-owner' AND source_id='graph-factory-failure'",
    );
    expect(factoryCandidate).toHaveLength(1);
    expect(factoryCandidate[0]).toMatchObject({ state: "failed", error: "graph factory unavailable" });

    const initial = await post("alice", { bundle: bundle("promotion-failure", "initial") });
    const v1 = (await initial.json()).resource;
    expect(v1.version).toBe(1);
    await queryStrict(
      `ALTER TABLE asset ADD CONSTRAINT template_resource_test_reject_blocked_title
       CHECK (title <> 'blocked promotion title') NOT VALID`,
    );
    const blockedBundle = { ...bundle("promotion-failure", "blocked"), name: "blocked promotion title" };
    try {
      const failed = await post("alice", { bundle: blockedBundle, assetId: v1.assetId });
      expect(failed.status).toBe(503);
      expect((await failed.json()).resource).toMatchObject({ state: "failed", currentVersion: 1 });
      expect(await queryStrict("SELECT version FROM asset WHERE id=$1", [v1.assetId])).toEqual([{ version: 1 }]);
      const failedCandidate = await queryStrict<{ state: string; revision: string; graph_id: string }>(
        `SELECT state,revision,graph_id FROM template_resource_revision
          WHERE asset_id=$1 AND source_id='promotion-failure' AND revision=$2`,
        [v1.assetId, (await import("./template-resource-bundle.js")).templateResourceDigest(blockedBundle)],
      );
      expect(failedCandidate).toHaveLength(1);
      expect(failedCandidate[0]?.state).toBe("failed");
      expect(graph.nodes.has(failedCandidate[0]!.graph_id)).toBe(true);
      const graphNodeCount = graph.nodes.size;

      await queryStrict("ALTER TABLE asset DROP CONSTRAINT template_resource_test_reject_blocked_title");
      const retry = await app.request(`/api/v1/template-resources/${v1.assetId}/retry`, { method: "POST", headers: headers("alice") });
      expect(retry.status).toBe(200);
      expect((await retry.json()).resource).toMatchObject({ state: "ready", version: 2, currentVersion: 2 });
      expect(graph.nodes.size).toBe(graphNodeCount);
      expect(await queryStrict("SELECT version FROM asset WHERE id=$1", [v1.assetId])).toEqual([{ version: 2 }]);
    } finally {
      await queryStrict("ALTER TABLE asset DROP CONSTRAINT IF EXISTS template_resource_test_reject_blocked_title");
    }
  });

  it("rejects a stale retry when a newer revision wins the source lock first", async () => {
    graph.failWrites = 1;
    const failedUpload = await post("race-owner", { bundle: bundle("retry-race", "A") });
    expect(failedUpload.status).toBe(503);
    const resource = (await failedUpload.json()).resource;
    expect(resource.state).toBe("failed");

    const lockKey = "template-resource:race-owner:retry-race";
    const blocker = await pg.pool.connect();
    await blocker.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [lockKey]);
    let newerUpload: Promise<Response> | undefined;
    let staleRetry: Promise<Response> | undefined;
    try {
      newerUpload = post("race-owner", {
        bundle: bundle("retry-race", "B wins while retry queues"),
        assetId: resource.assetId,
      });
      await waitForAdvisoryWaiters(lockKey, 1);
      staleRetry = app.request(`/api/v1/template-resources/${resource.assetId}/retry`, {
        method: "POST", headers: headers("race-owner"),
      });
      await waitForAdvisoryWaiters(lockKey, 2);
      await blocker.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [lockKey]);

      const newResponse = await newerUpload;
      expect(newResponse.status).toBe(201);
      const retryResponse = await staleRetry;
      expect(retryResponse.status).toBe(409);
      expect((await retryResponse.json()).error.code).toBe("RESOURCE_RETRY_STALE");
      expect(await queryStrict("SELECT version FROM asset WHERE id=$1", [resource.assetId])).toEqual([{ version: 1 }]);
      const current = await app.request(`/api/v1/template-resources/${resource.assetId}`, { headers: headers("race-owner") });
      expect((await current.json()).resource.bundle.content).toBe(bundle("retry-race", "B wins while retry queues").content);
      expect(await queryStrict<{ state: string }>(
        "SELECT state FROM template_resource_revision WHERE asset_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 1", [resource.assetId],
      )).toEqual([{ state: "ready" }]);
    } finally {
      await blocker.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [lockKey]).catch(() => undefined);
      blocker.release();
      await Promise.allSettled([newerUpload, staleRetry].filter((value): value is Promise<Response> => Boolean(value)));
    }
  });

  it("preserves upload source text for its owner while keeping it out of public resource reads", async () => {
    const currentBundle = bundle("raw-source");
    const originalText = JSON.stringify({ ...currentBundle, discardedImportMetadata: { preserved: true } });
    const uploaded = await post("alice", { bundle: currentBundle, originalText });
    expect(uploaded.status).toBe(201);
    const created = (await uploaded.json()).resource;
    expect(created.originalText).toBe(originalText);
    expect(created.bundle).not.toHaveProperty("discardedImportMetadata");

    const detail = await app.request(`/api/v1/template-resources/${created.assetId}`, { headers: headers("alice") });
    expect((await detail.json()).resource.originalText).toBe(originalText);
    const duplicate = await post("alice", { bundle: currentBundle, originalText: "a different raw form" });
    expect((await duplicate.json()).resource.originalText).toBe(originalText);

    await app.request(`/api/v1/template-resources/${created.assetId}/visibility`, {
      method: "PUT", headers: headers("alice"), body: JSON.stringify({ visibility: "public" }),
    });
    await app.request(`/api/v1/template-resources/${created.assetId}/review`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ reviewStatus: "approved" }),
    });
    const publicDetail = await app.request(`/api/v1/template-resources/${created.assetId}`);
    expect((await publicDetail.json()).resource).not.toHaveProperty("originalText");
    const publicList = await app.request("/api/v1/template-resources?type=genre&scope=public");
    expect((await publicList.json()).items[0]).not.toHaveProperty("originalText");
    const usedByAnotherOwner = await app.request(`/api/v1/template-resources/${created.assetId}/use`, {
      method: "POST", headers: headers("bob"), body: JSON.stringify({ version: 1 }),
    });
    expect(await usedByAnotherOwner.json()).not.toHaveProperty("originalText");
  });

  it("completes upload and readback with only one available pooled client", async () => {
    const restorePoolLimit = capPgPoolAtOneCheckedOutClient(pg.pool);
    try {
      const response = await post("single-connection", { bundle: bundle("one-client") });
      expect(response.status).toBe(201);
      const resource = (await response.json()).resource;
      const detail = await app.request(`/api/v1/template-resources/${resource.assetId}`, { headers: headers("single-connection") });
      expect(detail.status).toBe(200);
      expect((await detail.json()).resource.version).toBe(1);
    } finally {
      restorePoolLimit();
    }
  });

  it("allows empty drafts but rejects them as ready uploads and keeps same-name resources owner-scoped", async () => {
    const empty = { ...bundle("empty-draft"), content: "", summary: "", applicability: "" };
    const rejected = await post("alice", { bundle: empty });
    expect(rejected.status).toBe(422);
    expect(await queryStrict("SELECT id FROM template_resource_revision WHERE source_id='empty-draft'")).toHaveLength(0);

    const draft = await post("alice", { bundle: empty, draft: true });
    expect(draft.status).toBe(201);
    expect((await draft.json()).resource).toMatchObject({ state: "draft", version: 1, currentVersion: null });

    const aliceBundle = bundle("same-display-name");
    const bobBundle = { ...aliceBundle };
    const alice = await post("alice", { bundle: aliceBundle });
    const bob = await post("bob", { bundle: bobBundle });
    expect(alice.status).toBe(201);
    expect(bob.status).toBe(201);
    const aliceResource = (await alice.json()).resource;
    const bobResource = (await bob.json()).resource;
    expect(aliceResource.name).toBe(bobResource.name);
    expect(aliceResource.assetId).not.toBe(bobResource.assetId);
    expect(aliceResource.slug).not.toBe(bobResource.slug);
  });

  it("uses the most recently touched draft and rejects cross-owner or cross-type identity collisions", async () => {
    const a = bundle("draft-order");
    const b = { ...bundle("draft-order", "draft B"), summary: "Draft B has a different summary." };
    const first = await post("alice", { bundle: a, draft: true });
    const id = (await first.json()).resource.assetId;
    await post("alice", { bundle: b, draft: true });
    await post("alice", { bundle: a, draft: true });
    const list = await app.request("/api/v1/template-resources?type=genre&scope=mine", { headers: headers("alice") });
    expect((await list.json()).items[0].bundle.summary).toBe(a.summary);

    const otherOwner = await post("bob", { bundle: a, draft: true });
    expect((await otherOwner.json()).resource.slug).not.toBe((await app.request(`/api/v1/template-resources/${id}`, { headers: headers("alice") }).then((r) => r.json())).resource.slug);
    expect((await post("bob", { bundle: { ...a, sourceId: "other-source" }, assetId: id, draft: true })).status).toBe(404);
    expect((await post("alice", { bundle: { ...a, type: "agent" }, draft: true })).status).toBe(409);
    const forged = await post("alice", { bundle: { ...a, profile: { tools: ["shell"] } }, draft: true });
    expect(forged.status).toBe(422);
  });

  it("keeps public listing behind existing review status and lets admins record a rejection reason", async () => {
    const upload = await post("alice", { bundle: bundle("review") });
    const resource = (await upload.json()).resource;
    await app.request(`/api/v1/template-resources/${resource.assetId}/visibility`, {
      method: "PUT", headers: headers("alice"), body: JSON.stringify({ visibility: "public" }),
    });
    expect((await app.request("/api/v1/template-resources?type=genre&scope=public").then((r) => r.json())).items).toHaveLength(0);
    const reviewed = await app.request(`/api/v1/template-resources/${resource.assetId}/review`, {
      method: "PUT", headers: adminHeaders,
      body: JSON.stringify({ reviewStatus: "rejected", reason: "Source license needs clarification." }),
    });
    expect((await reviewed.json()).resource).toMatchObject({ reviewStatus: "rejected", reviewReason: "Source license needs clarification." });
    expect((await app.request("/api/v1/template-resources?type=genre&scope=public").then((r) => r.json())).items).toHaveLength(0);
    expect((await app.request(`/api/v1/template-resources/${resource.assetId}/review`, {
      method: "PUT", headers: headers("alice"), body: JSON.stringify({ reviewStatus: "approved" }),
    })).status).toBe(403);
  });
  it("validates existing skill rights before saving a persona and leaves stored data intact on denied updates", async () => {
    const skillId = await linkedSkill("alice");
    const resourceBundle = { ...bundle("linked-persona", "v1", "agent"), profile: { voice: "沉静", skillAssetIds: [skillId] } };
    const created = await post("alice", { bundle: resourceBundle, originalText: "保留用户原始模板。" });
    expect(created.status).toBe(201);
    const resource = (await created.json()).resource;
    expect(resource.bundle.profile).toEqual({ voice: "沉静", skillAssetIds: [skillId] });
    const before = await storedResource(resource.assetId);
    const foreign = await post("bob", { bundle: { ...resourceBundle, sourceId: "foreign-linked-persona" }, draft: true });
    expect(foreign.status).toBe(422);
    expect((await foreign.json()).error.code).toBe("SKILL_NOT_FOUND");
    expect((await pg.pool.query("SELECT id FROM template_resource_revision WHERE owner_id='bob'")).rows).toEqual([]);
    const missing = await post("alice", { assetId: resource.assetId, bundle: { ...resourceBundle, profile: { skillAssetIds: ["9223372036854775807"] } } });
    expect(missing.status).toBe(422);
    expect(await storedResource(resource.assetId)).toEqual(before);
    await pg.pool.query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES('alice',$1,false)", [skillId]);
    const disabled = await post("alice", { assetId: resource.assetId, bundle: { ...resourceBundle, content: resourceBundle.content + " 不应保存。" } });
    expect(disabled.status).toBe(422);
    expect((await disabled.json()).error.code).toBe("SKILL_DISABLED");
    expect(await storedResource(resource.assetId)).toEqual(before);
  });
  it("returns 422 when publishing or approving public personas linked to private skills without changing their data", async () => {
    const skillId = await linkedSkill("alice");
    const created = await post("alice", { bundle: { ...bundle("private-linked-persona", "v1", "agent"), profile: { skillAssetIds: [skillId] } } });
    expect(created.status).toBe(201);
    const resource = (await created.json()).resource;
    const before = await storedResource(resource.assetId);
    const visibility = await app.request(`/api/v1/template-resources/${resource.assetId}/visibility`, {
      method: "PUT", headers: headers("alice"), body: JSON.stringify({ visibility: "public" }),
    });
    expect(visibility.status).toBe(422);
    expect((await visibility.json()).error.code).toBe("SKILL_NOT_FOUND");
    expect(await storedResource(resource.assetId)).toEqual(before);
    // Existing public candidates must pass the same skill gate when approved.
    await pg.pool.query("UPDATE asset SET visibility='public' WHERE id=$1", [resource.assetId]);
    const publicBefore = await storedResource(resource.assetId);
    const review = await app.request(`/api/v1/template-resources/${resource.assetId}/review`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ reviewStatus: "approved" }),
    });
    expect(review.status).toBe(422);
    expect((await review.json()).error.code).toBe("SKILL_NOT_FOUND");
    expect(await storedResource(resource.assetId)).toEqual(publicBefore);
    await pg.pool.query("UPDATE asset SET visibility='public',review_status='approved' WHERE id=$1", [skillId]);
    const approved = await app.request(`/api/v1/template-resources/${resource.assetId}/review`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ reviewStatus: "approved" }),
    });
    expect(approved.status).toBe(200);
    expect((await approved.json()).resource).toMatchObject({ visibility: "public", reviewStatus: "approved" });
  });
it("rejects private memory fields in reusable profiles before storing or publishing", async () => {
  const before = (await pg.pool.query("SELECT count(*)::int AS count FROM asset")).rows[0].count;
  for (const profile of [{ memoryDigest: { experiences: ["私人经历"] } }, { details: { memoryDigest: { experiences: ["私人经历"] } } }]) {
    const response = await post("memory-owner", { bundle: { ...bundle("private-memory", "v1", "agent"), profile } });
    expect(response.status).toBe(422);
  }
  expect((await pg.pool.query("SELECT count(*)::int AS count FROM asset")).rows[0].count).toBe(before);
});
});
