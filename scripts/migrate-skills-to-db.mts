/**
 * 把 `.skoob/skills/` 整个目录搬进库，搬完就可以删目录。
 *
 * 两类东西：
 *   · 普通技能 —— SKILL.md（几 KB），进 asset_content
 *   · 天王模板 —— novel-skill.json（300KB 一份，拆一本书几小时的产出），
 *     同样进 asset_content：它是文本，且必须随时读得到；走对象存储的话
 *     没配 MinIO 就用不了模板。
 *
 * 幂等：upsertCapability 按 (type, slug) 冲突更新，内容整份替换。
 *
 * 用法：npm run skills:migrate [-- --dry]
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { upsertCapability, query } from "../packages/core/dist/db/index.js";

const dry = process.argv.includes("--dry");
const base = join(process.cwd(), ".skoob", "skills");

function frontmatter(md: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---/u.exec(md);
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^(\w+):\s*"?([^"]*)"?\s*$/u.exec(line.trim());
    if (kv?.[1] && kv[2]) out[kv[1]] = kv[2];
  }
  return out;
}

/** 递归收所有文本文件——技能可能带 references/，天王模板带 novel-skill.json。 */
async function collect(dir: string, prefix = ""): Promise<Array<{ path: string; content: string }>> {
  const out: Array<{ path: string; content: string }> = [];
  for (const name of await readdir(dir)) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if ((await stat(full)).isDirectory()) { out.push(...await collect(full, rel)); continue; }
    if (!/\.(md|txt|json|ya?ml)$/iu.test(name)) continue;
    out.push({ path: rel, content: await readFile(full, "utf-8") });
  }
  return out;
}

let dirs: string[];
try { dirs = await readdir(base); } catch { console.log("没有 .skoob/skills，无事可做。"); process.exit(0); }

let normal = 0, templates = 0, bytes = 0, failed = 0;
for (const id of dirs) {
  const dir = join(base, id);
  if (!(await stat(dir)).isDirectory()) continue;
  const md = await readFile(join(dir, "SKILL.md"), "utf-8").catch(() => null);
  if (!md) continue;

  const fm = frontmatter(md);
  const files = await collect(dir);
  const isTemplate = files.some((f) => f.path === "novel-skill.json");
  bytes += files.reduce((n, f) => n + f.content.length, 0);

  if (!dry) {
    const assetId = await upsertCapability({
      type: "skill",
      id: fm.id || id,
      title: fm.name || id,
      summary: fm.description ?? "",
      creatorUserId: null,      // 平台内置
      visibility: "public",
      files,
    });
    if (!assetId) { failed++; console.warn(`  ✗ ${id}`); continue; }
  }
  if (isTemplate) templates++; else normal++;
}

console.log(`${dry ? "【试运行】" : ""}普通技能 ${normal} 个，天王模板 ${templates} 个，共 ${(bytes / 1024 / 1024).toFixed(1)} MB${failed ? `，失败 ${failed}` : ""}`);

if (!dry) {
  const [a] = await query<{ n: string }>("SELECT count(*) n FROM asset WHERE type='skill'", []);
  const [c] = await query<{ n: string }>("SELECT count(*) n FROM asset_content", []);
  console.log(`库里：技能 ${a?.n} 个、内容文件 ${c?.n} 份`);
  console.log("\n确认无误后：rm -rf .skoob/skills");
}
process.exit(0);
