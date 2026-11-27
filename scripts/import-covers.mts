/**
 * 批量导入封面：一个目录里的图，按文件名对上 slug / bookId。
 *
 * 日常替换走接口（PUT /api/v1/covers/:kind/:id），这个脚本是给「一次性铺一批」
 * 用的——比如 45 个内置流派模板的预制封面，逐个点太慢。
 *
 * 文件名即归属：`xianxia.jpg` → slug 为 `xianxia` 的资产。对不上的跳过并列出来，
 * **不做模糊匹配**：猜错了会把封面贴到别的模板上，而这种错没人会去核对。
 *
 * 用法：
 *   npx tsx scripts/import-covers.mts <目录> --kind asset [--dry]
 *   npx tsx scripts/import-covers.mts <目录> --kind book  [--dry]
 */
import { readdir, readFile } from "node:fs/promises";
import { extname, join, basename } from "node:path";
import { putCover, queryStrict, MAX_COVER_BYTES } from "../packages/core/dist/db/index.js";

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith("--"));
const kindArg = args[args.indexOf("--kind") + 1];
const kind: "asset" | "book" = kindArg === "book" ? "book" : "asset";
const dry = args.includes("--dry");

if (!dir) {
  console.error("用法：npx tsx scripts/import-covers.mts <目录> --kind asset|book [--dry]");
  process.exit(1);
}

const MIME: ReadonlyMap<string, string> = new Map([
  [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".png", "image/png"], [".webp", "image/webp"],
]);

/** 库里现有的 id：文件名必须精确命中其中之一。 */
const rows = kind === "asset"
  ? await queryStrict<{ id: string; slug: string; title: string }>(
      "SELECT id::text, slug, title FROM asset ORDER BY slug", [])
  : await queryStrict<{ id: string; slug: string; title: string }>(
      "SELECT id, id AS slug, title FROM book ORDER BY id", []);

const bySlug = new Map(rows.map((r) => [r.slug, r]));

const files = (await readdir(dir)).filter((f) => MIME.has(extname(f).toLowerCase()));
if (files.length === 0) {
  console.error(`${dir} 下没有 jpg/png/webp。`);
  process.exit(1);
}

const matched: Array<{ file: string; row: { id: string; slug: string; title: string } }> = [];
const missed: string[] = [];
for (const file of files) {
  const slug = basename(file, extname(file));
  const row = bySlug.get(slug);
  if (row) matched.push({ file, row });
  else missed.push(file);
}

console.log(`${dry ? "[试运行] " : ""}${dir}：${files.length} 张图，对上 ${matched.length}，对不上 ${missed.length}`);
for (const { file, row } of matched) console.log(`  ✓ ${file} → ${row.slug}（${row.title}）`);
for (const f of missed) console.log(`  ? ${f} —— 库里没有这个 ${kind === "asset" ? "slug" : "bookId"}，跳过`);

if (dry) {
  console.log("\n加 --dry 只看不改。去掉它才会真的写。");
  process.exit(0);
}

let done = 0;
let failed = 0;
for (const { file, row } of matched) {
  const body = await readFile(join(dir, file));
  if (body.byteLength > MAX_COVER_BYTES) {
    console.log(`  ✗ ${file} 超过 ${Math.round(MAX_COVER_BYTES / 1024 / 1024)}MB，跳过`);
    failed += 1;
    continue;
  }
  try {
    await putCover({
      owner: { kind, id: row.id },
      body: new Uint8Array(body),
      contentType: MIME.get(extname(file).toLowerCase())!,
    });
    done += 1;
  } catch (error) {
    console.log(`  ✗ ${file}：${error instanceof Error ? error.message : String(error)}`);
    failed += 1;
  }
}

console.log(`\n导入 ${done} 张${failed ? `，失败 ${failed} 张` : ""}。`);
process.exit(0);
