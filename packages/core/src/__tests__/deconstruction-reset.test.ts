/**
 * 拆书重置测试。
 *
 * 要证明的核心是**它不会误伤正在跑的任务**：重置放行得太松，等于允许对一个
 * 真在拆的书再开一个，两个一起往同一张图谱里写。所以判据不能只看状态，
 * 要看多久没动。
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { resetDeconstruction, STALE_STAGE_MS } from "../db/deconstruction-state.js";
import { query, queryStrict } from "../db/pool.js";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";

const SLUG = "reset-test-book";
const describeDb = hasCatalogDatabase ? describe : describe.skip;

let pg: PgCatalogSchema;

/**
 * 把测试书写成指定状态与「上次推进时间」。
 *
 * status 与 failed_* 必须跟着 stage 走——库里有 CHECK 约束盯着一致性
 * （`book_catalog_stage_consistent` / `book_catalog_failure_located`）。
 * 造数据时糊弄过去，测的就不是真实形态了。
 */
async function seed(stage: string, stageAgoMs: number): Promise<void> {
  const status = stage === "pending" ? "not_started"
    : stage === "ready" ? "ready"
      : stage === "failed" ? "failed" : "in_progress";
  const failedStage = stage === "failed" ? "profiling" : null;
  const failedReason = stage === "failed" ? "档案没生成" : null;
  /*
   * ready 另有一道约束（book_catalog_ready_complete）：图谱/母本/资产/专家团
   * 缺一不可——它正是防「空拆书被标成 ready」的那道。所以要在同一条 INSERT 里
   * 填齐，分两步写会在第一步就被拦下。
   */
  const ready = stage === "ready";
  const chapterCount = ready ? 12 : null;
  const auditReport = ready ? JSON.stringify({
    passed: true,
    completion: { assetsProcessed: true, bookChapters: chapterCount, analyzedChapters: chapterCount },
  }) : null;
  // asset_id 是外键，ready 态要有真实资产行——照 beginDeconstruction 的写法建一条。
  let assetId: number | null = null;
  if (ready) {
    const rows = await queryStrict<{ id: number }>(
      `INSERT INTO asset (type, slug, title, creator_user_id, visibility,
                          graph_id, lifecycle, origin)
       VALUES ('book', $1, '重置测试书', 'tester', 'private', $1, 'ready', 'deconstructed')
       RETURNING id`,
      [SLUG],
    );
    assetId = rows[0]?.id ?? null;
  }
  await queryStrict(
    `INSERT INTO book_catalog
       (slug, title, stage, deconstruction_status, stage_at, failed_stage, failed_reason,
        graph_id, source_blob_key, asset_id, agent_count, book_chapters, scope_chapters,
        deconstructed_at, audit_report)
     VALUES ($1, '重置测试书', $2, $4, now() - ($3 || ' milliseconds')::interval, $5, $6,
             $7, $8, $9::bigint, $10, $11, $12,
             CASE WHEN $11::integer IS NOT NULL THEN now() ELSE NULL END, $13::jsonb)
     ON CONFLICT (slug) DO UPDATE SET
       stage = EXCLUDED.stage,
       deconstruction_status = EXCLUDED.deconstruction_status,
       stage_at = EXCLUDED.stage_at,
       failed_stage = EXCLUDED.failed_stage,
       failed_reason = EXCLUDED.failed_reason,
       book_chapters = EXCLUDED.book_chapters,
       scope_chapters = EXCLUDED.scope_chapters,
       deconstructed_at = EXCLUDED.deconstructed_at,
       audit_report = EXCLUDED.audit_report`,
    [
      SLUG, stage, String(stageAgoMs), status, failedStage, failedReason,
      ready ? SLUG : null,
      ready ? `${SLUG}/rev1/` : null,
      assetId,
      ready ? 12 : 0,
      chapterCount,
      chapterCount,
      auditReport,
    ],
  );
}

async function stageOf(): Promise<string | undefined> {
  const rows = await query<{ stage: string }>(
    `SELECT stage FROM book_catalog WHERE slug = $1`, [SLUG], [],
  );
  return rows[0]?.stage;
}

describeDb("resetDeconstruction", () => {
  // 每个用例一套独立 schema：表结构与生产一致（跑真实迁移），用例之间互不可见。
  beforeAll(async () => { pg = await createPgCatalogSchema("reset"); }, 60_000);
beforeEach(async () => { await pg.truncateAll(); });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("卡在中间关且长时间没动 → 放行", async () => {
    // 正是《红楼抄家后》的处境：停在 stored，而推进它的东西已经不存在了
    await seed("stored", STALE_STAGE_MS + 60_000);
    const out = await resetDeconstruction({ slug: SLUG });

    expect(out.ok).toBe(true);
    expect(out.previousStage).toBe("stored");
    expect(await stageOf()).toBe("pending");
  });

  it("刚刚还在推进 → 拒绝，不误伤在跑的任务", async () => {
    await seed("chaptering", 60_000);
    const out = await resetDeconstruction({ slug: SLUG });

    expect(out.ok).toBe(false);
    expect(out.reason).toContain("仍在拆解中");
    // 状态没被动过
    expect(await stageOf()).toBe("chaptering");
  });

  it("force 能强制重置刚推进过的任务——但必须显式要", async () => {
    await seed("chaptering", 60_000);
    expect((await resetDeconstruction({ slug: SLUG })).ok).toBe(false);

    const forced = await resetDeconstruction({ slug: SLUG, force: true });
    expect(forced.ok).toBe(true);
    expect(await stageOf()).toBe("pending");
  });

  it("failed 直接放行，不看时间——它本来就允许重开", async () => {
    await seed("failed", 1_000);
    const out = await resetDeconstruction({ slug: SLUG });

    expect(out.ok).toBe(true);
    expect(await stageOf()).toBe("pending");
    // 失败痕迹要清掉，否则列表上还挂着红字
    const rows = await query<{ failed_reason: string | null }>(
      `SELECT failed_reason FROM book_catalog WHERE slug = $1`, [SLUG], [],
    );
    expect(rows[0]?.failed_reason).toBeNull();
  });

  it("已拆完的书不给重置——会覆盖别人正在用的模板", async () => {
    await seed("ready", STALE_STAGE_MS * 10);
    const out = await resetDeconstruction({ slug: SLUG });

    expect(out.ok).toBe(false);
    expect(out.reason).toContain("已经拆完");
    expect(await stageOf()).toBe("ready");
  });

  it("没有记录时给得出话的错，不抛", async () => {
    const out = await resetDeconstruction({ slug: "查无此书" });
    expect(out.ok).toBe(false);
    expect(out.reason).toContain("没有");
  });

  it("重置会清掉阶段内进度——否则新一轮会从一个假的分子开始", async () => {
    await seed("chaptering", STALE_STAGE_MS + 1);
    await queryStrict(`UPDATE book_catalog SET stage_done = 856 WHERE slug = $1`, [SLUG]);

    await resetDeconstruction({ slug: SLUG });

    const rows = await query<{ stage_done: number }>(
      `SELECT stage_done FROM book_catalog WHERE slug = $1`, [SLUG], [],
    );
    expect(rows[0]?.stage_done).toBe(0);
  });
});
