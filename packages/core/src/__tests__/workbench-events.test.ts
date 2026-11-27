import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { requirePool } from "../db/pool.js";
import { appendWorkbenchEvent, migrateWorkbenchEvents, readWorkbenchEvents } from "../db/workbench-events.js";
let pg: PgCatalogSchema;
beforeAll(async () => { if (hasCatalogDatabase) { pg = await createPgCatalogSchema("workbench-events"); await migrateWorkbenchEvents(requirePool()); } }, 60_000);
afterAll(async () => { if (hasCatalogDatabase) await pg.cleanup(); });
(hasCatalogDatabase ? describe : describe.skip)("durable workbench events", () => {
  it("replays committed events in stream order and excludes rolled back writes", async () => {
    const pool = requirePool();
    const a = await pool.connect();
    try {
      await a.query("BEGIN");
      await appendWorkbenchEvent(a, "book-a", "state", { value: 0 });
      await a.query("ROLLBACK");
    } finally { a.release(); }
    await Promise.all(Array.from({ length: 10 }, async (_, i) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await appendWorkbenchEvent(client, "book-a", "state", { value: i + 1 });
        await client.query("COMMIT");
      } finally { client.release(); }
    }));
    const first = await readWorkbenchEvents(pool, "book-a", 0, 4);
    const rest = await readWorkbenchEvents(pool, "book-a", first.at(-1)!.sequence);
    expect([...first, ...rest].map((event) => event.sequence)).toEqual([1,2,3,4,5,6,7,8,9,10]);
    expect([...first, ...rest].some((event) => event.data.value === 0)).toBe(false);
    expect(await readWorkbenchEvents(pool, "book-b", 0)).toEqual([]);
  });
});
