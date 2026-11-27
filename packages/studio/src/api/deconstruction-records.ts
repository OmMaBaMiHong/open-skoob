import type { Hono } from "hono";
import { getBookPersistence } from "@skoob/core";
import { DECONSTRUCTION_MASTERS, type DeconstructionStage } from "@skoob/core";
import {
  deconstructionCompletedSql, queryStrict, requirePool, claimDeconstructionExecution,
  getS3, listObjectKeys, sourceRootPrefix, deleteObjectsStrict,
  invalidateAssetCache, coverUrl,
} from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { DECONSTRUCTION_OWNER_SQL } from "./deconstruction-access.js";
import { statusOf, percentOf, masterOfStage } from "./deconstruction-view.js";
import { isSafeBookId } from "./safety.js";

export class DeconstructionRecordError extends Error {
  constructor(readonly status: 404 | 409 | 401, message: string) { super(message); }
}
export interface RecordActor { readonly userId: string | null; readonly admin: boolean }
type Action = "trash" | "restore" | "purge";
interface RecordFacts {
  slug: string; title: string; owned: boolean; owner_user_id: string | null;
  completed: boolean; protected_assets: boolean; stopped: boolean; deleted_at: Date | null;
  purge_state: "deleting" | "done" | null; source_revision: string | null;
  public: boolean; can_publish: boolean; template_only: boolean; publication_locked: boolean;
}
interface RecordListRow {
  id: string; slug: string; title: string; stage: string; stage_done: number | null; stage_total: number | null;
  updated_at: Date; graph_id: string | null;
  failed_stage: string | null; template_only: boolean;
  book_chapters: number | null; scope_chapters: number | null; paused_flag: boolean;
  completed: boolean; idle_ms: number | string | null;
  deleted_at: Date | null; purge_state: "deleting" | "done" | null;
}

const FACTS_SQL = `SELECT bc.slug,bc.title,bc.template_only,(${DECONSTRUCTION_OWNER_SQL}) AS owned,
  CASE WHEN EXISTS(SELECT 1 FROM book WHERE slug=bc.slug)
       THEN (SELECT owner_user_id FROM book WHERE slug=bc.slug)
       WHEN EXISTS(SELECT 1 FROM tianwang_source WHERE source_id=bc.slug)
       THEN (SELECT owner_user_id FROM tianwang_source WHERE source_id=bc.slug)
       ELSE (SELECT creator_user_id FROM asset WHERE type='book' AND slug=bc.slug LIMIT 1) END AS owner_user_id,
  ${deconstructionCompletedSql('bc')} AS completed,
  (bc.stage='ready' OR bc.deconstructed_at IS NOT NULL OR EXISTS(
     SELECT 1 FROM asset a WHERE a.type='book' AND (a.slug=bc.slug OR a.graph_id=bc.slug)
       AND (a.lifecycle='ready' OR EXISTS(SELECT 1 FROM asset_version v WHERE v.asset_id=a.id)))) AS protected_assets,
  (bc.stage='failed' OR bc.paused_at IS NOT NULL) AS stopped,
  (SELECT deleted_at FROM deconstruction_record_lifecycle WHERE slug=bc.slug) AS deleted_at,
  (SELECT purge_state FROM deconstruction_record_lifecycle WHERE slug=bc.slug) AS purge_state,
  (SELECT canonical_sha256 FROM tianwang_source WHERE source_id=bc.slug) AS source_revision,
  EXISTS(SELECT 1 FROM asset WHERE type='book' AND slug=bc.slug AND visibility='public' AND review_status='approved') AS public,
  EXISTS(SELECT 1 FROM work_publication_reward WHERE kind='deconstruction' AND publication_id=bc.asset_id) AS publication_locked,
  ((${deconstructionCompletedSql('bc')}) AND EXISTS(SELECT 1 FROM asset WHERE type='book' AND slug=bc.slug)) AS can_publish
 FROM book_catalog bc`;

