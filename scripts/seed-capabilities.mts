/**
 * 把内置能力灌进库：技能、模型提供商、模型路由用途。
 *
 * ── 为什么要这个脚本 ──
 *
 * 这三样原来分别在：`.skoob/skills/` 的 59 个目录、`llm/service-presets.ts`
 * 与 `providers/legacy-cards.ts` 的常量、以及**前端** types/creation-loop.ts。
 * 迁移 031/032 建好了表，这个脚本负责把现有内容搬进去。
 *
 * 幂等：重复跑只更新，不重复插。
 *
 * 读取侧一律「库里有就用库里的，没有回落内置常量」，所以：
 *   · 不跑这个脚本，系统照常работает（用内置值）；
 *   · 跑了之后就能在库里改，不用发版。
 *
 * 用法：npm run capabilities:seed [-- --dry]
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  upsertCapability, upsertLlmProvider, upsertRoutePurpose, query,
} from "../packages/core/dist/db/index.js";
import { SERVICE_PRESETS, getAllEndpoints, LEGACY_ENDPOINTS } from "../packages/core/dist/index.js";

const dry = process.argv.includes("--dry");
const root = process.cwd();

/* ── ① 技能 ───────────────────────────────────────────────────────── */

/** SKILL.md 的 YAML frontmatter 里取几个字段——不引 YAML 库，只要这几行。 */
function parseFrontmatter(md: string): { id?: string; name?: string; description?: string } {
  const m = /^---\n([\s\S]*?)\n---/u.exec(md);
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^(\w+):\s*"?([^"]*)"?\s*$/u.exec(line.trim());
    if (kv?.[1] && kv[2]) out[kv[1]] = kv[2];
  }
  return out;
}

/** 递归收集一个技能目录下的全部文本文件。 */
async function collectFiles(dir: string, prefix = ""): Promise<Array<{ path: string; content: string }>> {
  const out: Array<{ path: string; content: string }> = [];
  for (const name of await readdir(dir)) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if ((await stat(full)).isDirectory()) {
      out.push(...await collectFiles(full, rel));
      continue;
    }
    // 只收文本：提示词、参考资料，外加技能包自带的检测脚本（scripts/ 下的
    // py/js/ts/sh 与 skill-package.ts 的 runtime 白名单对齐）；二进制不在这里
    if (!/\.(md|txt|json|ya?ml|py|js|mjs|cjs|ts|sh)$/iu.test(name)) continue;
    out.push({ path: rel, content: await readFile(full, "utf-8") });
  }
  return out;
}

async function seedSkills(): Promise<number> {
  const base = join(root, ".skoob", "skills");
  let dirs: string[];
  try {
    dirs = await readdir(base);
  } catch {
    console.log("  （没有 .skoob/skills 目录，跳过）");
    return 0;
  }

  let ok = 0;
  for (const id of dirs) {
    const dir = join(base, id);
    if (!(await stat(dir)).isDirectory()) continue;
    const mdPath = join(dir, "SKILL.md");
    const md = await readFile(mdPath, "utf-8").catch(() => null);
    if (!md) continue;   // 没有 SKILL.md 的不是技能

    const fm = parseFrontmatter(md);
    const files = await collectFiles(dir);
    if (dry) { ok++; continue; }

    /*
     * creatorUserId 留空 = 平台内置。用户自己写的技能由接口写入时带上他的 id，
     * 那才是「他的技能」；这批是平台给所有人的。
     */
    const assetId = await upsertCapability({
      type: "skill",
      id: fm.id || id,
      title: fm.name || id,
      summary: fm.description ?? "",
      creatorUserId: null,
      visibility: "public",
      files,
    });
    // upsertCapability 写不进去返回 null——不判的话就是「日志说成功、库里没有」
    if (assetId) ok++;
    else console.warn(`  ✗ ${id} 没写进去`);
  }
  return ok;
}

/* ── ② 模型提供商 ─────────────────────────────────────────────────── */

