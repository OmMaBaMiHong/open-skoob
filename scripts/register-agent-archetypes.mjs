#!/usr/bin/env node
/**
 * 把「白金分身」10 张角色原型的正文，写进它们各自的资产里。
 *
 * 白金分身的条目就是 asset 表里 type='agent' 的记录；正文存进同一张
 * asset_content 表（路径 'ARCHETYPE.md'），与技能共用「资产内容」这套存储，
 * 不另建技能包。可重复执行：只 upsert 正文，不新建资产、不改其它字段。
 *
 * 源：packages/core/archetypes/*.md，frontmatter 的 assetSlug 对应 asset.slug。
 *
 * 用法：node --env-file=.env scripts/register-agent-archetypes.mjs
 */
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { Pool } = require(join(process.cwd(), "packages", "core", "node_modules", "pg"));

const CONTENT_PATH = "ARCHETYPE.md";

/** 取 frontmatter 顶层标量（与 build-*.mjs 同一套手写解析）。 */
function parseFrontmatter(raw) {
  const normalized = raw.replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---\n")) return {};
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return {};
  const data = {};
  for (const line of normalized.slice(4, end).split("\n")) {
    const match = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    data[match[1]] = value;
  }
  return data;
}

/** 去掉 frontmatter，留下正文。 */
function stripFrontmatter(raw) {
  const normalized = raw.replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---\n")) return normalized.trim();
  const end = normalized.indexOf("\n---", 4);
  return end < 0 ? normalized.trim() : normalized.slice(end + 4).replace(/^\s*\n/, "").trim();
}

async function main() {
  const archetypesRoot = join(process.cwd(), "packages", "core", "archetypes");
  const files = (await readdir(archetypesRoot)).filter((f) => f.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`没有找到角色原型源文件：${archetypesRoot}`);

  const pool = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });
  let written = 0;
  const problems = [];
  try {
    for (const file of files) {
      const raw = await readFile(join(archetypesRoot, file), "utf-8");
      const meta = parseFrontmatter(raw);
      const slug = meta.assetSlug;
      const name = meta.name ?? file;
      if (!slug) {
        problems.push(`${file}：缺 assetSlug，无法对应白金分身条目`);
        continue;
      }
      const body = stripFrontmatter(raw);
      const { rows } = await pool.query("SELECT id FROM asset WHERE type = 'agent' AND slug = $1", [slug]);
      if (rows.length === 0) {
        problems.push(`${name}（${slug}）：白金分身条目不存在，跳过`);
        continue;
      }
      await pool.query(
        `INSERT INTO asset_content (asset_id, path, content, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (asset_id, path) DO UPDATE SET content = EXCLUDED.content, updated_at = now()`,
        [rows[0].id, CONTENT_PATH, body],
      );
      written += 1;
      console.log(`  ${name}（${slug}）→ asset ${rows[0].id}，${body.length} 字`);
    }
    const check = await pool.query(
      `SELECT a.slug, length(ac.content) AS len FROM asset a
       JOIN asset_content ac ON ac.asset_id = a.id AND ac.path = $1
       WHERE a.type = 'agent' ORDER BY a.slug`,
      [CONTENT_PATH],
    );
    console.log(`\n写入 ${written} 条；当前带正文的白金分身条目 ${check.rowCount} 条：`);
    for (const r of check.rows) console.log(`  ${r.slug}\t${r.len} 字`);
  } finally {
    await pool.end();
  }
  if (problems.length) {
    console.log(`\n需注意 ${problems.length} 条：`);
    for (const p of problems) console.log(`  ${p}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});