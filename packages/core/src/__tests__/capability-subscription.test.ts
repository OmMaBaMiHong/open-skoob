import { readFile } from "node:fs/promises";
/**
 * 能力订阅：技能/模板/智能体统一走 asset + user_asset_subscription。
 *
 * 这里钉住的是几条**踩过坑才发现**的不变量：
 *   1. 订阅按人隔离 —— 这是整件事的目的；
 *   2. 平台内置资产的登记必须幂等 —— NULL ≠ NULL 让原来的唯一约束失效，
 *      种子脚本跑第二遍 59 个技能变成 118 个（迁移 033 修的就是这个）；
 *   3. 内容整份替换 —— 增量更新会让删掉的文件留在库里，读出来是两版的混合体。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  upsertCapability, readCapabilityFiles, listCapabilities,
  listSubscribed, subscribeCapability, unsubscribeCapability, subscribeBuiltins,
  publishCapability, unpublishCapability,
} from "../db/index.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

// 独立 schema，不碰开发库——这些用例要建资产、灌订阅，跑在真库上会污染数据。
beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("capability"); }, 60_000);
afterAll(async () => { if (pg) await pg.cleanup(); });

const A = "cap-test-user-a";
const B = "cap-test-user-b";
const SLUG = "cap-test-skill";

describeDb("能力订阅", () => {
  it("explicit adviser purpose survives partial registration and migration preserves immutable snapshots", async () => {
    const files = [{ path: "SKILL.md", content: "advisor original bytes" }];
    const id = await upsertCapability({ type: "skill", id: "relationship-coach", title: "顾问", catalogGroup: "strategist", files });
    await subscribeCapability({ userId: A, assetId: id! });
    const before = await pg.pool.query("SELECT version, content FROM asset_version WHERE asset_id=$1 ORDER BY version", [id]);
    await upsertCapability({ type: "skill", id: "relationship-coach", title: "顾问" });
    expect((await listSubscribed({ userId: A, type: "skill" })).find(c => c.assetId === id)?.catalogGroup).toBe("strategist");
    expect(await readCapabilityFiles(id!)).toEqual(files);
    const registered = (await pg.pool.query("SELECT version, content FROM asset_version WHERE asset_id=$1 ORDER BY version", [id])).rows;
    expect(registered).toEqual(expect.arrayContaining(before.rows));
    await pg.pool.query(await readFile(new URL("../db/migrations/135_catalog_classification.sql", import.meta.url), "utf8"));
    expect((await pg.pool.query("SELECT version, content FROM asset_version WHERE asset_id=$1 ORDER BY version", [id])).rows).toEqual(registered);
  });


  it("平台内置资产重复登记是幂等的（NULL ≠ NULL 那个坑）", async () => {
    const first = await upsertCapability({
      type: "skill", id: SLUG, title: "测试技能", creatorUserId: null,
      files: [{ path: "SKILL.md", content: "v1" }],
    });
    const second = await upsertCapability({
      type: "skill", id: SLUG, title: "测试技能（改名）", creatorUserId: null,
      files: [{ path: "SKILL.md", content: "v2" }],
    });
    expect(first).not.toBeNull();
    // 同一个资产，不是新插一行——这正是种子脚本跑第二遍会翻倍的地方。
    expect(second).toBe(first);

    // 库里只该有一行 —— 这正是种子脚本跑第二遍会翻倍的地方。
    expect((await listCapabilities({ type: "skill" })).filter((c) => c.id === SLUG)).toHaveLength(1);
  });

  it("内容整份替换，不留上一版的残骸", async () => {
    const id = await upsertCapability({
      type: "skill", id: SLUG, title: "T", creatorUserId: null,
      files: [{ path: "SKILL.md", content: "a" }, { path: "references/x.md", content: "b" }],
    });
    expect((await readCapabilityFiles(id!)).map((f) => f.path)).toEqual(["SKILL.md", "references/x.md"]);

    // 第二版删掉了 references/x.md
    await upsertCapability({
      type: "skill", id: SLUG, title: "T", creatorUserId: null,
      files: [{ path: "SKILL.md", content: "a2" }],
    });
    const after = await readCapabilityFiles(id!);
    expect(after.map((f) => f.path)).toEqual(["SKILL.md"]);
    expect(after[0]!.content).toBe("a2");
  });

  it("订阅按人隔离", async () => {
    const id = (await listCapabilities({ type: "skill" })).find((c) => c.id === SLUG)!.assetId;

    await subscribeCapability({ userId: A, assetId: id });
    expect((await listSubscribed({ userId: A, type: "skill" })).map((c) => c.id)).toContain(SLUG);
    // B 没订阅，就不该看到 —— 这是整件事的目的。
    expect((await listSubscribed({ userId: B, type: "skill" })).map((c) => c.id)).not.toContain(SLUG);
  });

  it("enabled=false 是「留着先不用」，删行才是「不要了」", async () => {
    const id = (await listCapabilities({ type: "skill" })).find((c) => c.id === SLUG)!.assetId;
    await subscribeCapability({ userId: A, assetId: id, enabled: false });

    expect((await listSubscribed({ userId: A, type: "skill" })).map((c) => c.id)).not.toContain(SLUG);
    // 记录还在
    expect((await listSubscribed({ userId: A, type: "skill", includeDisabled: true })).map((c) => c.id))
      .toContain(SLUG);

    await unsubscribeCapability(A, id);
    expect((await listSubscribed({ userId: A, type: "skill", includeDisabled: true })).map((c) => c.id))
      .not.toContain(SLUG);
  });

  it("一键订阅内置：只给平台的（无创建者），且可重复调用", async () => {
    const n1 = await subscribeBuiltins(B, "skill");
    expect(n1).toBeGreaterThan(0);
    // 再调一次不该重复加
    expect(await subscribeBuiltins(B, "skill")).toBe(0);

    const mine = await listSubscribed({ userId: B, type: "skill" });
    expect(mine.every((c) => c.source === "builtin")).toBe(true);
  });

  it("看得到自己造的未过审技能，看不到别人的", async () => {
    await upsertCapability({
      type: "skill", id: "cap-test-private", title: "我的私有技能",
      creatorUserId: A, visibility: "private",
      files: [{ path: "SKILL.md", content: "x" }],
    });
    expect((await listCapabilities({ type: "skill", userId: A })).map((c) => c.id))
      .toContain("cap-test-private");
    expect((await listCapabilities({ type: "skill", userId: B })).map((c) => c.id))
      .not.toContain("cap-test-private");
  });
});

/**
 * 草稿 → 发布 → 过审 这条路。
 *
 * 三段的可见性各不相同，弄混任何一段都是事故：
 *   · 草稿（private）—— 只有作者看得见
 *   · 已发布待审（public + pending）—— **别人还是看不见**，版权是红线
 *   · 过审（public + approved）—— 所有人可见，但要订阅才能用
 */
