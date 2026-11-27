/**
 * 章节草稿行(2026-10-29 老板裁决:状态机+草稿机制,替代文件检查点)。
 *
 * 正文是花真钱生成的产物——写作会话一完成就整篇进 PG(短事务,毫秒级),
 * 重试永远从这行读完整内容重写,不再重开会话、不再重付模型费。
 * 结算把渲染好的完整文件包(伏笔池/状态/摘要等)也挂进行里再落盘:
 * 崩在任何一步,重试都是"读行→无条件覆盖",没有半新半旧,没有冲突检测。
 */
import { requirePool, queryStrict } from "./pool.js";

export interface ChapterDraftRow {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly generationRevision: string;
  readonly content: string;
  readonly inputDigest: string;
  readonly simulation: unknown;
  readonly artifacts: Readonly<Record<string, string>>;
  readonly status: string;
  readonly updatedAt: Date;
}

/** 写入/覆盖一章的草稿(同章唯一;重写章换 generation_revision 覆盖旧稿)。 */
export async function saveChapterDraft(args: {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly generationRevision: string;
  readonly content: string;
  readonly inputDigest?: string;
}): Promise<void> {
  await requirePool().query(
    `INSERT INTO chapter_draft (book_id, chapter_number, generation_revision, content, input_digest)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (book_id, chapter_number) DO UPDATE SET
       generation_revision=EXCLUDED.generation_revision, content=EXCLUDED.content,
       input_digest=EXCLUDED.input_digest,
       simulation=COALESCE(chapter_draft.simulation, EXCLUDED.simulation),
       artifacts='{}'::jsonb, status='draft', updated_at=now()`,
    [args.bookId, args.chapterNumber, args.generationRevision, args.content, args.inputDigest ?? ""],
  );
}

/** 章前预演结果先挂草稿行:重试不再重付仿真。 */
export async function saveChapterDraftSimulation(args: {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly generationRevision: string;
  readonly simulation: unknown;
}): Promise<void> {
  await requirePool().query(
    `INSERT INTO chapter_draft (book_id, chapter_number, generation_revision, content, simulation)
     VALUES ($1,$2,$3,'',to_jsonb($4::jsonb))
     ON CONFLICT (book_id, chapter_number) DO UPDATE SET simulation=to_jsonb($4::jsonb), updated_at=now()`,
    [args.bookId, args.chapterNumber, args.generationRevision, args.simulation ?? null],
  );
}

export async function loadChapterDraft(bookId: string, chapterNumber: number): Promise<ChapterDraftRow | null> {
  const rows = await queryStrict<{
    book_id: string; chapter_number: number; generation_revision: string;
    content: string; input_digest: string; simulation: unknown; artifacts: Record<string, string>; status: string; updated_at: Date;
  }>(
    "SELECT book_id,chapter_number,generation_revision,content,input_digest,simulation,artifacts,status,updated_at FROM chapter_draft WHERE book_id=$1 AND chapter_number=$2",
    [bookId, chapterNumber],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    bookId: row.book_id, chapterNumber: row.chapter_number, generationRevision: row.generation_revision,
    content: row.content, inputDigest: row.input_digest ?? "", simulation: row.simulation, artifacts: row.artifacts ?? {}, status: row.status,
    updatedAt: row.updated_at,
  };
}

/** 结算渲染出的完整文件包先落草稿行(意图先入库),再无条件覆盖到对象存储。 */
export async function saveChapterDraftArtifacts(
  bookId: string, chapterNumber: number, artifacts: Readonly<Record<string, string>>,
): Promise<void> {
  await requirePool().query(
    "UPDATE chapter_draft SET artifacts=to_jsonb($3::jsonb), updated_at=now() WHERE book_id=$1 AND chapter_number=$2",
    [bookId, chapterNumber, artifacts],
  );
}

/** 章节完整落盘成功后删行——行里不存终态,终态在章节文件与 book_chapter。 */
export async function deleteChapterDraft(bookId: string, chapterNumber: number): Promise<void> {
  await requirePool().query("DELETE FROM chapter_draft WHERE book_id=$1 AND chapter_number=$2", [bookId, chapterNumber]);
}
