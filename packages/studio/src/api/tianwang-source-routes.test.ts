import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, afterAll, beforeEach, describe, expect, it, beforeAll } from "vitest";
import type { TianwangSourceProvider, TianyanActionAgent } from "@skoob/core";
import { isSourceStoreEnabled, deleteOriginalSource } from "@skoob/core/db";
import {
  createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema,
} from "./test-helpers/pg-store.js";
import { createEngineRoutes } from "./engine-routes.js";

const roots: string[] = [];
const content = "第1章 雨城\n林簿进入雨城。\n第2章 玄镜\n玄镜映出赤塔。\n";
const bytes = new TextEncoder().encode(content);
const sha256 = createHash("sha256").update(bytes).digest("hex");

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/* 母本上传现在是「PG 登记 + 对象存储分片」，两样都要真的；缺任一整体跳过。 */
const canRun = hasCatalogDatabase && isSourceStoreEnabled();
const describeDb = canRun ? describe : describe.skip;

/** 对象存储不随 schema 隔离，用例自己收拾。 */
const sourceIds: string[] = [];

describeDb("Tianwang source routes", () => {
  let pg: PgCatalogSchema;
  beforeAll(async () => { pg = await createPgCatalogSchema("tianwang-routes"); }, 60_000);
beforeEach(async () => { await pg.truncateAll(); });
  // 对象存储不随清表消失，得显式删——且要赶在关连接池（afterAll）之前。
  afterEach(async () => {
    await Promise.all(sourceIds.splice(0).map((id) => deleteOriginalSource(id).catch(() => undefined)));
  });
  afterAll(async () => { await pg.cleanup(); });

  it("accepts resumable upload, normalizes the source and lists it as undeconstructed", async () => {
    const root = await projectRoot();
    const app = createEngineRoutes({ projectRoot: root, actionAgent });
    const created = await app.request("/api/v1/tianwang/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceId: "rain-city",
        title: "雨城录",
        author: "闻川",
        fileName: "rain-city.txt",
        byteLength: bytes.length,
        partSize: bytes.length,
      }),
    });
    sourceIds.push("rain-city");
    expect(created.status).toBe(201);
    const uploadId = (await created.json()).upload.id as string;

    const chunk = await app.request(`/api/v1/tianwang/uploads/${uploadId}/chunks/0`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "x-content-sha256": sha256 },
      body: bytes,
    });
    expect(chunk.status).toBe(200);
    const completed = await app.request(`/api/v1/tianwang/uploads/${uploadId}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedSha256: sha256 }),
    });
    expect(completed.status).toBe(201);
    expect((await completed.json()).source).toMatchObject({
      sourceId: "rain-city",
      normalizedEncoding: "utf-8",
      chapters: [{ number: 1 }, { number: 2 }],
    });

    const listed = await app.request("/api/v1/tianwang/sources?state=undeconstructed");
    expect(listed.status).toBe(200);
    expect((await listed.json()).sources).toEqual([
      expect.objectContaining({ sourceId: "rain-city", title: "雨城录", chapterCount: 2 }),
    ]);
  });

  it("re-resolves an authorized search result before server-side acquisition", async () => {
    const root = await projectRoot();
    const provider = sourceProvider();
    const app = createEngineRoutes({
      projectRoot: root,
      actionAgent,
      tianwangSourceProvider: provider,
      tianwangResolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      tianwangSourceFetch: async () => new Response(bytes, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8", "content-length": String(bytes.length) },
      }),
    });

    const searched = await app.request("/api/v1/tianwang/source-candidates?title=%E9%9B%A8%E5%9F%8E%E5%BD%95&author=%E9%97%BB%E5%B7%9D");
    expect(searched.status).toBe(200);
    expect((await searched.json()).candidates[0]).toMatchObject({ id: "public-rain-city", rightsBasis: "public_domain" });

    const acquired = await app.request("/api/v1/tianwang/source-acquisitions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ candidateId: "public-rain-city", title: "雨城录", author: "闻川" }),
    });
    expect(acquired.status).toBe(201);
    expect((await acquired.json()).acquisition.ingested).toMatchObject({ sourceId: "public-rain-city", normalizedEncoding: "utf-8" });
  });
});

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "skoob-source-routes-"));
  roots.push(root);
  return root;
}

function sourceProvider(): TianwangSourceProvider {
  return {
    id: "fixture",
    async search() {
      return [{
        id: "public-rain-city",
        providerId: "fixture",
        title: "雨城录",
        author: "闻川",
        sourceUrl: "https://public.example/rain-city.txt",
        availability: "downloadable",
        rightsBasis: "public_domain",
        declaredEncoding: "utf-8",
        completeness: 1,
      }];
    },
  };
}

const actionAgent: TianyanActionAgent = {
  async generate() {
    return { actions: [], noveltyKeys: [], usage: { tokens: 0, costUsd: 0 } };
  },
};
