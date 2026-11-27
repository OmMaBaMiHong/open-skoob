/**
 * 母本登记（PG）+ 正文（对象存储）。
 *
 * 替代 `.skoob/tianwang/sources/<id>/`——那个形状是「登记与内容都在磁盘，
 * 列表靠扫目录」。换掉它的理由不是快慢，是**存和查必须是同一个真相源**：
 *
 *   - 老形状里同一份文本存了三遍（原件 / 归一 / 按章切开），61MB 里唯一
 *     内容约 20MB；
 *   - 而且只有「按章切开」那份进过对象存储，原件与归一文一个字节都没有——
 *     换台机器母本就没了，且没有任何提示（实测《无限恐怖》在对象存储里
 *     0 个对象，本地 8.5MB）。
 *
 * 现在：登记是业务事实 → PG；正文是大内容 → 对象存储。磁盘上不留。
 *
 * 对象布局（与 upload-store 的原件键对齐，不另起一套）：
 *   tianwang/sources/<id>/original/<fileName>
 *   tianwang/sources/<id>/canonical/source.txt
 *   tianwang/sources/<id>/analysis-book/story/index/tianwang-index.v2.json
 *   tianwang/sources/<id>/analysis-book/chapters/<file>.md
 */
import { assertSafeRelativePath } from "../utils/chapter-file.js";
import { putSourceObject, readSourceObjectText, readSourceObjectBytes } from "./source-store.js";
import { queryStrict } from "./pool.js";
import { currentUserId } from "../llm/credential-port.js";

export interface TianwangSourceRow {
  readonly sourceId: string;
  readonly title: string;
  readonly author: string;
  readonly state: "undeconstructed" | "deconstructed";
  readonly sourceEncoding: string;
  readonly normalizedEncoding: string;
  readonly originalSha256: string;
  readonly canonicalSha256: string;
  readonly originalFileName: string;
  readonly chapterCount: number;
  readonly createdAt: string;
  /** 谁上传的。NULL = 038 迁移前的存量（视为平台共享）。 */
  readonly ownerUserId: string | null;
}

/** sourceId 会被拼进对象键——脏值等于让人写到别的前缀去。 */
export function isValidSourceId(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,127}$/u.test(value);
}

export function assertSourceId(value: string): void {
  if (!isValidSourceId(value)) {
    throw new Error(`sourceId is invalid: ${value}`);
  }
}

/** 母本在对象存储里的根前缀。 */
export function sourceRootPrefix(sourceId: string): string {
  assertSourceId(sourceId);
  return `tianwang/sources/${sourceId}/`;
}

export function originalKey(sourceId: string, fileName: string): string {
  return `${sourceRootPrefix(sourceId)}original/${fileName}`;
}

export function canonicalKey(sourceId: string): string {
  return `${sourceRootPrefix(sourceId)}canonical/source.txt`;
}

/** 拆书工作副本的根：索引与章节都挂在它下面。 */
export function analysisBookPrefix(sourceId: string): string {
  return `${sourceRootPrefix(sourceId)}analysis-book/`;
}

interface Raw {
  source_id: string; title: string; author: string; state: string;
  source_encoding: string; normalized_encoding: string;
  original_sha256: string; canonical_sha256: string;
  original_file_name: string; chapter_count: number; created_at: Date;
  owner_user_id: string | null;
}

function toRow(r: Raw): TianwangSourceRow {
  return {
    sourceId: r.source_id, title: r.title, author: r.author,
    state: r.state === "deconstructed" ? "deconstructed" : "undeconstructed",
    sourceEncoding: r.source_encoding, normalizedEncoding: r.normalized_encoding,
    originalSha256: r.original_sha256, canonicalSha256: r.canonical_sha256,
    originalFileName: r.original_file_name, chapterCount: r.chapter_count,
    createdAt: r.created_at.toISOString(), ownerUserId: r.owner_user_id,
  };
}

export async function registerSource(input: Omit<TianwangSourceRow, "createdAt" | "state" | "ownerUserId"> & {
  readonly state?: "undeconstructed" | "deconstructed";
}): Promise<TianwangSourceRow> {
  assertSourceId(input.sourceId);
  const rows = await queryStrict<Raw>(
    `INSERT INTO tianwang_source (
       source_id, title, author, state, source_encoding, normalized_encoding,
       original_sha256, canonical_sha256, original_file_name, chapter_count,
       owner_user_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (source_id) DO UPDATE SET
       owner_user_id = COALESCE(tianwang_source.owner_user_id, EXCLUDED.owner_user_id),
       title = EXCLUDED.title, author = EXCLUDED.author,
       source_encoding = EXCLUDED.source_encoding,
       normalized_encoding = EXCLUDED.normalized_encoding,
       original_sha256 = EXCLUDED.original_sha256,
       canonical_sha256 = EXCLUDED.canonical_sha256,
       original_file_name = EXCLUDED.original_file_name,
       chapter_count = EXCLUDED.chapter_count,
       updated_at = now()
     RETURNING *`,
    [
      input.sourceId, input.title, input.author, input.state ?? "undeconstructed",
      input.sourceEncoding, input.normalizedEncoding,
      input.originalSha256, input.canonicalSha256,
      input.originalFileName, input.chapterCount, currentUserId(),
    ],
  );
  return toRow(rows[0]!);
}

