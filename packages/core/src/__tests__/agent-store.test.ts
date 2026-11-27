import { readFile } from "node:fs/promises";
/**
 * 智能体名册的六条真相：
 *   1. 画像是**逐步生成**的 —— 后一步的部分画像不能把前一步生成的内容抹掉；
 *   2. 同名角色在不同书里是常态，但同一来源内名字唯一（upsert 的冲突键）；
 *   3. uid 由 (origin,name) 确定性派生 —— 导入脚本重跑不会造出两份；
 *   4. 一个智能体能挂到多本书上，戏份可以各书不同（跨书复用的核心）；
 *   5. 魔改是**派生新卡**，原卡保留，parent 指得回去；
 *   6. 取一本书的在场角色按有效权重排序（override 优先于卡上的权重）。
 *
 * 需要 SKOOB_DATABASE_URL；没配就整体跳过（与本仓库其他 PG 用例同一约定）。
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  upsertAgent, upsertAgents, deriveAgent, getAgent, listAgents, listBookCast,
  bindAgentToBook, unbindAgentFromBook, agentBooks, agentUid, setAgentProfileExtraKey,
} from "../db/agent-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;

let pg: PgCatalogSchema;
beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("agent"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (hasCatalogDatabase) await pg.cleanup(); });

const BOOK = "book:废土梦机";

describeDb("智能体名册", () => {
  it("normalizes entity aliases on write/filter and does not overwrite kind in partial updates", async () => {
    const first = await upsertAgent({ name: "城门", origin: BOOK, kind: "Location", agentType: "Location", plotWeight: 3, bio: "旧城门" });
    await bindAgentToBook({ uid: first.uid, bookId: "bk" });
    expect(first).toMatchObject({ kind: "location", agentType: "background", plotWeight: 3 });
    const next = await upsertAgent({ name: "城门", origin: BOOK, bio: "新事实" });
    expect(next.kind).toBe("location");
    expect(next.uid).toBe(first.uid);
    expect((await listAgents({ origin: BOOK, kind: "地点" })).map(a => a.uid)).toEqual([first.uid]);
    expect((await listBookCast("bk", undefined, true, { kind: "Location", limit: 20, offset: 0 })).map(a => a.uid)).toEqual([first.uid]);
    expect(next.plotWeight).toBe(3);
    await pg.pool.query("UPDATE agent SET kind='Location',agent_type='Location' WHERE uid=$1", [first.uid]);
    const sql = await readFile(new URL("../db/migrations/135_catalog_classification.sql", import.meta.url), "utf8");
    const snapshot = async () => (await pg.pool.query("SELECT to_jsonb(a)-'kind'-'agent_type' AS data FROM agent a WHERE uid=$1", [first.uid])).rows;
    const preserved = await snapshot();
    await pg.pool.query(sql);
    expect(await snapshot()).toEqual(preserved);
    expect(await getAgent(first.uid)).toMatchObject({ kind: "location", agentType: "background", plotWeight: 3, bio: "新事实" });
    const twice = await pg.pool.query(sql);
    expect(twice.every((r: { command: string; rowCount: number }) => r.command !== "UPDATE" || r.rowCount === 0)).toBe(true);
  });

  it("reads bounded card fields without pulling profile text, and preserves complete detail", async () => {
    const original = await upsertAgent({ name: "名册卡", origin: BOOK, ownerUserId: "card-owner", persona: "人".repeat(1000), bio: "简".repeat(1000), goal: "完整目标", profileExtra: { detail: "细".repeat(1000) } });
    const cards = await listAgents({ ownerUserId: "card-owner", card: true });
    expect(cards).toHaveLength(1); expect(cards[0].uid).toBe(original.uid);
    expect(cards[0].persona).toHaveLength(200); expect(cards[0].bio).toHaveLength(300);
    expect(cards[0].goal).toBeUndefined(); expect(cards[0].profileExtra).toEqual({});
    const detail = await getAgent(original.uid);
    expect(detail?.goal).toBe("完整目标"); expect(detail?.persona).toHaveLength(1000);
  });
  it("pages card UIDs before reading text without changing ownership, search or tie ordering", async () => {
    await upsertAgents([
      { name: "同名", origin: "book:甲", ownerUserId: "alice", plotWeight: 90, bio: "长".repeat(5000) + "独特词" },
      { name: "同名", origin: "book:乙", ownerUserId: "bob", plotWeight: 90, persona: "独特词" },
      { name: "陌生角色", origin: "book:丙", ownerUserId: "bob", plotWeight: 100, bio: "独特词" },
    ]);
    const filter = { ownedOrOrigins: { ownerUserId: "alice", origins: ["book:乙"] }, q: "独特词" };
    const full = await listAgents(filter);
    const first = await listAgents({ ...filter, card: true, limit: 1 });
    const second = await listAgents({ ...filter, card: true, limit: 1, offset: 1 });
    expect([...first, ...second].map(a => a.uid)).toEqual(full.map(a => a.uid));
    expect(full).toHaveLength(2); expect(first[0]?.goal).toBeUndefined();
    expect((await listAgents({ ...filter, card: true, limit: 1, offset: 2 }))).toHaveLength(0);
  });
  it("preserves open kind and extension metadata through partial updates", async () => {
    const first = await upsertAgent({ name: "梦境", origin: BOOK, kind: "梦境载体", profileExtra: { dreamRule: "无影", mechanism: ["午夜"] }, fieldStates: { growth: "not-mentioned" }, sourceAssetRefs: ["observation:1"], sourceRevision: "source:1" });
    const next = await upsertAgent({ name: "梦境", origin: BOOK, bio: "一句话", profileExtra: { voice: "回声" }, sourceAssetRefs: ["observation:1", "observation:2"] });
    expect(next.kind).toBe("梦境载体");
    expect(next.profileExtra).toEqual({ dreamRule: "无影", mechanism: ["午夜"], voice: "回声" });
    expect(next.fieldStates).toEqual({ growth: "not-mentioned" });
    expect(next.sourceAssetRefs).toEqual(expect.arrayContaining(["observation:1", "observation:2"]));
    expect(next.sourceAssetRefs).toHaveLength(2);
    expect(next.sourceRevision).toBe(first.sourceRevision);
  });

  it("仿真沉淀的记忆摘要只走专用写入口，整卡写回不覆盖它", async () => {
    const card = await upsertAgent({ name: "宁王", origin: BOOK, persona: "野心藩王", profileExtra: { voice: "低沉" } });
    await setAgentProfileExtraKey(card.uid, "memoryDigest", { version: 1, runIds: ["r2"] });
    // 拿着沉淀之前的旧快照整卡写回（投影 → 改画像 → upsert 的常见路径）。
    const stale = await upsertAgent({ name: "宁王", origin: BOOK, persona: "野心藩王，善于隐忍",
      profileExtra: { voice: "低沉", memoryDigest: { version: 1, runIds: ["r1"] } } });
    expect(stale.persona).toBe("野心藩王，善于隐忍");
    expect(stale.profileExtra.voice).toBe("低沉");
    expect(stale.profileExtra.memoryDigest).toEqual({ version: 1, runIds: ["r2"] });
  });

  it("整卡首次写入与改名都不能伪造或清空技能绑定和私人记忆", async () => {
    const card = await upsertAgent({ name: "顾问", origin: BOOK,
      profileExtra: { voice: "沉稳", skillAssetIds: ["999"], memoryDigest: { forged: true }, realm: {}, branch: {} } });
    expect(card.profileExtra).toEqual({ voice: "沉稳" });
    await setAgentProfileExtraKey(card.uid, "skillAssetIds", ["12"]);
    await setAgentProfileExtraKey(card.uid, "memoryDigest", { private: true });
    const renamed = await upsertAgent({ uid: card.uid, name: "改名顾问", origin: BOOK,
      profileExtra: { voice: "直接", skillAssetIds: [], memoryDigest: {} } });
    expect(renamed.uid).toBe(card.uid);
    expect(renamed.profileExtra).toEqual({ voice: "直接", skillAssetIds: ["12"], memoryDigest: { private: true } });
    expect(await listAgents({ origin: BOOK })).toHaveLength(1);
  });

  it("写进去能读回来，缺的字段是空串不是 null", async () => {
    const a = await upsertAgent({ name: "林默", origin: BOOK, persona: "沉默的拾荒者", plotWeight: 99 });
    expect(a.uid).toBe(agentUid(BOOK, "林默"));
    expect(a.persona).toBe("沉默的拾荒者");
    expect(a.plotWeight).toBe(99);
    expect(a.goal).toBe("");          // 还没生成
    expect(a.flowTags).toEqual([]);
  });

  /**
   * 这条对着旧 upsertAgents 里那段「谁更长留谁」的逻辑：画像分几步生成，
   * 世界观那步只有人设，大纲那步才补目标与冲突。后一步不能把前一步清空。
   */
  it("补写画像只增强不抹除", async () => {
    await upsertAgent({ name: "林默", origin: BOOK, persona: "沉默的拾荒者", bio: "旧文明崩塌后活下来的人" });
    // 第二步只带来目标，其余字段留空
    const after = await upsertAgent({ name: "林默", origin: BOOK, goal: "找回记忆" });

    expect(after.goal).toBe("找回记忆");
    expect(after.persona).toBe("沉默的拾荒者");   // 没被空串覆盖
    expect(after.bio).toBe("旧文明崩塌后活下来的人");
  });

  it("显式传新值时会覆盖（增强不等于只能追加）", async () => {
    await upsertAgent({ name: "林默", origin: BOOK, persona: "旧版人设", plotWeight: 50 });
    const after = await upsertAgent({ name: "林默", origin: BOOK, persona: "新版人设", plotWeight: 88 });
    expect(after.persona).toBe("新版人设");
    expect(after.plotWeight).toBe(88);
  });

  it("同名角色在不同书里各是各的", async () => {
    const a = await upsertAgent({ name: "老周", origin: "book:甲", persona: "甲书的老周" });
    const b = await upsertAgent({ name: "老周", origin: "book:乙", persona: "乙书的老周" });
    expect(a.uid).not.toBe(b.uid);
    expect((await getAgent(a.uid))?.persona).toBe("甲书的老周");
    expect((await getAgent(b.uid))?.persona).toBe("乙书的老周");
  });

  it("同一来源内重复写是更新不是新增（导入可重跑）", async () => {
    await upsertAgent({ name: "林默", origin: BOOK });
    await upsertAgent({ name: "林默", origin: BOOK });
    const all = await listAgents({ origin: BOOK });
    expect(all).toHaveLength(1);
  });

  it("批量写：一条违反数据库 status 约束的数据不拖垮整批", async () => {
    const res = await upsertAgents([
      { name: "林默", origin: BOOK },
      { name: "灰狐", origin: BOOK, status: "invalid" as never },
      { name: "老周", origin: BOOK },
    ]);
    expect(res.ok).toBe(2);
    expect(res.failed).toEqual(["灰狐"]);
  });
});

