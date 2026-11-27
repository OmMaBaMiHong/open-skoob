/**
 * 短篇小说 —— 元数据进 PG，正文在数据目录 shorts/<story_id>/。
 *
 * 表里每一行对应一次一次性生成任务：发起人在聊天里确认意图卡后由后台执行器
 * 建行并随管线推进更新 stage/status，完成后写标题与简介。阅读页、作品库列表、
 * 聊天进度回填都查这张表；正文内容按 story_id 到磁盘读。
 */
import { query, queryStrict } from "./pool.js";

export type ShortStoryStatus = "generating" | "succeeded" | "failed";

export interface ShortStoryRow {
  readonly id: number;
  readonly ownerUserId: string;
  readonly storyId: string;
  readonly title: string;
  readonly language: "zh" | "en";
  readonly chapterCount: number;
  readonly charsPerChapter: number;
  readonly status: ShortStoryStatus;
  readonly stage: string;
  readonly direction: string;
  readonly synopsis: string;
  readonly coverKey: string;
  readonly sessionId: string;
  readonly error: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface Row {
  id: string | number;
  owner_user_id: string;
  story_id: string;
  title: string;
  language: string;
  chapter_count: number;
  chars_per_chapter: number;
  status: ShortStoryStatus;
  stage: string;
  direction: string;
  synopsis: string;
  cover_key: string;
  session_id: string;
  error: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toRow(r: Row): ShortStoryRow {
  return {
    id: Number(r.id),
    ownerUserId: r.owner_user_id,
    storyId: r.story_id,
    title: r.title,
    language: r.language === "en" ? "en" : "zh",
    chapterCount: r.chapter_count,
    charsPerChapter: r.chars_per_chapter,
    status: r.status,
    stage: r.stage,
    direction: r.direction,
    synopsis: r.synopsis,
    coverKey: r.cover_key,
    sessionId: r.session_id,
    error: r.error,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

const COLUMNS = `id, owner_user_id, story_id, title, language, chapter_count, chars_per_chapter,
                 status, stage, direction, synopsis, cover_key, session_id, error, created_at, updated_at`;

export async function createShortStory(input: {
  readonly ownerUserId: string;
  readonly storyId: string;
  readonly title?: string;
  readonly language?: "zh" | "en";
  readonly chapterCount?: number;
  readonly charsPerChapter?: number;
  readonly direction?: string;
  readonly sessionId?: string;
}): Promise<ShortStoryRow> {
  const rows = await query<Row>(
    `INSERT INTO short_story (owner_user_id, story_id, title, language, chapter_count, chars_per_chapter, direction, session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (story_id) DO UPDATE SET
       owner_user_id = EXCLUDED.owner_user_id,
       status = 'generating',
       error = '',
       updated_at = now()
     RETURNING ${COLUMNS}`,
    [input.ownerUserId, input.storyId, input.title ?? "", input.language ?? "zh",
      input.chapterCount ?? 12, input.charsPerChapter ?? 1000, input.direction ?? "", input.sessionId ?? ""],
  );
  return toRow(rows[0]!);
}

/** 进度心跳：后台执行器随管线阶段推进更新（不改动其他字段）。 */
export async function updateShortStoryProgress(input: {
  readonly storyId: string;
  readonly stage: string;
}): Promise<void> {
  await query(
    `UPDATE short_story SET stage = $2, updated_at = now() WHERE story_id = $1`,
    [input.storyId, input.stage],
  );
}

export async function finishShortStory(input: {
  readonly storyId: string;
  readonly status: "succeeded" | "failed";
  readonly title?: string;
  readonly synopsis?: string;
  readonly coverKey?: string;
  readonly error?: string;
}): Promise<void> {
  await query(
    `UPDATE short_story SET
       status = $2,
       title = CASE WHEN $3 <> '' THEN $3 ELSE title END,
       synopsis = CASE WHEN $4 <> '' THEN $4 ELSE synopsis END,
       cover_key = CASE WHEN $5 <> '' THEN $5 ELSE cover_key END,
       error = $6,
       stage = '',
       updated_at = now()
     WHERE story_id = $1`,
    [input.storyId, input.status, input.title ?? "", input.synopsis ?? "", input.coverKey ?? "", input.error ?? ""],
  );
}

/** 我的短篇列表（作品库合并用），新更新的在前。 */
export async function listShortStories(input: {
  readonly ownerUserId: string;
  readonly limit?: number;
  readonly status?: ShortStoryStatus;
  readonly title?: string;
  readonly strict?: boolean;
}): Promise<ReadonlyArray<ShortStoryRow>> {
  const params: unknown[] = [input.ownerUserId, input.limit ?? 200];
  const conditions = ["owner_user_id = $1"];
  if (input.status) { params.push(input.status); conditions.push(`status = $${params.length}`); }
  if (input.title?.trim()) {
    params.push(input.title.trim().replace(/[\\%_]/gu, "\\$&"));
    conditions.push(`title ILIKE '%' || $${params.length} || '%'`);
  }
  const rows = await (input.strict ? queryStrict<Row> : query<Row>)(
    `SELECT ${COLUMNS} FROM short_story WHERE ${conditions.join(" AND ")} ORDER BY updated_at DESC LIMIT $2`,
    params,
  );
  return rows.map(toRow);
}

/** Library cards do not read the generation direction, synopsis, session or error text. */
export async function listShortStoryCards(ownerUserId: string) {
  return queryStrict<{ id: number; title: string; language: string; chapterCount: number; charsPerChapter: number;
    status: ShortStoryStatus; createdAt: string; updatedAt: string }>(
    `SELECT id,COALESCE(NULLIF(title,''),NULLIF(left(direction,40),''),'未命名短篇') AS title,
            language,chapter_count AS "chapterCount",chars_per_chapter AS "charsPerChapter",status,
            created_at AS "createdAt",updated_at AS "updatedAt"
       FROM short_story WHERE owner_user_id=$1 ORDER BY updated_at DESC`, [ownerUserId]);
}

export async function getShortStory(input: {
  readonly id?: number;
  readonly storyId?: string;
}): Promise<ShortStoryRow | null> {
  if (!input.id && !input.storyId) return null;
  const rows = input.id
    ? await query<Row>(`SELECT ${COLUMNS} FROM short_story WHERE id = $1`, [input.id])
    : await query<Row>(`SELECT ${COLUMNS} FROM short_story WHERE story_id = $1`, [input.storyId]);
  return rows[0] ? toRow(rows[0]) : null;
}

/** 只删行不删文件：正文在磁盘上，误删可凭 story_id 恢复；清理文件走维护脚本。 */
export async function deleteShortStory(input: { readonly id: number; readonly ownerUserId: string }): Promise<boolean> {
  const rows = await query<{ id: number }>(
    `DELETE FROM short_story WHERE id = $1 AND owner_user_id = $2 RETURNING id`,
    [input.id, input.ownerUserId],
  );
  return rows.length > 0;
}