export async function listSources(page?: { ownerUserId: string; after?: string; limit: number }): Promise<ReadonlyArray<TianwangSourceRow>> {
  if (page && (!page.ownerUserId || !Number.isInteger(page.limit) || page.limit < 1 || page.limit > 51)) throw new Error("Invalid source page.");
  if (page?.after) assertSourceId(page.after);
  const rows = await queryStrict<Raw>(
    page ? `SELECT * FROM tianwang_source WHERE owner_user_id=$1 AND source_id>$2 ORDER BY source_id LIMIT $3`
      : `SELECT * FROM tianwang_source ORDER BY created_at DESC, source_id`, page ? [page.ownerUserId, page.after ?? "", page.limit] : [],
  );
  return rows.map(toRow);
}

export async function readSourceRow(sourceId: string): Promise<TianwangSourceRow | null> {
  assertSourceId(sourceId);
  const rows = await queryStrict<Raw>(
    `SELECT * FROM tianwang_source WHERE source_id = $1`, [sourceId],
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/** Owner index bounds the fingerprint lookup to this account's sources. */
export async function listSourcesByOriginal(ownerUserId: string, originalSha256: string): Promise<ReadonlyArray<TianwangSourceRow>> {
  if (!ownerUserId || !/^[a-f0-9]{64}$/u.test(originalSha256)) throw new Error("Invalid source fingerprint.");
  const rows = await queryStrict<Raw>("SELECT * FROM tianwang_source WHERE owner_user_id=$1 AND original_sha256=$2 ORDER BY created_at,source_id", [ownerUserId, originalSha256]);
  return rows.map(toRow);
}

export async function markSourceDeconstructed(sourceId: string): Promise<TianwangSourceRow | null> {
  assertSourceId(sourceId);
  const rows = await queryStrict<Raw>(
    `UPDATE tianwang_source SET state = 'deconstructed', updated_at = now()
     WHERE source_id = $1 RETURNING *`, [sourceId],
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * 这本母本是谁的。undefined = 不存在；null = 038 之前的存量（视为共享）。
 * 上传/删除类操作拿它当门禁，读保持素材池共享。
 */
export async function sourceOwnerId(sourceId: string): Promise<string | null | undefined> {
  assertSourceId(sourceId);
  const rows = await queryStrict<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM tianwang_source WHERE source_id = $1`, [sourceId],
  );
  return rows[0]?.owner_user_id ?? null;
}

export async function deleteSourceRow(sourceId: string): Promise<void> {
  assertSourceId(sourceId);
  await queryStrict(`DELETE FROM tianwang_source WHERE source_id = $1`, [sourceId]);
}

/* ── 正文：对象存储 ─────────────────────────────────────────────── */

/** 上传原件（不可变：同一 sourceId 的原件只写一次）。 */
export async function putOriginal(sourceId: string, fileName: string, bytes: Uint8Array): Promise<string> {
  const key = originalKey(sourceId, fileName);
  await putSourceObject(key, bytes, "text/plain; charset=utf-8");
  return key;
}

export async function putCanonical(sourceId: string, text: string): Promise<string> {
  const key = canonicalKey(sourceId);
  await putSourceObject(key, text, "text/plain; charset=utf-8");
  return key;
}

export async function readCanonical(sourceId: string): Promise<string | null> {
  return readSourceObjectText(canonicalKey(sourceId));
}

/** Caller must authorize the source row before reading its private original. */
export async function readSourceOriginal(sourceId: string, fileName: string): Promise<Uint8Array> {
  const bytes = await readSourceObjectBytes(originalKey(sourceId, fileName));
  if (!bytes) throw new Error("Source original is missing");
  return bytes;
}

/** 写拆书工作副本里的一个文件（章节 / 索引 / 卷纲）。 */
export async function putAnalysisFile(sourceId: string, relPath: string, content: string): Promise<void> {
  assertSafeRelativePath(relPath, "analysis-book 路径");
  await putSourceObject(
    `${analysisBookPrefix(sourceId)}${relPath}`,
    content,
    relPath.endsWith(".json") ? "application/json" : "text/markdown; charset=utf-8",
  );
}

export async function readAnalysisFile(sourceId: string, relPath: string): Promise<string | null> {
  assertSafeRelativePath(relPath, "analysis-book 路径");
  return readSourceObjectText(`${analysisBookPrefix(sourceId)}${relPath}`);
}