describeDb("跨书复用", () => {
  it("一个智能体挂多本书，各书戏份可以不同", async () => {
    const me = await upsertAgent({ name: "我的化身", origin: "user", plotWeight: 85 });
    await bindAgentToBook({ uid: me.uid, bookId: "甲", role: "user-agent" });
    await bindAgentToBook({ uid: me.uid, bookId: "乙", role: "user-agent", weightOverride: 40 });

    expect((await agentBooks(me.uid)).map((b) => b.bookId).sort()).toEqual(["乙", "甲"]);
    expect((await listBookCast("甲")).map((a) => a.name)).toEqual(["我的化身"]);
    expect((await listBookCast("乙")).map((a) => a.name)).toEqual(["我的化身"]);
  });

  it("在场角色按有效权重排序，override 优先于卡上的权重", async () => {
    const lead = await upsertAgent({ name: "林默", origin: BOOK, plotWeight: 99 });
    const side = await upsertAgent({ name: "老周", origin: BOOK, plotWeight: 55 });
    await bindAgentToBook({ uid: lead.uid, bookId: "X", weightOverride: 10 });  // 这本书里他是路人
    await bindAgentToBook({ uid: side.uid, bookId: "X" });

    expect((await listBookCast("X")).map((a) => a.name)).toEqual(["老周", "林默"]);
  });

  it("解绑之后就不在这本书的名册里了（但卡还在）", async () => {
    const a = await upsertAgent({ name: "林默", origin: BOOK });
    await bindAgentToBook({ uid: a.uid, bookId: "X" });
    await unbindAgentFromBook(a.uid, "X");

    expect(await listBookCast("X")).toEqual([]);
    expect(await getAgent(a.uid)).not.toBeNull();
  });

  it("按 bookId 过滤名册", async () => {
    const a = await upsertAgent({ name: "林默", origin: BOOK });
    await upsertAgent({ name: "灰狐", origin: BOOK });
    await bindAgentToBook({ uid: a.uid, bookId: "X" });
    expect((await listAgents({ bookId: "X" })).map((x) => x.name)).toEqual(["林默"]);
  });
});