/** Remove only private source copies, never a graph, reusable report or skill file. */
async function cleanupSource(slug: string): Promise<void> {
  const [source] = await queryStrict<{ source_id: string }>("SELECT source_id FROM tianwang_source WHERE source_id=$1", [slug]);
  if (!source) {
    const [book] = await queryStrict("SELECT slug AS id FROM book WHERE slug=$1", [slug]);
    if (book) await getBookPersistence().deleteFile(slug, "deconstruction-scope.json");
    return;
  }
  const s3 = getS3();
  if (!s3) throw new Error("原文存储暂不可用，删除尚未完成，请稍后重试。");
  const root = sourceRootPrefix(slug);
  const objects = await listObjectKeys(root);
  const keys = objects.map(o => o.key).filter(key =>
    key.startsWith(`${root}original/`) || key.startsWith(`${root}canonical/`)
    || key.startsWith(`${root}analysis-book/chapters/`)
    || key.startsWith(`${root}analysis-book/story/index/`)
    || key === `${root}analysis-book/deconstruction-scope.json`
    || key === `${root}analysis-book/general-source-trace.json`);
  await deleteObjectsStrict(keys);
}
interface Dependencies {
  claim: (slug: string) => Promise<{ release(): Promise<void> } | null>;
  cleanupSource: (slug: string) => Promise<void>;
}
const defaults: Dependencies = { claim: slug => claimDeconstructionExecution(slug), cleanupSource };

/** Legacy book deletion must also recognize tombstones after the catalog row is gone. */
export async function hasManagedDeconstruction(slug: string): Promise<boolean> {
  const rows = await queryStrict(`SELECT slug FROM book_catalog WHERE slug=$1
    UNION SELECT slug FROM deconstruction_record_lifecycle WHERE slug=$1`, [slug]);
  return rows.length > 0;
}

