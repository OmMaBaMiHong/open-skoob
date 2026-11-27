/**
 * 存量封面一次性迁移：全部压成缩略图（宽 240 WebP），原地覆盖原键。
 *
 * 背景见 cover-routes.ts 的 shrinkToThumbnail——2026-09-27 老板拍板
 * 「存的时候就存缩略图，封面不重要」。此脚本处理存量；新写入已在
 * 上传/生成入口就地压缩。幂等：已是 image/webp 的对象直接跳过。
 *
 * 跑法：cd packages/studio && npx tsx scripts/migrate-cover-thumbs.ts
 */
import sharp from "sharp";
import { putCoverObjectByKey, readCoverObject, queryStrict } from "@skoob/core/db";

async function shrink(body: Uint8Array): Promise<Uint8Array | null> {
  try {
    const out = await sharp(Buffer.from(body))
      .rotate()
      .resize({ width: 240, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    return new Uint8Array(out);
  } catch {
    return null; // 坏图跳过，不动它
  }
}

async function migrateTable(table: "asset" | "book" | "agent"): Promise<void> {
  const rows = await queryStrict<{ key: string }>(
    `SELECT cover_key AS key FROM ${table} WHERE coalesce(cover_key,'') <> ''`, []);
  let done = 0, skipped = 0, failed = 0;
  for (const { key } of rows) {
    const obj = await readCoverObject(key).catch(() => null);
    if (!obj) { skipped += 1; continue; }
    if (obj.contentType === "image/webp") { skipped += 1; continue; }
    const webp = await shrink(obj.body);
    if (!webp) { failed += 1; continue; }
    await putCoverObjectByKey(key, webp, "image/webp");
    done += 1;
  }
  console.log(`[${table}] 总数 ${rows.length}：压缩 ${done}，跳过 ${skipped}，失败 ${failed}`);
}

(async () => {
  for (const table of ["asset", "book", "agent"] as const) {
    await migrateTable(table);
  }
  console.log("迁移完成。");
})();