describeDb("魔改派生", () => {
  it("派生出的是新卡，原卡保留，parent 指得回去", async () => {
    const origin = await upsertAgent({ name: "热血主角", origin: "tianmo", persona: "废柴逆袭" });
    const child = await deriveAgent(origin.uid, {
      name: "林默", origin: BOOK, persona: "废土版的废柴逆袭", fromTemplate: "热血主角",
    });

    expect(child.uid).not.toBe(origin.uid);
    expect(child.parentUid).toBe(origin.uid);
    expect(child.fromTemplate).toBe("热血主角");
    expect(await getAgent(origin.uid)).not.toBeNull();       // 原卡没被覆盖
    expect((await getAgent(origin.uid))?.persona).toBe("废柴逆袭");
  });
});

describeDb("查询", () => {
  beforeEach(async () => {
    await upsertAgents([
      { name: "林默", origin: BOOK, agentType: "protagonist", plotWeight: 99, bio: "拾荒者" },
      { name: "灰狐", origin: BOOK, agentType: "antagonist", plotWeight: 90, bio: "掠夺者头目" },
      { name: "公共卡", origin: "tianmo", agentType: "supporting", plotWeight: 30 },
    ]);
  });

  it("按权重倒序", async () => {
    expect((await listAgents({ origin: BOOK })).map((a) => a.name)).toEqual(["林默", "灰狐"]);
  });

  it("按分类过滤", async () => {
    expect((await listAgents({ agentType: "antagonist" })).map((a) => a.name)).toEqual(["灰狐"]);
  });

  it("模糊搜名字与简介", async () => {
    expect((await listAgents({ q: "掠夺" })).map((a) => a.name)).toEqual(["灰狐"]);
    expect((await listAgents({ q: "林" })).map((a) => a.name)).toEqual(["林默"]);
  });

  it("公共卡 = owner 为空", async () => {
    expect((await listAgents({ ownerUserId: null })).length).toBe(3);   // 本轮都还没归属
  });

  it("分页", async () => {
    expect((await listAgents({ origin: BOOK, limit: 1 })).map((a) => a.name)).toEqual(["林默"]);
    expect((await listAgents({ origin: BOOK, limit: 1, offset: 1 })).map((a) => a.name)).toEqual(["灰狐"]);
  });

  it("查不到返回 null 而不是抛", async () => {
    expect(await getAgent("a_不存在")).toBeNull();
  });
});
