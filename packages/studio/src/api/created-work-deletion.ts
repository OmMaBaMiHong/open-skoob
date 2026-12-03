import { assertBookId, deleteBook, deleteObjectsStrict, getS3, listObjectKeys, requirePool, invalidateAssetCache } from "@skoob/core/db";
import { purgeNarrativeDomain } from "@skoob/memory/storage/narrative-store";
import { ApiError } from "./errors.js";

// ponytail: one API process; use a simulation lease if simulation execution becomes distributed.
const processStartedAt = new Date(Date.now() - process.uptime() * 1000);

/** All public delete entry points use this service; deconstruction retention is independent. */
export async function deleteCreatedWork(
  bookId: string, userId: string | null,
  removeGraph: (graphId: string, preserveSource: boolean) => Promise<void>,
): Promise<void> {
  assertBookId(bookId);
  if (!userId) throw new ApiError(401, "LOGIN_REQUIRED", "请先登录。");
  if (!getS3()) throw new ApiError(503, "STORAGE_UNAVAILABLE", "作品存储暂不可用，请稍后重试删除。");
  const db = await requirePool().connect();
  let workflows: string[] = [];
  let graphId = bookId;
  let coverKey = "";
  let preserveSource = false;
  try {
    await db.query("BEGIN");
    const projectionLock = await db.query<{ locked: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked", [`book-content:${bookId}`]);
    if (!projectionLock.rows[0]?.locked) throw busy();
    await db.query("SELECT pg_advisory_xact_lock(hashtext('skoob:book-write'),hashtext($1))", [bookId]);
    const book = (await db.query<{ owner_user_id: string; config: Record<string, unknown>; cover_key: string }>(
      "SELECT owner_user_id,config,cover_key FROM book WHERE slug=$1 FOR UPDATE", [bookId],
    )).rows[0];
    const member = book && book.owner_user_id !== userId
      ? (await db.query("SELECT 1 FROM book_member WHERE book_id=$1 AND user_id=$2 AND role='co_creator'", [bookId, userId])).rowCount : 0;
    if (!book || (book.owner_user_id !== userId && !member)) throw new ApiError(404, "NOT_YOUR_BOOK", "作品不存在或无权删除。");
    const writers = await db.query(`SELECT user_id FROM book_member WHERE book_id=$1 AND role='co_creator' AND user_id<>$2`, [bookId, book.owner_user_id]);
    if (writers.rowCount && !(await db.query(`SELECT id FROM book_consensus_request
      WHERE book_id=$1 AND action='delete_book' AND status='executed' LIMIT 1`, [bookId])).rowCount) {
      throw new ApiError(409, "CONSENSUS_REQUIRED", "共创作品需要全体写作者确认后才能删除。");
    }
    const loopId = (book.config.creationLoop as { loopId?: string } | undefined)?.loopId;
    workflows = (await db.query<{ workflow_id: string }>(
      `SELECT workflow_id FROM workflow_streams WHERE (book_id=$1 AND workflow_id LIKE 'creation-%') OR workflow_id=$2 FOR UPDATE`, [bookId, loopId ?? null],
    )).rows.map(row => row.workflow_id);
    // Same initialization lock as general-agent start/stop; it must remain held until commit.
    for (const workflow of new Set([...workflows, ...(loopId ? [loopId] : [])])) {
      const lock = await db.query<{ claimed: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext('skoob:general-creation'),hashtext($1)) AS claimed", [workflow]);
      if (!lock.rows[0]?.claimed) throw busy();
    }
    const running = await db.query(`SELECT 1 FROM book_write_lock WHERE book_id=$1 AND heartbeat_at>now()-interval '3 minutes'
      UNION ALL SELECT 1 FROM workflow_leases WHERE workflow_id=ANY($2::text[]) AND lease_expires_at>$3
      UNION ALL SELECT 1 FROM tianyan_run WHERE book_id=$1 AND status IN ('pending','running')
        AND updated_at >= $4 LIMIT 1`, [bookId, workflows, Date.now(), processStartedAt]);
    if (running.rowCount) throw busy();
    // A retry keeps this fence; it contains no manuscript or personal metadata.
    await db.query("INSERT INTO book_deletion(slug) VALUES($1) ON CONFLICT DO NOTHING", [bookId]);
    await db.query("UPDATE workflow_streams SET status='cancelled' WHERE workflow_id=ANY($1::text[])", [workflows]);
    preserveSource = Boolean((await db.query(`SELECT 1 FROM tianwang_source WHERE source_id=$1
      UNION ALL SELECT 1 FROM book_catalog WHERE slug=$1 LIMIT 1`, [bookId])).rowCount);
    graphId = typeof book.config.tianyanGraphId === "string" ? book.config.tianyanGraphId : bookId;
    // Never delete another source's graph merely because an old config points to it.
    if (graphId !== bookId) preserveSource = true;
    coverKey = book.cover_key;
    if (coverKey && (await db.query(`SELECT 1 FROM book WHERE slug<>$1 AND cover_key=$2
      UNION ALL SELECT 1 FROM asset WHERE cover_key=$2 AND ($3 OR type<>'book' OR slug IS DISTINCT FROM $1)
      UNION ALL SELECT 1 FROM agent WHERE cover_key=$2 AND ($3 OR origin IS DISTINCT FROM ('book:'||$1)
        OR EXISTS(SELECT 1 FROM agent_book WHERE agent_id=agent.id AND book_id<>$1)) LIMIT 1`, [bookId, coverKey, preserveSource])).rowCount) coverKey = "";
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }

  await deleteBook(bookId, async transaction => {
    const keys = [coverKey, ...(await listObjectKeys(`manuscripts/${bookId}/`)).map(row => row.key)];
    for (const workflow of workflows) keys.push(...(await listObjectKeys(`workflow-artifacts/${workflow}/`)).map(row => row.key));
    await deleteObjectsStrict([...new Set(keys.filter(Boolean))]);
    await removeGraph(graphId, preserveSource);
    await deleteRows(transaction, bookId, workflows, preserveSource);
  });
  invalidateAssetCache();
}

const busy = () => new ApiError(409, "BOOK_BUSY", "作品正在生成，请先暂停并等待当前任务退出，再删除作品。");

type DeletionTransaction = Parameters<NonNullable<Parameters<typeof deleteBook>[1]>>[0];

async function deleteRows(db: DeletionTransaction, bookId: string, workflows: string[], preserveSource: boolean): Promise<void> {
  // No foreign keys: remove child rows explicitly; every predicate is book scoped.
  for (const table of ["chat_read_state", "chat_message", "chat_participant"]) {
    await db.query(`DELETE FROM ${table} WHERE session_id IN (SELECT id FROM chat_session WHERE book_id=$1)`, [bookId]);
  }
  for (const [table, parent, column] of [["book_gate_vote", "book_gate_review", "review_id"], ["book_consensus_vote", "book_consensus_request", "request_id"]]) {
    await db.query(`DELETE FROM ${table} WHERE ${column} IN (SELECT id FROM ${parent} WHERE book_id=$1)`, [bookId]);
  }
  // Workbench agent conversations are user-owned: unbind them, don't erase unrelated dialogue.
  await db.query("UPDATE agent_session SET book_id=NULL WHERE book_id=$1", [bookId]);
  await db.query(`DELETE FROM decon_share_token WHERE slug=$1 AND source='book'`, [bookId]);
  for (const table of ["chat_session", "book_prompt_selection", "book_prompt_task_selection", "book_source_topic", "book_room_settings", "book_pen_override", "book_proposal", "book_gate_review", "book_consensus_request", "workbench_events", "workbench_streams", "factory_task", "tianyan_run"]) {
    await db.query(`DELETE FROM ${table} WHERE book_id=$1`, [bookId]);
  }
  await db.query("DELETE FROM book_branch WHERE branch_book_id=$1 OR canon_book_id=$1", [bookId]);
  // 叙事记忆清除走统一记忆包（治理 P1：SQL 唯一属于 packages/memory），在本事务连接上执行。
  await purgeNarrativeDomain(db, "book", bookId);
  for (const table of ["workflow_artifact", "workflow_steps", "workflow_events", "workflow_leases", "workflow_streams"]) await db.query(`DELETE FROM ${table} WHERE workflow_id=ANY($1::text[])`, [workflows]);
  await db.query("DELETE FROM agent_book WHERE book_id=$1", [bookId]);
  // Mother graphs and their expert teams can share the historical ID: preserve them intact.
  if (!preserveSource) {
    const agents = (await db.query<{ id: string }>(`SELECT id FROM agent WHERE origin=$1 AND NOT EXISTS
      (SELECT 1 FROM agent_book WHERE agent_id=agent.id)`, [`book:${bookId}`])).rows.map(row => row.id);
    await db.query("UPDATE agent SET parent_id=NULL WHERE parent_id=ANY($1::bigint[])", [agents]);
    await db.query("DELETE FROM agent WHERE id=ANY($1::bigint[])", [agents]);
    const assets = (await db.query<{ id: string }>("SELECT id FROM asset WHERE type='book' AND slug=$1", [bookId])).rows.map(row => row.id);
    await db.query("DELETE FROM book_source_template WHERE book_asset_id=ANY($1::bigint[])", [assets]);
    for (const table of ["asset_version", "asset_content", "asset_usage", "asset_contribution", "user_asset_subscription"]) await db.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::bigint[])`, [assets]);
    await db.query("DELETE FROM asset WHERE id=ANY($1::bigint[])", [assets]);
  }
}

/** One atomic Cypher write. Shared source data is never inferred from a display title. */
export const CREATED_WORK_GRAPH_DELETE = `
  CALL {
  MATCH (n) WHERE
    ($preserveSource=false AND n.graph_id=$bookId AND NOT (n:Genre OR n:Setting OR n:AgentTemplate OR n:Skill OR n:SourceBook OR n:Author OR n:NovelTemplate))
    OR (n:SimEvent AND n.graph_id=$bookId)
    OR (n:Book AND n.book_id=$bookId)
  DETACH DELETE n
  }
  CALL {
    MATCH ()-[r]->() WHERE r.graph_id=$bookId AND $preserveSource=false DELETE r
  }`;
