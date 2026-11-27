/**
 * 一次性校验：.skoob/skills 下全部 skill 能被 loadConfiguredCapabilitySkills 加载
 * （CapabilitySkillManifestSchema 校验全过），且 genre-* 与 golden-* 一个不少。
 * 用法：npx tsx scripts/verify-skills-load.mts
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { loadConfiguredCapabilitySkills } from "../packages/core/src/skills/external-loader.ts";

const projectRoot = process.cwd();
const skillsDir = join(projectRoot, ".skoob", "skills");
const expected = (await readdir(skillsDir, { withFileTypes: true }))
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

const result = await loadConfiguredCapabilitySkills({
  projectRoot,
  env: {},
  userRoot: join(projectRoot, ".skoob-verify-missing-user-root"),
});

console.log(`目录下 skill 数: ${expected.length}，加载成功: ${result.skills.length}，诊断: ${result.diagnostics.length}`);
if (result.diagnostics.length > 0) {
  for (const d of result.diagnostics) console.log(`DIAG ${d.path}: ${d.message}`);
}

const loadedIds = new Set(result.skills.map((s) => s.id));
const missing = expected.filter((id) => !loadedIds.has(id));
const genreCount = result.skills.filter((s) => s.id.startsWith("genre-")).length;
const golden = result.skills.filter((s) => s.id.startsWith("golden-")).map((s) => s.id);
console.log(`genre-*: ${genreCount} 个；golden-*: ${golden.join(", ")}`);

// 抽查关键字段
for (const id of ["genre-无限流", "genre-xianxia", "golden-three-chapters", "golden-first-chapter"]) {
  const s = result.skills.find((x) => x.id === id);
  if (!s) {
    console.log(`MISSING ${id}`);
    continue;
  }
  console.log(`OK ${id} name=${s.name} triggers=${JSON.stringify(s.triggers)} sessionKinds=${JSON.stringify(s.sessionKinds)} bodyLen=${s.body.length}`);
}

if (result.diagnostics.length > 0 || missing.length > 0) {
  console.log(`缺失: ${missing.join(", ") || "无"}`);
  process.exit(1);
}
console.log("VERIFY-OK");