describeDb("发布与可见性", () => {
  const AUTHOR = "pub-author";
  const OTHER = "pub-other";

  it("草稿只有作者看得见", async () => {
    const id = await upsertCapability({
      type: "skill", id: "pub-draft", title: "草稿",
      creatorUserId: AUTHOR, visibility: "private",
      files: [{ path: "SKILL.md", content: "x" }],
    });
    expect(id).not.toBeNull();
    expect((await listCapabilities({ type: "skill", userId: AUTHOR })).map((c) => c.id)).toContain("pub-draft");
    expect((await listCapabilities({ type: "skill", userId: OTHER })).map((c) => c.id)).not.toContain("pub-draft");
  });

  it("发布之后仍要过审，别人这时候还看不见", async () => {
    const id = (await listCapabilities({ type: "skill", userId: AUTHOR })).find((c) => c.id === "pub-draft")!.assetId;
    expect(await publishCapability({ assetId: id, userId: AUTHOR })).toBe(true);
    // public 了，但 review_status=pending —— 别人看不见才是对的。
    expect((await listCapabilities({ type: "skill", userId: OTHER })).map((c) => c.id)).not.toContain("pub-draft");
  });

  it("只能发布自己创建的", async () => {
    const id = (await listCapabilities({ type: "skill", userId: AUTHOR })).find((c) => c.id === "pub-draft")!.assetId;
    expect(await publishCapability({ assetId: id, userId: OTHER })).toBe(false);
    expect(await unpublishCapability(id, OTHER)).toBe(false);
  });

  it("撤回发布：回到私有草稿", async () => {
    const id = (await listCapabilities({ type: "skill", userId: AUTHOR })).find((c) => c.id === "pub-draft")!.assetId;
    expect(await unpublishCapability(id, AUTHOR)).toBe(true);
    expect((await listCapabilities({ type: "skill", userId: OTHER })).map((c) => c.id)).not.toContain("pub-draft");
  });
});
