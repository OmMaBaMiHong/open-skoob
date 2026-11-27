/**
 * 资产登记的冲突目标 —— book 与其余资产是两套唯一性。
 *
 * 回归（2026-08-29）：`ON CONFLICT (type, slug, creator_user_id)` 推断不到
 * book 的部分索引 `(slug) WHERE type = 'book'`，重复登记直接抛
 * 「duplicate key value violates unique constraint asset_book_slug_unique」。
 *
 * 而 `query()` 是降级返回空数组的，所以失败是**静默**的：补一次登记或重拆
 * 同一本书，assetId 就成了 null，书目从此关联不到资产。实测就是这么丢的。
 */
import { describe, it, expect, afterEach } from "vitest";
import { registerAsset, getAsset } from "../db/asset-registry.js";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { __setPoolForTest } from "../db/pool.js";

let schema: PgCatalogSchema | undefined;

async function useSchema(): Promise<void> {
  schema = await createPgCatalogSchema("asset_upsert");
}

afterEach(async () => {
  __setPoolForTest(null);
  if (schema) { await schema.cleanup(); schema = undefined; }
});

const describeDb = hasCatalogDatabase ? describe : describe.skip;

describeDb("registerAsset 幂等", () => {
  it("同一本书重复登记 → 更新而不是报错（那次静默丢失的根因）", async () => {
    await useSchema();
    const first = await registerAsset({ type: "book", slug: "gou-zai", title: "苟在初圣魔门当人材" });
    expect(first?.id).toBeTruthy();

    const again = await registerAsset({
      type: "book", slug: "gou-zai", title: "苟在初圣魔门当人材",
      blobKey: "s3://skoob-sources/gou-zai/rev/",
    });
    expect(again?.id).toBe(first!.id);
    expect(again?.blobKey).toBe("s3://skoob-sources/gou-zai/rev/");
  });

  it("补登记会补上先前缺的字段，不清空已有的", async () => {
    await useSchema();
    await registerAsset({ type: "book", slug: "b", title: "书", graphId: "g-1", summary: "原摘要" });
    const merged = await registerAsset({ type: "book", slug: "b", title: "书", blobKey: "s3://x/" });
    expect(merged?.graphId).toBe("g-1");        // 没传就保留
    expect(merged?.blobKey).toBe("s3://x/");    // 传了就更新
  });

  it("book 的 slug 是全局唯一 —— 换个创作者也是同一份", async () => {
    await useSchema();
    const a = await registerAsset({ type: "book", slug: "same", title: "同一本", creatorUserId: "1" });
    const b = await registerAsset({ type: "book", slug: "same", title: "同一本", creatorUserId: "2" });
    expect(b?.id).toBe(a!.id);
  });

  it("非 book 资产仍按 (type, slug, 创作者) 区分 —— 写世界观可以有多个版本", async () => {
    await useSchema();
    const a = await registerAsset({ type: "skill", slug: "worldview", title: "写世界观", creatorUserId: "1" });
    const b = await registerAsset({ type: "skill", slug: "worldview", title: "写世界观", creatorUserId: "2" });
    expect(a?.id).not.toBe(b?.id);
  });

  it("登记后能按 (type, slug) 查回来", async () => {
    await useSchema();
    await registerAsset({ type: "book", slug: "q", title: "查得到" });
    expect((await getAsset("book", "q"))?.title).toBe("查得到");
  });
});
