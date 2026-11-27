/**
 * 把模板真正接进 `asset` 表 —— 不再只是一个名字。
 *
 * 改之前的实测状态：
 *   asset 三条，`blob_key` / `graph_id` 全空，`agent_count=0`
 *   45 个流派模板只存在于 packages/core/genres/*.md 与 Neo4j，PG 里一条没有
 * 也就是模板页看得到名字，点进去拿不到内容。
 *
 * 这个脚本做两件事：
 *   1. 45 个内置流派 → 内容进对象存储，asset 登记，blob_key 指过去
 *   2. 两个内置专家团 → 把成员数补上（拆书专家团的成员在
 *      deconstruction_master 表，六师在代码常量里）
 *
 * 幂等：跑多少次结果一样（registerAsset 是 upsert，对象存储按键覆盖）。
 *
 * 用法：npx tsx scripts/seed-template-assets.mts [--dry]
 */
import { readFile, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  registerAsset, putGenreContent, queryStrict,
} from "../packages/core/dist/db/index.js";

const dry = process.argv.includes("--dry");
const GENRES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "core", "genres");

/** 从 frontmatter 里取展示名与简介；取不到就用文件名兜底。 */
function parseGenre(slug: string, text: string): { title: string; summary: string } {
  const name = /^name:\s*(.+)$/mu.exec(text)?.[1]?.trim();
  // 简介：frontmatter 之后第一段非空正文。
  const body = text.replace(/^---[\s\S]*?\n---\n/u, "");
  const firstPara = body.split(/\n{2,}/u).map((p) => p.trim())
    .find((p) => p && !p.startsWith("#") && !p.startsWith("-"));
  return {
    title: name || slug,
    summary: (firstPara ?? "").slice(0, 200),
  };
}

const files = (await readdir(GENRES_DIR)).filter((f) => f.endsWith(".md"));
console.log(`${dry ? "[试运行] " : ""}内置流派 ${files.length} 个：`);

let registered = 0;
let stored = 0;
for (const file of files) {
  const slug = file.replace(/\.md$/u, "");
  const text = await readFile(join(GENRES_DIR, file), "utf-8");
  const { title, summary } = parseGenre(slug, text);
  if (dry) {
    console.log(`  ${slug}  ${title}`);
    continue;
  }
  const blobKey = await putGenreContent(slug, text);
  if (blobKey) stored += 1;
  const asset = await registerAsset({
    type: "genre",
    slug,
    title,
    creatorUserId: "system",
    creatorName: "焚决",
    visibility: "public",
    // 内置流派随代码发布，不是谁上传的——没有版权问题，也没人去点审核。
    // 不给 approved 会卡在 pending，而模板页只列 approved，等于白登记。
    reviewStatus: "approved",
    summary,
    tags: ["流派", "内置"],
    ...(blobKey ? { blobKey } : {}),
  });
  if (asset) registered += 1;
}

if (!dry) {
  console.log(`  登记 ${registered} 个，内容入对象存储 ${stored} 个`);
}

/*
 * 专家团的成员数。
 *
 * 拆书专家团的成员是 deconstruction_master 表那 8 位；六师在代码常量里，
 * 数量固定 6。asset.agent_count 之前一直是 0——模板页显示「0 位专家」，
 * 而库里其实有。
 */
const masters = await queryStrict<{ n: string }>(
  "SELECT count(*)::text AS n FROM deconstruction_master", [],
);
const teamCounts: ReadonlyArray<readonly [string, number]> = [
  ["deconstruction-masters", Number(masters[0]?.n ?? 0)],
  ["six-masters", 6],
];

console.log(`${dry ? "[试运行] " : ""}专家团成员数：`);
for (const [slug, count] of teamCounts) {
  console.log(`  ${slug} → ${count} 位`);
  if (dry) continue;
  await queryStrict(
    "UPDATE asset SET agent_count = $2, updated_at = now() WHERE type='team' AND slug = $1",
    [slug, count],
  );
}

if (dry) console.log("\n加 --dry 只看不改。去掉它才会真的写。");
process.exit(0);
