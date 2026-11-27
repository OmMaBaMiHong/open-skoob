import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

const root = process.cwd();
const officialRoot = join(root, "official-content");
const skillsRoot = join(root, ".skoob", "skills");
const genresRoot = join(root, "packages", "core", "genres");

// 硬编码条目保留为兜底/名称覆盖；同名自动发现条目以这里为准。
const SKILL_META = {
  "deslop-zh": { name: "去AI味", description: "按白名单规则清除成稿中的 AI 写作痕迹：小说与文章分策略，检测标记可定位、信息守恒、未命中的句子逐字保留。", category: "quality" },
  "creation-worldview": { name: "世界观生成", description: "把一句话构思展开成世界观框架、故事基调、核心冲突与铁律。", category: "creation" },
  "creation-title-synopsis": { name: "书名与简介", description: "从世界观和人物前提生成书名、简介与卖点。", category: "creation" },
  "creation-outline": { name: "全书大纲", description: "生成卷地图、角色分布、伏笔池和节奏原则。", category: "creation" },
  "creation-character": { name: "角色生成", description: "生成主要与次要角色卡，包含动机、冲突、关系和成长。", category: "creation" },
  "creation-chapter-plan": { name: "卷与循环规划", description: "生成循环卷、章节目录、逐章摘要和当前章完整章纲。", category: "creation" },
  "creation-chapter-write": { name: "章节正文写作", description: "按章纲写作正文，执行规划、写作、审校、修订、结算。", category: "creation" },
  "creation-orchestration": { name: "七步创作编排", description: "世界观→书名→大纲→角色→卷纲→正文的七步编排总控。", category: "creation" },
  "genre-apocalypse-survival": { name: "末日生存题材", description: "末日生存题材的禁忌、节拍和审计维度。", category: "genre" },
};

// 自动纳入 .skoob/skills/ 下这些前缀的目录，category 按前缀定。
const AUTO_SKILL_PREFIXES = [
  { prefix: "genre-", category: "genre" },
  { prefix: "golden-", category: "writing-craft" },
];

// 最小 frontmatter 解析：只取顶层标量（与 build-genre-skills.mjs 同一套手写解析，
// 项目根没有 gray-matter，不为此引依赖）。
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
    if ((value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    data[match[1]] = value;
  }
  return data;
}

// 扫描 .skoob/skills/ 下的 genre-*/golden-* 目录，从各自 SKILL.md 读 name/description。
async function discoverAutoSkillMeta() {
  const out = {};
  let entries = [];
  try {
    entries = await readdir(skillsRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const rule = AUTO_SKILL_PREFIXES.find((r) => entry.name.startsWith(r.prefix));
    if (!rule || SKILL_META[entry.name]) continue;
    try {
      const raw = await readFile(join(skillsRoot, entry.name, "SKILL.md"), "utf-8");
      const fm = parseFrontmatter(raw);
      out[entry.name] = {
        name: fm.name || entry.name,
        description: fm.description || "",
        category: rule.category,
      };
    } catch {
      // 没有可读 SKILL.md 的目录跳过
    }
  }
  return out;
}

async function sha256OfFile(path) {
  const data = await readFile(path);
  return createHash("sha256").update(data).digest("hex");
}

async function listFiles(dir) {
  const out = [];
  const walk = async (cur) => {
    for (const entry of await readdir(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  await walk(dir);
  return out;
}

async function buildSkill(id, meta) {
  const src = join(skillsRoot, id);
  const dest = join(officialRoot, "skills", id);
  const contentDir = join(dest, "content");
  // 源缺失时直接跳过——绝不能在 rm 掉 dest 之后才失败，
  // 否则 .skoob/skills 被清空时会连带删掉已提交的 official-content（历史事故）。
  try { await readFile(join(src, "SKILL.md")); } catch { throw new Error(`源 skill 缺失：${src}`); }
  await rm(dest, { recursive: true, force: true });
  await mkdir(contentDir, { recursive: true });
  await cp(src, contentDir, { recursive: true });
  const files = await listFiles(contentDir);
  const filePaths = files.map((f) => relative(contentDir, f).split("\\").join("/")).sort();
  const sha256 = {};
  for (const f of files) {
    sha256[relative(contentDir, f).split("\\").join("/")] = await sha256OfFile(f);
  }
  const resolvedMeta = meta ?? { name: id, description: "", category: "creation" };
  const manifest = {
    id,
    type: "skill",
    name: resolvedMeta.name,
    version: "1.0.0",
    description: resolvedMeta.description,
    author: "Skoob",
    category: resolvedMeta.category,
    requiresMembership: true,
    minAppVersion: "0.1.0",
    files: filePaths,
    sha256,
  };
  await writeFile(join(dest, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf-8");
}

async function buildTemplates() {
  const destRoot = join(officialRoot, "templates");
  await rm(destRoot, { recursive: true, force: true });
  await mkdir(destRoot, { recursive: true });
  const genres = (await readdir(genresRoot)).filter((f) => f.endsWith(".md")).sort();
  for (const file of genres) {
    const id = file.replace(/\.md$/, "");
    const dest = join(destRoot, id);
    const contentDir = join(dest, "content");
    await mkdir(contentDir, { recursive: true });
    await cp(join(genresRoot, file), join(contentDir, file));
    const sha256 = { [file]: await sha256OfFile(join(contentDir, file)) };
    const manifest = {
      id,
      type: "template",
      name: id.split("-").map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join(" "),
      version: "1.0.0",
      description: `流派模板：${id.split("-").map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join(" ")}`,
      author: "Skoob",
      category: "genre",
      requiresMembership: true,
      minAppVersion: "0.1.0",
      files: [file],
      sha256,
    };
    await writeFile(join(dest, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  }
}

async function main() {
  // 自动发现 genre-*/golden-*，硬编码 SKILL_META 同名覆盖；排序保证产物顺序稳定。
  const allMeta = { ...(await discoverAutoSkillMeta()), ...SKILL_META };
  for (const id of Object.keys(allMeta).sort()) {
    try { await buildSkill(id, allMeta[id]); console.log("skill", id); } catch (e) { console.warn("skip skill", id, e.message); }
  }
  await buildTemplates();
  console.log("official-content built");
}

main().catch((e) => { console.error(e); process.exit(1); });
