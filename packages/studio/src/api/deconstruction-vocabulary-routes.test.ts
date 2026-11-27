/**
 * 拆书受控词表管理接口。
 *
 * 盯三件事：写口只给管理员、类型名的形状挡得住 Cypher 注入、
 * 改完立刻生效（不用重启）。
 */
import { beforeAll, beforeEach, afterAll, describe, it, expect } from "vitest";
import { Hono } from "hono";
import { syncUserFromSub2api, invalidateAssetCache } from "@skoob/core/db";
import {
  currentVocabulary, setVocabulary, refreshVocabulary, seedVocabulary,
  isKnownRelationType, normalizeRelationType, learnVocabularyType,
  listBookDiscoveries, applyCleanupDecision,
} from "@skoob/core";
import { createDeconstructionVocabularyRoutes } from "./deconstruction-vocabulary-routes.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";

let pg: PgCatalogSchema;
const headers = (user = "811") => ({
  Authorization: "Bearer isolated-test-token", "X-Skoob-User": user, "Content-Type": "application/json",
});
const app = () => new Hono().route("/", createDeconstructionVocabularyRoutes());
const put = (name: string, body: unknown, user = "811") =>
  app().request(`/api/v1/admin/deconstruction/vocabulary/relation/${name}`,
    { method: "PUT", headers: headers(user), body: JSON.stringify(body) });

beforeAll(async () => { pg = await createPgCatalogSchema("deconstruction_vocabulary"); }, 60000);
beforeEach(async () => {
  await pg.truncateAll(); invalidateAssetCache(); setVocabulary(undefined);
  // 照生产启动的样子先把内置种子入库再测——truncate 之后库是空的，
  // 不种的话「加一类」测到的是「库里只剩这一类」，量不出增量。
  await seedVocabulary();
  await refreshVocabulary();
  for (const [id, email] of [[811, "admin@example.com"], [812, "reader@example.com"]] as const) {
    await syncUserFromSub2api({ id, email, username: `test-${id}`, role: "user" },
      { isMember: false, plan: null, expiresAt: null });
  }
});
afterAll(async () => { if (pg) await pg.cleanup(); setVocabulary(undefined); });

it("读口要登录，写口要管理员", async () => {
  expect((await app().request("/api/v1/deconstruction/vocabulary")).status).toBe(401);
  expect((await app().request("/api/v1/deconstruction/vocabulary", { headers: headers("812") })).status).toBe(200);
  // 词表决定全站图谱的边类型，写错一条会影响所有已拆和将拆的书。
  expect((await put("CONTRACTED_WITH", { zh: "契约" }, "812")).status).toBe(403);
  expect((await app().request("/api/v1/admin/deconstruction/vocabulary/relation",
    { headers: headers("812") })).status).toBe(403);
});


/**
 * 关系类别是封闭的固定表（relation-categories.ts）：后台不能再加、改、停用关系类型——
 * 运行时根本不读库里的关系行，写了也不会生效，所以接口直接拒并说明去哪改。
 */
describe("关系类别固定", () => {
  it("写关系类型一律 409，说明由代码评审调整", async () => {
    const res = await put("CONTRACTED_WITH", { zh: "契约" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("RELATION_CATEGORIES_FIXED");
    const del = await app().request("/api/v1/admin/deconstruction/vocabulary/relation/MENTORS",
      { method: "DELETE", headers: headers() });
    expect(del.status).toBe(409);
    expect(isKnownRelationType("MENTORS")).toBe(true);
    expect(isKnownRelationType("CONTRACTED_WITH")).toBe(false);
  });

  it("读口给的就是固定表，前端展示名以它为准", async () => {
    const list = await (await app().request("/api/v1/deconstruction/vocabulary", { headers: headers("812") })).json();
    expect(list.relations.map((r: { name: string }) => r.name)).toEqual(currentVocabulary().relations.map((r) => r.name));
    expect(list.relations).toContainEqual(expect.objectContaining({ name: "FELLOW_OF", zh: "同门" }));
  });

  it("拆书冒出的关系说法不再进词表，清洗也不再提升关系类型", async () => {
    expect(await learnVocabularyType({ kind: "relation", raw: "共梦", code: "DreamLinked", zh: "共享梦境", book: "book" })).toBeUndefined();
    expect(await listBookDiscoveries("book")).toEqual([]);
    expect(await applyCleanupDecision("relation", { raw: "共梦", action: "promote", code: "DreamLinked", zh: "共享梦境" })).toBe("skipped");
    await refreshVocabulary();
    expect(isKnownRelationType("DREAM_LINKED")).toBe(false);
    // 说法本身由关系词库兜底：主从这类常用写法照样归得到类别。
    expect(normalizeRelationType("主从")).toBe("SUBORDINATE_TO");
  });
});

/**
 * 一张表，`kind` 区分。
 *
 * 原来是 `deconstruction_relation_type` / `deconstruction_entity_type` 两张，
 * 列一模一样、只是装的东西不同类。代价立刻就付了：081 加 `attributes` 时
 * 只加在了实体那一张上，另一张漏掉——同一种东西拆两张表，每加一个字段
 * 都要记得改两处，迟早漏。
 */
describe("实体与关系同住一张表", () => {
  const put = (kind: string, name: string, body: unknown) =>
    app().request(`/api/v1/admin/deconstruction/vocabulary/${kind}/${name}`,
      { method: "PUT", headers: headers(), body: JSON.stringify(body) });

  it("两类互不串台 —— 同名不同 kind 是两条独立记录", async () => {
    await put("entity", "Character", { zh: "角色" });
    const rel = await (await app().request(
      "/api/v1/admin/deconstruction/vocabulary/relation", { headers: headers() })).json();
    const ent = await (await app().request(
      "/api/v1/admin/deconstruction/vocabulary/entity", { headers: headers() })).json();
    expect(rel.items.every((i: { kind: string }) => i.kind === "relation")).toBe(true);
    expect(ent.items.every((i: { kind: string }) => i.kind === "entity")).toBe(true);
    expect(rel.items.some((i: { name: string }) => i.name === "Character")).toBe(false);
  });

  it("实体名形状校验：只收首字母大写的字母数字", async () => {
    expect((await put("entity", "Character", { zh: "角色" })).status).toBe(200);
    for (const bad of ["CONTRACTED_WITH", "lowercase", "HAS%20SPACE", "1Start"]) {
      expect((await put("entity", bad, { zh: "坏" })).status, bad).toBe(400);
    }
  });

  it("attributes 两类共用一列 —— 不会再出现「只给一张表加字段」", async () => {
    const res = await put("entity", "Creature", {
      zh: "生灵", description: "妖兽/异种", lexicon: ["妖兽"], attributes: ["species", "abilities"],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).item.attributes).toEqual(["species", "abilities"]);
    expect(currentVocabulary().entities.find((t) => t.name === "Creature")?.attributes)
      .toEqual(["species", "abilities"]);
  });

  it("未知 kind 拒掉，不去拼一个不存在的表名", async () => {
    expect((await put("bogus", "X", {})).status).toBe(400);
    expect((await app().request(
      "/api/v1/admin/deconstruction/vocabulary/bogus", { headers: headers() })).status).toBe(400);
  });
});

