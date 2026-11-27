/**
 * 天衍种子审阅的三条真相：
 *   1. 同一个 seed 反复存只有一行（作者可以改主意）；
 *   2. 「已批准」是 seed 与 entityReview **两侧都批准**，判断放进 SQL ——
 *      放在调用方每次自己判，漏一次就等于让没过审的种子进了仿真；
 *   3. 「没有这条记录」与「没过审」是两回事，不能都报 404。
 *
 * 需要 SKOOB_DATABASE_URL；没配就整体跳过。
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { saveSeedReview, readSeedReview, listSeedReviews, readApprovedSeed } from "../db/seed-review-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;

let pg: PgCatalogSchema;
beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("seedreview"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (hasCatalogDatabase) await pg.cleanup(); });

const rec = (id: string, seedStatus: string, reviewStatus: string, title = `种子 ${id}`) => ({
  seed: { id, status: seedStatus, title },
  entityReview: { status: reviewStatus, reviewer: "我", reviewedAt: "2026-09-05T00:00:00.000Z" },
  updatedAt: "2026-09-05T00:00:00.000Z",
});

describeDb("种子审阅", () => {
  it("同一个 seed 反复存只有一行，后写的覆盖前面的", async () => {
    await saveSeedReview(rec("s1", "approved", "approved", "原标题"));
    await saveSeedReview(rec("s1", "approved", "approved", "改过的标题"));
    expect(await listSeedReviews()).toHaveLength(1);
    expect((await readSeedReview("s1"))?.seed.title).toBe("改过的标题");
  });

  it("两侧都批准才算已批准", async () => {
    await saveSeedReview(rec("ok", "approved", "approved"));
    await saveSeedReview(rec("half", "approved", "rejected"));
    await saveSeedReview(rec("no", "rejected", "rejected"));
    expect(await readApprovedSeed("ok")).toMatchObject({ id: "ok" });
    // 种子标了 approved 但作者审阅是 rejected —— 不能放行
    expect(await readApprovedSeed("half")).toBeNull();
    expect(await readApprovedSeed("no")).toBeNull();
  });

  it("不存在与没过审要能区分开", async () => {
    await saveSeedReview(rec("rejected", "rejected", "rejected"));
    // 两者 readApprovedSeed 都是 null，靠 readSeedReview 分辨
    expect(await readApprovedSeed("rejected")).toBeNull();
    expect(await readSeedReview("rejected")).not.toBeNull();
    expect(await readSeedReview("nope")).toBeNull();
  });

  it("seed 没有 id 直接拒绝写入", async () => {
    await expect(saveSeedReview({ seed: {}, entityReview: {}, updatedAt: "2026-09-05T00:00:00.000Z" }))
      .rejects.toThrow(/seed\.id/u);
  });

  it("列表按 updatedAt 倒序", async () => {
    await saveSeedReview({ ...rec("old", "approved", "approved"), updatedAt: "2026-09-01T00:00:00.000Z" });
    await saveSeedReview({ ...rec("new", "approved", "approved"), updatedAt: "2026-09-04T00:00:00.000Z" });
    expect((await listSeedReviews()).map((r) => r.seed.id)).toEqual(["new", "old"]);
  });
});