async function seedProviders(): Promise<number> {
  /*
   * 模型能力卡要从**两处**取。
   *
   * getAllEndpoints() 只返回收敛后的两家（gaotk / custom）——2026-08-27 的产品
   * 决策把内置服务列表缩到这两个入口。而 deepseek / moonshot 等存量服务的
   * 能力卡在 LEGACY_ENDPOINTS 里，只供参数查询、不进服务列表。
   *
   * 只读前者的话，14 家服务商的 models 全是空的（第一版就是这样，实测出来的），
   * 而窗口/输出上限正是这次要搬进库的东西——legacy-cards.ts 的文件头记着
   * deepseek-v4-flash 因为查不到卡被按 12.8 万拦下的事故。
   */
  const endpoints = new Map<string, { models?: Array<{ id: string; contextWindowTokens?: number; maxOutput?: number }> }>();
  for (const e of [...LEGACY_ENDPOINTS, ...getAllEndpoints()] as Array<{ id: string; models?: never }>) {
    endpoints.set(e.id, e);
  }
  let n = 0;
  for (const [key, preset] of Object.entries(SERVICE_PRESETS as Record<string, Record<string, unknown>>)) {
    const ep = endpoints.get(key);
    const range = preset.temperatureRange as [number, number] | undefined;
    if (dry) { n++; continue; }
    await upsertLlmProvider({
      serviceKey: key,
      label: String(preset.label ?? key),
      baseUrl: String(preset.baseUrl ?? ""),
      providerFamily: (preset.providerFamily as "openai" | "anthropic") ?? "openai",
      api: String(preset.api ?? "openai-completions"),
      temperatureMin: range?.[0] ?? null,
      temperatureMax: range?.[1] ?? null,
      temperatureDefault: (preset.defaultTemperature as number) ?? null,
      temperatureWriting: (preset.writingTemperature as number) ?? null,
      temperatureHint: String(preset.temperatureHint ?? ""),
      modelsBaseUrl: String(preset.modelsBaseUrl ?? ""),
      models: (ep?.models ?? []).map((m) => ({
        id: m.id,
        ...(m.contextWindowTokens ? { contextWindowTokens: m.contextWindowTokens } : {}),
        ...(m.maxOutput ? { maxOutput: m.maxOutput } : {}),
      })),
      // 这几家的清单随上游变，静态清单必然滞后，别拿它拦用户填的模型。
      dynamicModels: ["ollama", "openrouter", "kkaiapi", "ppio", "siliconflow", "gaotk"].includes(key),
    });
    n++;
  }
  return n;
}

/* ── ③ 模型路由用途 ───────────────────────────────────────────────── */

/**
 * 这份清单原来在**前端** types/creation-loop.ts 里写死。
 *
 * id 必须与后端 `agentCtxFor("<id>")` 的调用逐字一致——写错不报错，只是那条
 * 路由永远不生效，而前端无从校验。
 */
const PURPOSES: ReadonlyArray<[string, string, string, boolean]> = [
  ["architect", "建书架构师", "一次生成全书基础设定（世界观/大纲/角色）", true],
  ["planner", "规划师", "章节与循环规划", true],
  ["composer", "编排师", "组织每章的上下文", false],
  ["writer", "执笔师", "撰写正文", true],
  ["auditor", "审校师", "一致性与连续性审计", false],
  ["reviser", "修订师", "按审计结果定向修订", false],
  ["foundation-reviewer", "设定审校", "基础设定完整性审校", false],
  ["state-validator", "状态校验", "章节状态一致性校验", false],
  ["chapter-analyzer", "章节分析", "章节结构与节奏分析", false],
  ["length-normalizer", "字数治理", "长度调整到目标区间", false],
  ["radar", "市场雷达", "题材与市场分析", false],
  ["fanfic-canon-importer", "原著导入", "同人：原著设定导入", false],
  ["film-authoring", "互动影像", "互动影像创作", false],
  ["deai-scorer", "天工AI检测", "读文本找 AI 证据、给概率。建议与写书模型不同台（同台会判得偏宽）", true],
  ["image", "AI生图", "图片生成模型", false],
];

async function seedPurposes(): Promise<number> {
  let n = 0;
  for (const [i, [id, label, description, needsStrong]] of PURPOSES.entries()) {
    if (!dry) {
      await upsertRoutePurpose({ id, label, description, needsStrong, sortOrder: (i + 1) * 10 });
    }
    n++;
  }
  return n;
}

/* ── 跑 ───────────────────────────────────────────────────────────── */

console.log(dry ? "【试运行】只统计，不写库\n" : "");

console.log("① 技能");
const skills = await seedSkills();
console.log(`   ${skills} 个\n`);

console.log("② 模型提供商");
const providers = await seedProviders();
console.log(`   ${providers} 家\n`);

console.log("③ 模型路由用途");
const purposes = await seedPurposes();
console.log(`   ${purposes} 个\n`);

if (!dry) {
  const [s] = await query<{ n: string }>("SELECT count(*) AS n FROM asset WHERE type='skill'", []);
  const [c] = await query<{ n: string }>("SELECT count(*) AS n FROM asset_content", []);
  console.log(`库里现在：技能 ${s?.n ?? 0} 个、内容文件 ${c?.n ?? 0} 份`);
}
process.exit(0);
