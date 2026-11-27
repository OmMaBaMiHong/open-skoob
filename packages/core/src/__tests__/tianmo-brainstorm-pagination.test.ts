import { afterAll, beforeAll, expect, it } from "vitest";
import { requirePool, __setPoolForTest, closePool } from "../db/pool.js";
import { listActiveBrainstormCards, getBrainstormCard } from "../db/tianmo-brainstorm-store.js";
import type { Pool, PoolClient } from "pg";

let pool: Pool, client: PoolClient;
beforeAll(async () => {
  pool = requirePool(); client = await pool.connect();
  await client.query("BEGIN");
  // 所有样本仅在当前连接的临时表中，原表数据不变。
  // INCLUDING IDENTITY 不能省：迁移 096 之后 id 是 GENERATED ALWAYS AS IDENTITY，
  // 而 LIKE ... INCLUDING DEFAULTS **不复制 identity**，临时表的 id 就成了
  // 「NOT NULL 且没有默认值」，插入直接违反非空约束。
  await client.query("CREATE TEMP TABLE tianmo_brainstorm_card (LIKE tianmo_brainstorm_card INCLUDING DEFAULTS INCLUDING IDENTITY) ON COMMIT DROP");
  __setPoolForTest({ query: (sql: string, params: unknown[]) => client.query(sql, params) } as unknown as Pool);
  await client.query(`INSERT INTO pg_temp.tianmo_brainstorm_card
    (slug,topic_id,batch_date,original_title,title,genre,core_conflict,protagonist,premise,full_plan,created_at,click_count,pinned,status)
    SELECT 'card-' || n, 'topic-' || n, '2026-09-12', 'source', 'title', 'genre', 'conflict', 'hero', 'premise', '{}',
      '2026-09-12T00:00:00Z'::timestamptz + (n / 2) * interval '1 second',
      CASE WHEN n=1 THEN 99999 ELSE n END, n=1, CASE WHEN n=2 THEN 'expired' ELSE 'active' END
    FROM generate_series(1,25) n`);
});
afterAll(async () => { if (client) { await client.query("ROLLBACK"); client.release(); } __setPoolForTest(pool); await closePool(); });

it("prioritizes generation time over old popularity and pinning, then uses interest within equal timestamps", async () => {
  const rows = await listActiveBrainstormCards(30, { includeHistory: true });
  expect(rows.map(row => row.id)).toEqual(Array.from({ length: 25 }, (_, i) => `card-${25 - i}`));
  expect(rows.at(-1)?.pinned).toBe(true);
  expect(rows.find(row => row.id === "card-2")?.status).toBe("expired");
});

it("paginates all historical cards exactly once, including after a newer card arrives", async () => {
  const first = await listActiveBrainstormCards(12, { includeHistory: true });
  await client.query(`INSERT INTO pg_temp.tianmo_brainstorm_card
    (slug,topic_id,batch_date,original_title,title,genre,core_conflict,protagonist,premise,full_plan,created_at)
    VALUES ('arriving','new-topic','2026-09-13','source','new title','genre','conflict','hero','premise','{}','2026-09-13T00:00:00Z')`);
  const second = await listActiveBrainstormCards(12, { includeHistory: true, after: first.at(-1)!.id });
  const third = await listActiveBrainstormCards(12, { includeHistory: true, after: second.at(-1)!.id });
  const all = [...first, ...second, ...third];
  expect(all).toHaveLength(25); expect(new Set(all.map(row => row.id)).size).toBe(25);
  expect(await listActiveBrainstormCards(12, { includeHistory: true, after: third.at(-1)!.id })).toEqual([]);
  expect((await listActiveBrainstormCards(30)).some(row => row.status === "expired")).toBe(false);
});

it("summary pagination retains labels while single-card detail preserves full creation material", async () => {
  const fullPlan = { strategyLabel: "规则怪谈", rules: ["完整世界规则"], outline: "长文".repeat(4000) };
  const synopsis = "完整简介".repeat(300);
  await client.query("UPDATE pg_temp.tianmo_brainstorm_card SET full_plan=$2,synopsis=$3 WHERE slug=$1", ["card-25", JSON.stringify(fullPlan), synopsis]);
  const summary = (await listActiveBrainstormCards(12, { includeHistory: true, summary: true })).find(c=>c.id==="card-25")!;
  expect(summary.fullPlan).toBeNull(); expect(summary.synopsis).toHaveLength(240);
  expect(summary).toMatchObject({ strategyLabel: "规则怪谈" });
  const detail = await getBrainstormCard(summary.id);
  expect(detail).toMatchObject({ fullPlan, synopsis });
  expect((await listActiveBrainstormCards(12, { includeHistory: true })).find(c=>c.id===summary.id)).toMatchObject({ fullPlan, synopsis });
  expect(await getBrainstormCard("missing")).toBeNull();
});