/** Both routes use this service; admin changes authorization, never preservation rules. */
export async function manageDeconstructionRecord(slug: string, action: Action, actor: RecordActor, overrides: Partial<Dependencies> = {}): Promise<void> {
  const deps = { ...defaults, ...overrides };
  if (!actor.userId && !actor.admin) throw new DeconstructionRecordError(401, "请先登录。");
  if (!isSafeBookId(slug)) throw new DeconstructionRecordError(404, "记录不存在或无权操作。");
  const load = async () => {
    const [row] = await queryStrict<RecordFacts>(`${FACTS_SQL} WHERE bc.slug=$2`, [actor.userId, slug]);
    if (!row || (!actor.admin && !row.owned)) throw new DeconstructionRecordError(404, "记录不存在或无权操作。");
    return row;
  };
  await load(); // Never expose another user's execution state.
  const lease = await deps.claim(slug);
  if (!lease) throw new DeconstructionRecordError(409, "任务仍在执行，请先停止并等待当前步骤退出。");
  try {
    const row = await load();
    if (action !== "purge" && row.purge_state) throw new DeconstructionRecordError(409, "永久删除尚未完成，请重试永久删除。");
    if (action === "purge" && (row.protected_assets || !row.stopped)) throw new DeconstructionRecordError(409,
      row.protected_assets ? "已有需保留的历史成果，只能删除记录并保留恢复入口。" : "请先停止任务，退出后才能永久删除。");
    if (action === "trash" && !row.completed && !row.stopped) throw new DeconstructionRecordError(409, "请先停止任务，再删除记录。");
    if (action !== "purge") {
      await queryStrict(`INSERT INTO deconstruction_record_lifecycle(slug,owner_user_id,deleted_at)
        VALUES($1,$2,CASE WHEN $3 THEN now() ELSE NULL END)
        ON CONFLICT(slug) DO UPDATE SET deleted_at=EXCLUDED.deleted_at,updated_at=now()`, [slug, row.owner_user_id, action === "trash"]);
      return;
    }
    // Persist intent before object I/O. A retry safely resumes; workers reject this tombstone.
    await queryStrict(`INSERT INTO deconstruction_record_lifecycle(slug,owner_user_id,purge_state,source_snapshot)
      VALUES($1,$2,'deleting',$3::jsonb) ON CONFLICT(slug) DO UPDATE SET purge_state='deleting',updated_at=now()`,
    [slug, row.owner_user_id, JSON.stringify({ title: row.title, revision: row.source_revision })]);
    await deps.cleanupSource(slug);
    const client = await requirePool().connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO deconstruction_asset_origin(asset_id,source_slug,source_title,source_revision)
        SELECT id,$1,$2,$3 FROM asset WHERE graph_id=$1 OR (type='book' AND slug=$1)
        ON CONFLICT(asset_id,source_slug) DO NOTHING`, [slug, row.title, row.source_revision]);
      await client.query(`DELETE FROM user_asset_subscription WHERE user_id=$2 AND asset_id IN
        (SELECT id FROM asset WHERE graph_id=$1 OR (type='book' AND slug=$1))`, [slug, row.owner_user_id]);
      await client.query(`UPDATE asset SET creator_user_id=NULL,creator_name=NULL WHERE creator_user_id=$2
        AND (graph_id=$1 OR (type='book' AND slug=$1))`, [slug, row.owner_user_id]);
      // A writing project and its chapters are independent from its deconstruction attempt.
      await client.query("DELETE FROM tianwang_source WHERE source_id=$1", [slug]);
      await client.query("DELETE FROM book_catalog WHERE slug=$1", [slug]);
      await client.query(`UPDATE deconstruction_record_lifecycle SET owner_user_id=NULL,purge_state='done',
        source_snapshot='{}',updated_at=now() WHERE slug=$1`, [slug]);
      await client.query("COMMIT");
      invalidateAssetCache();
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  } finally { await lease.release(); }
}

/** List only the current user's task records; asset and action facts belong to a selected book. */
export async function listManagedDeconstructionRecords(userId: string, deleted: boolean, includeCover = false) {
  // Use the stored receipt for the list; action routes still verify audit and asset preservation.
  const rows = await queryStrict<RecordListRow>(`SELECT bc.id,bc.slug,bc.title,bc.stage,bc.stage_done,bc.stage_total,bc.updated_at,bc.graph_id,
    bc.failed_stage,bc.template_only,bc.book_chapters,bc.scope_chapters,
    (bc.paused_at IS NOT NULL) AS paused_flag,
    COALESCE(bc.deconstructed_at IS NOT NULL AND bc.book_chapters > 0
      AND bc.scope_chapters=bc.book_chapters,FALSE) AS completed,
    CASE WHEN bc.stage_at IS NULL THEN NULL
      ELSE EXTRACT(EPOCH FROM (now()-bc.stage_at))*1000 END AS idle_ms,
    (SELECT deleted_at FROM deconstruction_record_lifecycle WHERE slug=bc.slug) AS deleted_at,
    (SELECT purge_state FROM deconstruction_record_lifecycle WHERE slug=bc.slug) AS purge_state
    FROM book_catalog bc WHERE (${DECONSTRUCTION_OWNER_SQL})
      AND EXISTS(SELECT 1 FROM deconstruction_record_lifecycle l
        WHERE l.slug=bc.slug AND l.deleted_at IS NOT NULL)=$2
    ORDER BY bc.id DESC`, [userId, deleted]);
  const slugs = rows.map(row => row.slug);
  const covers = new Map<string, string>();
  if (includeCover && slugs.length) {
    type CoverRow = { slug: string; cover_key: string };
    const [assetCovers, bookCovers] = await Promise.all([
      queryStrict<CoverRow>(`SELECT slug,cover_key FROM asset WHERE type='book' AND slug=ANY($2::text[])
        AND cover_key<>'' AND (creator_user_id=$1 OR (visibility='public' AND review_status='approved'))
        ORDER BY (creator_user_id=$1) DESC NULLS LAST,id DESC`, [userId, slugs]).catch(() => []),
      queryStrict<CoverRow>(`SELECT slug,cover_key FROM book WHERE owner_user_id=$1 AND slug=ANY($2::text[])
        AND cover_key<>''`, [userId, slugs]).catch(() => []),
    ]);
    for (const row of assetCovers) if (!covers.has(row.slug)) covers.set(row.slug, row.cover_key);
    for (const row of bookCovers) covers.set(row.slug, row.cover_key);
  }
  const records = await Promise.all(rows.map(async row => {
    const stage = (row.completed ? "ready" : row.stage === "ready" ? "auditing" : row.stage) as DeconstructionStage;
    const currentMaster = masterOfStage((row.stage === "failed" && row.failed_stage
      ? row.failed_stage : stage) as DeconstructionStage);
    const partial = !row.completed && row.scope_chapters !== null && row.book_chapters !== null && row.book_chapters > 0;
    const percent = row.completed ? 100
      : partial ? Math.min(99, Math.max(0, Math.round((row.scope_chapters! / row.book_chapters!) * 100)))
      : percentOf(stage);
    const coverKey = covers.get(row.slug);
    return {
      id: row.id, slug: row.slug, title: row.title, stage, updatedAt: row.updated_at.toISOString(), graphId: row.graph_id,
      status: row.completed ? ("ready" as const) : statusOf(stage),
      stageDone: row.stage_done ?? 0, stageTotal: row.stage_total ?? 0,
      currentMasterName: currentMaster
        ? DECONSTRUCTION_MASTERS.find(m => m.id === currentMaster)?.name ?? null : null,
      paused: !row.completed && (row.paused_flag || row.stage === "ready"),
      idleMs: row.idle_ms === null ? null : Number(row.idle_ms),
      bookChapters: row.book_chapters, scopeChapters: row.scope_chapters, percent,
      deletedAt: row.deleted_at?.toISOString() ?? null, hasCompleted: row.completed,
      canManage: true, templateOnly: row.template_only, deleting: row.purge_state === "deleting",
      ...(coverKey ? { coverUrl: await coverUrl(coverKey) } : {}),
    };
  }));
  return { records };
}

/** Resolve preservation and publication facts only after the user selects this record's actions. */
export async function readDeconstructionRecordActions(userId: string, slug: string) {
  const [row] = await queryStrict<RecordFacts>(`${FACTS_SQL} WHERE bc.slug=$2 AND (${DECONSTRUCTION_OWNER_SQL})`, [userId, slug]);
  if (!row) throw new DeconstructionRecordError(404, "记录不存在或无权操作。");
  return { hasCompleted: row.completed, canDeletePermanently: row.stopped && !row.protected_assets,
    canManage: true, public: row.public, canPublish: row.can_publish, templateOnly: row.template_only, publicationLocked: row.publication_locked,
    deletedAt: row.deleted_at?.toISOString() ?? null, deleting: row.purge_state === "deleting" };
}

export function registerDeconstructionRecordRoutes(app: Hono): void {
  app.get("/api/v1/deconstruction-records", async c => {
    const { userId } = await identityOf(c);
    c.header("Cache-Control", "private, no-store");
    if (!userId) return c.json({ error: { message: "请先登录。" } }, 401);
    return c.json(await listManagedDeconstructionRecords(userId, c.req.query("deleted") === "true", c.req.query("include") === "cover"));
  });
  app.get("/api/v1/deconstruction-records/:slug", async c => {
    const { userId } = await identityOf(c);
    c.header("Cache-Control", "private, no-store");
    if (!userId) return c.json({ error: { message: "请先登录。" } }, 401);
    try { return c.json(await readDeconstructionRecordActions(userId, c.req.param("slug")!)); }
    catch (error) {
      if (error instanceof DeconstructionRecordError) return c.json({ error: { message: error.message } }, error.status);
      throw error;
    }
  });
  for (const action of ["trash", "restore", "purge"] as const) {
    const path = `/api/v1/deconstruction-records/:slug${action === "purge" ? "" : `/${action}`}`;
    app.on(action === "purge" ? "DELETE" : "POST", path, async c => {
      const { userId } = await identityOf(c);
      try { await manageDeconstructionRecord(c.req.param("slug")!, action, { userId, admin: false }); return c.json({ ok: true }); }
      catch (error) {
        if (error instanceof DeconstructionRecordError) return c.json({ error: { message: error.message } }, error.status);
        throw error;
      }
    });
  }
}
