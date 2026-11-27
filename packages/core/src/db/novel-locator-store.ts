/**
 * 书的索引目录（locator）的读写 —— 跟着书的记录走。
 *
 *   拆书母本 → tianwang_source.locator（同时把 state 标成 deconstructed）
 *   写成的书 → book.locator
 *
 * 目录只有链接（见 tianwang/source-locator.ts）。按链接读对象存储也在这里：
 * 键从目录来，不在调用方各拼一遍前缀。
 */
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getS3, bucketName } from "./source-store.js";
import { queryStrict } from "./pool.js";
import {
  NovelSourceLocatorSchema,
  type NovelSourceKind,
  type NovelSourceLocator,
} from "../tianwang/source-locator.js";

export async function saveNovelLocator(locator: NovelSourceLocator): Promise<void> {
  const value = NovelSourceLocatorSchema.parse(locator);
  const rows = value.kind === "source"
    ? await queryStrict<{ source_id: string }>(
      `UPDATE tianwang_source SET locator = $2::jsonb, state = 'deconstructed', updated_at = now()
       WHERE source_id = $1 RETURNING source_id`, [value.id, JSON.stringify(value)])
    : await queryStrict<{ slug: string }>(
      `UPDATE book SET locator = $2::jsonb WHERE slug = $1 RETURNING slug`, [value.id, JSON.stringify(value)]);
  if (rows.length === 0) {
    throw new Error(`${value.kind === "source" ? "母本" : "书"} ${value.id} 的记录不存在，索引目录无处登记。`);
  }
}

/** 读目录。记录不存在或还没登记目录返回 null。 */
export async function readNovelLocator(kind: NovelSourceKind, id: string): Promise<NovelSourceLocator | null> {
  const rows = kind === "source"
    ? await queryStrict<{ locator: unknown }>(`SELECT locator FROM tianwang_source WHERE source_id = $1`, [id])
    : await queryStrict<{ locator: unknown }>(`SELECT locator FROM book WHERE slug = $1`, [id]);
  const raw = rows[0]?.locator;
  return raw ? NovelSourceLocatorSchema.parse(raw) : null;
}

/** 批量按主键索引读目录（单次 SQL 往返，跳过尚未登记目录的记录）。 */
export async function readNovelLocators(kind: NovelSourceKind, ids: readonly string[]): Promise<Map<string, NovelSourceLocator>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = kind === "source"
    ? await queryStrict<{ id: string; locator: unknown }>(
      `SELECT source_id AS id, locator FROM tianwang_source WHERE source_id = ANY($1::text[]) AND locator IS NOT NULL`, [unique])
    : await queryStrict<{ id: string; locator: unknown }>(
      `SELECT slug AS id, locator FROM book WHERE slug = ANY($1::text[]) AND locator IS NOT NULL`, [unique]);
  const out = new Map<string, NovelSourceLocator>();
  for (const row of rows) {
    if (!row.locator) continue;
    const parsed = NovelSourceLocatorSchema.safeParse(row.locator);
    if (parsed.success) out.set(row.id, parsed.data);
  }
  return out;
}

/**
 * 按目录里的对象键读文本。
 *
 * 对象不存在返回 null；其余错误（网络、权限、配置）原样抛——
 * 不把「存储连不上」伪装成「没有这份数据」。
 */
export async function readLocatedObject(key: string): Promise<string | null> {
  const s3 = getS3();
  if (!s3) throw new Error("对象存储未配置（SKOOB_S3_*），无法按索引目录读取。");
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
    return (await res.Body?.transformToString("utf-8")) ?? null;
  } catch (error) {
    const name = (error as { name?: string; Code?: string })?.name ?? (error as { Code?: string })?.Code;
    if (name === "NoSuchKey" || name === "NotFound") return null;
    throw error;
  }
}
