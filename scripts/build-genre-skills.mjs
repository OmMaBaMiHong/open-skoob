#!/usr/bin/env node
/**
 * 从 packages/core/genres/*.md 批量生成能力库流派 skill：
 *   .skoob/skills/genre-<id>/SKILL.md
 *
 * - 套壳 frontmatter 符合 CapabilitySkillManifest（packages/core/src/skills/types.ts），
 *   语气照手工精编样板 .skoob/skills/genre-apocalypse-survival/SKILL.md。
 * - genre-apocalypse-survival 是手工精编版，跳过不覆盖。
 * - 幂等：输出只取决于流派 md 内容，重复运行字节一致。
 *
 * 项目根没有 gray-matter，与 scripts/build-official-content.mjs 保持一致：
 * 用最小 YAML 解析，只取 frontmatter 的顶层标量（name/id/description）。
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();
const genresRoot = join(root, "packages", "core", "genres");
const skillsRoot = join(root, ".skoob", "skills");

/** 手工精编、不覆盖的流派 id 列表 */
const SKIP_IDS = new Set(["apocalypse-survival"]);

/** 最小 frontmatter 解析：只取顶层标量（无缩进的 key: value 行） */
function parseFrontmatter(raw) {
  const normalized = raw.replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---\n")) throw new Error("缺少 YAML frontmatter");
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) throw new Error("缺少 frontmatter 结束分隔符");
  const data = {};
  for (const line of normalized.slice(4, end).split("\n")) {
    const match = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    data[match[1]] = value;
  }
  return data;
}

/** YAML 双引号标量转义 */
function yamlQuote(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

function buildSkillMarkdown(skillId, name, originalRaw) {
  const frontmatter = [
    "---",
    `id: ${yamlQuote(skillId)}`,
    `name: ${yamlQuote(name)}`,
    `description: ${yamlQuote(`流派设定:${name}(平台能力库下载)`)}`,
    `whenToUse: ${yamlQuote(`需要${name}流派的设定、世界观与爽点结构时引用。`)}`,
    `triggers: [${yamlQuote(name)}]`,
    `sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]`,
    "promptPacks: []",
    "toolHints: []",
    "contextNeeds: []",
    "---",
  ].join("\n");
  const body = originalRaw.replace(/\s+$/, "");
  return `${frontmatter}\n# ${name} 流派设定\n\n${body}\n`;
}

async function main() {
  const files = (await readdir(genresRoot)).filter((f) => f.endsWith(".md")).sort();
  const generated = [];
  const skipped = [];
  for (const file of files) {
    const raw = await readFile(join(genresRoot, file), "utf-8");
    const meta = parseFrontmatter(raw);
    const genreId = meta.id || file.replace(/\.md$/, "");
    const name = meta.name;
    if (!name) {
      skipped.push(`${file}（缺 name 字段）`);
      continue;
    }
    if (SKIP_IDS.has(genreId)) {
      skipped.push(`${genreId}（手工精编，保留 .skoob/skills/genre-${genreId} 原样）`);
      continue;
    }
    const skillId = `genre-${genreId}`;
    const dir = join(skillsRoot, skillId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), buildSkillMarkdown(skillId, name, raw), "utf-8");
    generated.push(skillId);
  }
  console.log(`生成 ${generated.length} 个流派 skill：`);
  for (const id of generated) console.log(`  ${id}`);
  console.log(`跳过 ${skipped.length} 个：`);
  for (const item of skipped) console.log(`  ${item}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
