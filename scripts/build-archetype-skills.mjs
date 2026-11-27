#!/usr/bin/env node
/**
 * 从 packages/core/archetypes/*.md 批量生成能力库角色原型 skill：
 *   .skoob/skills/archetype-<id>/SKILL.md
 *
 * - 与 scripts/build-genre-skills.mjs 同一套手写 frontmatter 解析与套壳规则，
 *   frontmatter 符合 CapabilitySkillManifest（packages/core/src/skills/types.ts）。
 * - 白金分身（角色原型）走「用户可加载」的独立层，不进内置创作流程 skill。
 * - 幂等：输出只取决于原型 md 内容，重复运行字节一致。
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();
const archetypesRoot = join(root, "packages", "core", "archetypes");
const skillsRoot = join(root, ".skoob", "skills");

/** 最小 frontmatter 解析：只取顶层标量（与其它构建脚本同一套） */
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
    `description: ${yamlQuote(`角色原型:${name}(平台能力库下载)`)}`,
    `whenToUse: ${yamlQuote(`需要塑造「${name}」这类角色，或为角色补全动机、冲突、关系与成长弧线时引用。`)}`,
    `triggers: [${yamlQuote(name)}]`,
    `sessionKinds: ["category:novel","step:character","capability:archetype"]`,
    "promptPacks: []",
    "toolHints: []",
    "contextNeeds: []",
    "---",
  ].join("\n");
  const body = originalRaw.replace(/\s+$/, "");
  return `${frontmatter}\n# ${name} · 角色原型\n\n${body}\n`;
}

async function main() {
  let files = [];
  try {
    files = (await readdir(archetypesRoot)).filter((f) => f.endsWith(".md")).sort();
  } catch {
    console.log("未找到 packages/core/archetypes/，跳过角色原型 skill 生成");
    return;
  }
  const generated = [];
  const skipped = [];
  for (const file of files) {
    const raw = await readFile(join(archetypesRoot, file), "utf-8");
    const meta = parseFrontmatter(raw);
    const name = meta.name;
    if (!name) {
      skipped.push(`${file}（缺 name 字段）`);
      continue;
    }
    // 用户可见的 skill id 用中文：技能库里直接显示在名字下方，需一眼看懂是角色原型。
    const skillId = `角色原型-${name}`;
    const dir = join(skillsRoot, skillId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), buildSkillMarkdown(skillId, name, raw), "utf-8");
    generated.push(skillId);
  }
  console.log(`生成 ${generated.length} 个角色原型 skill：`);
  for (const id of generated) console.log(`  ${id}`);
  if (skipped.length) {
    console.log(`跳过 ${skipped.length} 个：`);
    for (const item of skipped) console.log(`  ${item}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
