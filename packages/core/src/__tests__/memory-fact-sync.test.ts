import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { MemoryDB } from "../state/memory-db.js";
import { planFactSync } from "@skoob/memory/fact-sync";

/**
 * 事实增量同步的真库回归：打戳 + 插入一条 CTE 原子完成、不物理删除，
 * 双时间轴历史可按章取回（旧实现整层 DELETE 后 getFactsAt 取不到旧值）。
 */
describe.skipIf(!hasCatalogDatabase)("MemoryDB 事实增量同步（PG）", () => {
  let schema: PgCatalogSchema;
  const bookDir = "/tmp/skoob-fact-sync/books/fact-sync-book";

  beforeAll(async () => { schema = await createPgCatalogSchema("factsync"); }, 120_000);
  afterAll(async () => { await schema?.cleanup(); });
  beforeEach(async () => { await schema.truncateAll(); });

  const fact = (predicate: string, object: string, chapter: number) => ({
    subject: "林晚", predicate, object, validFromChapter: chapter, validUntilChapter: null, sourceChapter: chapter,
  });

  it("改值打戳保留历史，getFactsAt / getAllFactsAt 按章取回新旧值", async () => {
    const db = new MemoryDB(bookDir);
    const first = await planFactSync(await db.getCurrentFacts(), [fact("伤势", "重伤未愈", 3), fact("位置", "京城", 3)], 3);
    await db.applyFactChanges(first.invalidations, first.inserts);

    const second = await planFactSync(await db.getCurrentFacts(), [fact("伤势", "痊愈", 10), fact("位置", "京城", 3)], 10);
    expect(second.unchanged).toBe(1);
    const applied = await db.applyFactChanges(second.invalidations, second.inserts);
    expect(applied).toEqual({ invalidated: 1, inserted: 1 });

    expect((await db.getFactsAt("林晚", 5)).map(row => row.object).sort()).toEqual(["京城", "重伤未愈"]);
    expect((await db.getFactsAt("林晚", 10)).map(row => row.object).sort()).toEqual(["京城", "痊愈"]);
    expect((await db.getAllFactsAt(9)).map(row => row.object).sort()).toEqual(["京城", "重伤未愈"]);
    expect(await db.getFactHistory("林晚")).toHaveLength(3);
  });

  it("重复打戳幂等：已失效的行不会被再次改写", async () => {
    const db = new MemoryDB(bookDir);
    const [id] = [await db.addFact(fact("身份", "账房", 2))];
    expect(await db.applyFactChanges([{ id: id!, untilChapter: 5 }], [])).toEqual({ invalidated: 1, inserted: 0 });
    expect(await db.applyFactChanges([{ id: id!, untilChapter: 9 }], [])).toEqual({ invalidated: 0, inserted: 0 });
    expect((await db.getFactHistory("林晚"))[0]?.validUntilChapter).toBe(5);
  });
});
