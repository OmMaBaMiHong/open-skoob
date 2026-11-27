import { afterEach, expect, it } from "vitest";
import type { Pool } from "pg";
import { __setPoolForTest } from "../db/pool.js";
import { getUnlockConfig, updateUnlockConfig } from "../db/book-unlock-store.js";

afterEach(() => __setPoolForTest(null));

it("admin tier updates round-trip through the stored JSON shape", async () => {
  let tiers: unknown = [{ min_words: 300000, price_yuan: 2 }];
  let minGraphEntities = 50;
  const pool = { query: async (sql: string, params: unknown[]) => {
    if (sql.includes("UPDATE book_unlock_config")) {
      tiers = JSON.parse(String(params[2]));
      minGraphEntities = Number(params[3]);
      return { rows: [] };
    }
    return { rows: [{ enabled: true, tiers, min_graph_entities: minGraphEntities }] };
  } } as unknown as Pool;
  __setPoolForTest(pool);

  await updateUnlockConfig({ tiers: [{ minWords: 500000, priceYuan: 3 }], minGraphEntities: 0 });
  expect(tiers).toEqual([{ min_words: 500000, price_yuan: 3 }]);
  expect(await getUnlockConfig()).toEqual({ enabled: true, tiers: [{ minWords: 500000, priceYuan: 3 }], minGraphEntities: 0 });
});
