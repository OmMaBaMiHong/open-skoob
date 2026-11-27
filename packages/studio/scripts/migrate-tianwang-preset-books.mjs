/**
 * 天王预制书目一次性迁移：Neo4j SourceBook → PG book_catalog（status='preset'）。
 *
 * 背景（2026-09-27 老板拍板）：书目主数据归 PG（带状态），图谱只留真实拆书产物；
 * SourceBook 节点保留作模板挂靠锚点，但不再作为书目数据源。
 *
 * 幂等：slug 已存在的行跳过（ON CONFLICT DO NOTHING），可安全重跑。
 * 数据源：/tmp/sourcebook-export.json（由 Neo4j 导出脚本生成，含作者/流派）。
 * 跑法：set -a; source ../../.env; set +a; node scripts/migrate-tianwang-preset-books.mjs
 */
import { readFileSync } from "node:fs";
import { queryStrict } from "@skoob/core/db";

const env = readFileSync("../../.env", "utf-8");
const dbUrl = env.match(/SKOOB_DATABASE_URL=(\S+)/)?.[1];
if (!dbUrl) { console.error("找不到 SKOOB_DATABASE_URL"); process.exit(1); }

const { rows, authorsBySlug, genresBySlug } = JSON.parse(readFileSync("/tmp/sourcebook-export.json", "utf8"));
// slug 冲突预检
const existing = await queryStrict("SELECT slug, deconstruction_status FROM book_catalog WHERE slug = ANY($1)", [rows.map(r => r.slug)]);
if (existing.length > 0) {
  console.log(`已存在 ${existing.length} 行（跳过这些 slug）：`, existing.map(r => `${r.slug}(${r.deconstruction_status})`).join(", "));
}

let inserted = 0, skipped = 0;
for (const r of rows) {
  const author = (authorsBySlug[r.slug] ?? []).join("、") || null;
  // 流派并入 tags（book_catalog 无独立 genre 列；流派是书的重要标签）
  const tags = [...new Set([...(r.tags ?? []), ...(genresBySlug[r.slug] ?? [])])];
  const res = await queryStrict(
    `INSERT INTO book_catalog
       (slug, title, author, category, year, tags, short_description, deconstruction_status, source_blob_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'preset','tianwang-preset')
     ON CONFLICT (slug) DO NOTHING RETURNING slug`,
    [r.slug, r.title ?? r.slug, author, r.category || null, String(r.year ?? ""), tags, r.short_desc ?? ""],
  );
  res.length > 0 ? inserted++ : skipped++;
}

const final = await queryStrict("SELECT deconstruction_status, COUNT(*) FROM book_catalog GROUP BY 1 ORDER BY 1");
console.log("插入", inserted, "跳过", skipped);
console.log("状态分布:", final.map(r => `${r.deconstruction_status}=${r.count}`).join(", "));
