import { parseChapterSkillReference } from "@skoob/engine-contracts";
/**
 * Creation Loop skill 装配层 — Niubix skill md 的解析/校验/渲染(TS 版)。
 *
 * 语义 1:1 复刻 Python `creation_step_skills.py`(frontmatter 校验、一级标题、
 * 五章「目标/必含信息/执行规范/输出格式/质量验收」列表校验),并对照天衍
 * `skoob-tianyan/.../wonderwall/novel/skill-loader.ts`(Phase 3 Task 1)平移。
 * 每次读盘即时生效(不缓存),人工编辑 skill 立即反映到装配层。
 *
 * skill 文件来源:6 个 step skill + 总纲以天衍已校验版本直搬;
 * 黄金三章/章节摘要/modes 从 Niubix 源直搬(见 Phase 4 计划 Task 1)。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { resolveStepPrompt, type PromptContext } from "./prompt-library.js";
import { readPlatformTemplateOverride } from "./platform-templates.js";

/** 七步编排步骤(Niubix AUTHOR_STEP_ORDER 的 step 值;intent 复用确认卡无独立 skill)。
 *  chapter_outline 是「虚拟步骤」：不占创作步骤位，只承载章节章纲 Skill 的
 *  加载/覆盖登记——章纲要素、场景节拍、章摘要口径三段标准由各调用点按需取。 */
export type CreationStep =
  | "worldview"
  | "title_synopsis"
  | "outline"
  | "character"
  | "chapter_plan"
  | "chapter_write"
  | "chapter_outline";

export const ORCHESTRATION_SKILL_FILE = "小说编排总纲-Skill.md";

/** skill 资源根目录(源码内 skills/,随包发布)。 */
export const SKILLS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "skills");

// ---------------------------------------------------------------------------
// 步骤 Skill 的生效顺序（2026-10-23 老板裁决：用户第一位、内置兜底、订阅不算指定）
// ---------------------------------------------------------------------------
/**
 * 每个创作步骤的 Skill 生效顺序：
 *   1. **作者强制指定**（书/会话里选定技能 → book_prompt_selection，source=manual）
 *   2. 提示词库路由（平台配置的题材路由与默认模板）
 *   3. 平台管理端步骤模板（platform_config）
 *   4. 包内 `skills/` —— 内置兜底，永远存在
 *
 * **用户「订阅」同名技能不再自动覆盖内置**：订阅只是入库，不是选择。作者没指定
 * 就用内置——避免存量用户的陈旧订阅副本静默遮蔽内置更新。
 */
/** 一次覆盖尝试的结果，用于告警与 UI 展示「这一步用的是谁的 Skill」。 */
export interface StepSkillOverrideDiagnostic {
  readonly step: CreationStep;
  readonly path: string;
  readonly message: string;
}

const overrideDiagnostics: StepSkillOverrideDiagnostic[] = [];

/** 读取并清空累积的覆盖诊断（宿主定期取走打日志 / 推前端）。 */
export function drainStepSkillDiagnostics(): ReadonlyArray<StepSkillOverrideDiagnostic> {
  return overrideDiagnostics.splice(0, overrideDiagnostics.length);
}

/**
 * 内置件的路径。
 *
 * 覆盖件不在这里找了：原来还会扫 `SKOOB_SKILL_DIRS`、`<cwd>/.skoob/skills`、
 * `~/.skoob/skills` 三处磁盘目录，那是**全局**的——机器上放一份文件，
 * 所有用户的世界观写法就一起被换掉了。覆盖现在按人从库里取，见
 * {@link getStepSkillProtocol}。
 */
export function stepSkillCandidates(step: CreationStep): ReadonlyArray<string> {
  const fileName = SKILL_FILE_NAMES[step];
  return fileName ? [join(SKILLS_ROOT, fileName)] : [];
}

/** 七步顺序(intent 为第 0 步,复用确认卡;以下为 skill 步骤)。 */
export const STEP_SKILL_ORDER: readonly CreationStep[] = [
  "worldview",
  "title_synopsis",
  "outline",
  "character",
  "chapter_plan",
  "chapter_write",
];

export interface StepSkillProtocol {
  readonly sourceSkill?: { assetId: string; version: number };
  readonly skillId: string;
  readonly name: string;
  readonly objective: string;
  /** 技能自述的一句话能力标签（frontmatter whenToUse）。技能库件/路由件没有时缺省。 */
  readonly whenToUse?: string;
  readonly mustInclude: readonly string[];
  readonly rules: readonly string[];
  readonly outputFormat: readonly string[];
  readonly qualityChecks: readonly string[];
  readonly sourcePath: string;
  readonly markdown: string;
}

export function renderSkill(protocol: StepSkillProtocol): string {
  return protocol.markdown;
}

export function summarizeSkill(protocol: StepSkillProtocol): Record<string, unknown> {
  return {
    id: protocol.skillId,
    name: protocol.name,
    objective: protocol.objective,
    must_include: [...protocol.mustInclude],
    quality_checks: [...protocol.qualityChecks],
    file_path: protocol.sourcePath,
  };
}

/** frontmatter name 校验值(与天衍 SKILL_NAMES 一致)。 */
const SKILL_NAMES: Record<CreationStep, string> = {
  worldview: "worldbuilding",
  title_synopsis: "title-synopsis-writing",
  outline: "book-outline",
  character: "character-design",
  chapter_plan: "cycle-chapter-planning",
  chapter_write: "chapter-writing",
  chapter_outline: "chapter-outline",
};

/** step → skill 文件名(与天衍 SKILL_FILE_NAMES 一致,卷与循环为天衍改名后的文件名)。 */
export const SKILL_FILE_NAMES: Record<CreationStep, string> = {
  worldview: "世界观设定-Skill.md",
  title_synopsis: "小说书名与简介-Skill.md",
  outline: "全书大纲-Skill.md",
  character: "角色设计-Skill.md",
  chapter_plan: "卷与循环-Skill.md",
  chapter_write: "小说正文-Skill.md",
  chapter_outline: "章节章纲-Skill.md",
};

export function skillFilePath(step: CreationStep, skillsRoot: string = SKILLS_ROOT): string {
  return join(skillsRoot, SKILL_FILE_NAMES[step]);
}

/** WriterAgent 只复用正文 Skill 的风格规范，保留自己的输出与状态结算契约。 */
export function getChapterWritingStyleRules(): string {
  const path = skillFilePath("chapter_write");
  const markdown = readFileOrThrow(path, () => `缺少小说正文 Skill: ${path}`);
  const heading = "## 去AI味写作规范\n";
  const start = markdown.indexOf(heading);
  if (start < 0) throw new Error(`小说正文 Skill 缺少去AI味写作规范: ${path}`);
  const end = markdown.indexOf("\n## ", start + heading.length);
  return markdown.slice(start, end < 0 ? undefined : end).trim();
}

/**
 * 章节章纲 Skill 的三段要素标准（章纲要素 / 场景节拍 / 章摘要口径）。
 * 与步骤 Skill 同一条解析链（用户订阅覆盖 → 提示词库路由 → 平台模板 → 内置），
 * 同一份渐进式加载：用到的调用点才取对应小节。覆盖件没写这一节时回落
 * 内置件的同名小节并记诊断——用户少写一节不该把规划或写章卡死。
 */
async function chapterOutlineSection(sectionName: string, context?: PromptContext): Promise<string> {
  const resolved = await getStepSkillProtocol("chapter_outline", undefined, context);
  const slice = (markdown: string) => sections(markdown.replaceAll("\r\n", "\n")).get(sectionName) ?? "";
  const fromResolved = slice(resolved.markdown);
  if (fromResolved) return fromResolved;
  if (resolved.sourcePath !== skillFilePath("chapter_outline")) {
    overrideDiagnostics.push({
      step: "chapter_outline", path: resolved.sourcePath,
      message: `覆盖件缺少「${sectionName}」小节，该段回落内置标准。`,
    });
  }
  const builtin = slice(readFileOrThrow(skillFilePath("chapter_outline"),
    () => `缺少章节章纲 Skill: ${skillFilePath("chapter_outline")}`));
  if (!builtin) throw new Error(`章节章纲 Skill 缺少「${sectionName}」小节: ${skillFilePath("chapter_outline")}`);
  return builtin;
}

/** The selected writing pack's outline resource takes precedence, as in read_skill_resource. */
export async function getChapterRecapSpec(context?: PromptContext, selectedOutline?: string): Promise<string> {
  const fromPack = selectedOutline && sections(selectedOutline.replaceAll("\r\n", "\n")).get("复盘要素");
  return fromPack || chapterOutlineSection("复盘要素", context);
}

/** 章纲要素标准（含复盘要素清单）：单次解析 chapter_outline Skill，避免重复查库与重复读盘。 */
export async function getChapterOutlineDirectorySpec(): Promise<string> {
  const resolved = await getStepSkillProtocol("chapter_outline");
  const slice = (markdown: string, sectionName: string) => sections(markdown.replaceAll("\r\n", "\n")).get(sectionName) ?? "";
  let builtinMarkdown: string | undefined;
  const readSection = (sectionName: string): string => {
    const fromResolved = slice(resolved.markdown, sectionName);
    if (fromResolved) return fromResolved;
    if (resolved.sourcePath !== skillFilePath("chapter_outline")) {
      overrideDiagnostics.push({
        step: "chapter_outline", path: resolved.sourcePath,
        message: `覆盖件缺少「${sectionName}」小节，该段回落内置标准。`,
      });
    }
    builtinMarkdown ??= readFileOrThrow(skillFilePath("chapter_outline"),
      () => `缺少章节章纲 Skill: ${skillFilePath("chapter_outline")}`);
    const builtin = slice(builtinMarkdown, sectionName);
    if (!builtin) throw new Error(`章节章纲 Skill 缺少「${sectionName}」小节: ${skillFilePath("chapter_outline")}`);
    return builtin;
  };
  const directory = readSection("章纲要素标准");
  const recap = readSection("复盘要素");
  return `${directory}\n\n## 复盘要素\n${recap}`;
}

/** 场景节拍标准：正文前把当前章细化成场景时的节拍方法论。 */
export function getSceneBeatSpec(context?: PromptContext): Promise<string> {
  return chapterOutlineSection("场景节拍标准");
}

/** 章摘要口径：写后 CHAPTER_CHANGES_JSON 里 chapterSummary 各要素的写法。 */
export function getSettlementSummarySpec(): Promise<string> {
  return chapterOutlineSection("章摘要口径");
}

/**
 * 拆 frontmatter —— 用**真 YAML** 解析，不是逐行 `key: value`。
 *
 * 旧实现按行找冒号，YAML 列表写法直接崩：
 *   triggers:
 *     - 世界观设定      ← 这行没冒号 → 抛「frontmatter 行格式错误」
 * 而技能库落盘的 `.skoob/skills/<id>/SKILL.md` 恰恰是 js-yaml dump 出来的多行
 * 列表格式（见 skill-manifest.ts writeManifestFile）。结果就是：用户在「技能」栏
 * 编辑保存的步骤 Skill，装配层**连读都读不了**，只能永远回落内置。
 *
 * 内置件是简单的单行标量，YAML 解析同样正确，行为不变。
 */
function splitFrontmatter(text: string, path: string): [Record<string, unknown>, string] {
  if (!text.startsWith("---\n")) {
    throw new Error(`Skill 缺少 YAML frontmatter: ${path}`);
  }
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) {
    throw new Error(`Skill frontmatter 未闭合: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = yaml.load(text.slice(4, end));
  } catch (error) {
    throw new Error(`Skill frontmatter YAML 解析失败: ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Skill frontmatter 必须是键值对象: ${path}`);
  }
  return [parsed as Record<string, unknown>, text.slice(end + 5).trim()];
}

function sections(markdown: string): Map<string, string> {
  const found = new Map<string, string>();
  const matches = [...markdown.matchAll(/^##\s+(.+?)\s*$/gm)];
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    const start = match.index! + match[0].length;
    const end = index + 1 < matches.length ? matches[index + 1].index! : markdown.length;
    found.set(match[1].trim(), markdown.slice(start, end).trim());
  }
  return found;
}

function listItems(content: string): string[] {
  const items: string[] = [];
  for (const line of content.split("\n")) {
    const stripped = line.trim();
    if (stripped.startsWith("- ")) {
      const item = stripped.slice(2).trim();
      if (item) {
        items.push(item);
      }
    }
  }
  return items;
}

function requiredSection(sectionsMap: Map<string, string>, name: string, path: string): string {
  const value = (sectionsMap.get(name) ?? "").trim();
  if (!value) {
    throw new Error(`Skill 缺少或清空了「${name}」章节: ${path}`);
  }
  return value;
}

/** 编排总纲:校验 name/kind/runtime/「运行时摘要」,返回运行时摘要文本。 */
export function getOrchestrationSkill(skillsRoot: string = SKILLS_ROOT): string {
  const path = join(skillsRoot, ORCHESTRATION_SKILL_FILE);
  const raw = readFileOrThrow(path, () => `缺少小说编排总纲 Skill: ${path}`);
  const [metadata, markdown] = splitFrontmatter(raw, path);
  if (metadata["name"] !== "novel-orchestration") {
    throw new Error(`编排总纲 Skill name 错误: ${path}`);
  }
  if (metadata["kind"] !== "orchestration" || metadata["runtime"] !== "required") {
    throw new Error(`编排总纲 Skill 必须标记 kind=orchestration/runtime=required: ${path}`);
  }
  const summary = (sections(markdown).get("运行时摘要") ?? "").trim();
  if (!summary) {
    throw new Error(`编排总纲 Skill 缺少「运行时摘要」章节: ${path}`);
  }
  return summary;
}

/**
 * 拿到某一步实际生效的 Skill 协议。
 *
 * 顺序：作者指定模板 → 当前用户订阅的同名技能 → 平台路由与默认模板 → 包内内置。
 * 覆盖件校验不过时不抛，记一条诊断回落内置——用户写错一个 Skill
 * 不该把整本书卡死；内置件有问题才抛，那是包坏了。
 */
/** 按步骤取最终生效的 Skill 正文（提示词库路由优先），给引擎等外部调用方用。 */
export async function getCreationStepSkillMarkdown(step: string, context?: PromptContext): Promise<string> {
  return renderSkill(await getStepSkillProtocol(step as CreationStep, undefined, context));
}

export async function getStepSkillProtocol(
  step: CreationStep,
  skillsRoot?: string,
  context?: PromptContext,
): Promise<StepSkillProtocol> {
  // 显式指定目录：只读该目录（构建/测试用），不走覆盖查找。
  if (skillsRoot !== undefined) return parseStepSkill(step, join(skillsRoot, SKILL_FILE_NAMES[step] ?? ""));

  const routed = await resolveStepPrompt("writing", step, context);
  const parseRouted = () => {
    const sourceSkill = parseChapterSkillReference(routed!.templateId);
    if (step === "chapter_write" && sourceSkill) return {
      skillId: routed!.templateId, name: "用户选定正文 Skill", objective: "按用户选定的写法完成正文",
      mustInclude: [], rules: [], outputFormat: [], qualityChecks: [], sourceSkill,
      sourcePath: `skill:${sourceSkill.assetId}@${sourceSkill.version}`,
      markdown: [routed!.content, routed!.supplement].filter(Boolean).join("\n\n"),
    };
    const parsed = parseStepSkillSource(step, routed!.content, `library:${routed!.templateId}`);
    return { ...parsed, markdown: [parsed.markdown, routed!.supplement].filter(Boolean).join("\n\n") };
  };
  if (routed?.source === "manual") return parseRouted();
  // 用户订阅的同名技能**不自动覆盖**（2026-10-23 老板裁决）：作者没强制指定就用内置，
  // 订阅只是入库，不是选择。强制指定走上面 manual 分支（book_prompt_selection / 一次选定）。

  if (routed) return parseRouted();
  const platform = await readPlatformTemplateOverride(step);
  if (platform) return parseStepSkillSource(step, platform, `platform:${step}`);
  const [builtin] = stepSkillCandidates(step);
  if (!builtin) throw new Error(`No Skill file mapping for creation step: ${step}`);
  return parseStepSkill(step, builtin);
}

/** 这份 Skill 是否声明自己属于该步骤（三种合法标识任一命中）。 */
function claimsStep(
  metadata: Record<string, unknown>,
  step: CreationStep,
  expectedName: string,
): boolean {
  /**
   * `generated: true` 是系统写的投影件（renderSkill 有损重渲染，只剩五章），
   * 不是用户的自定义 —— 拿它覆盖内置会丢掉示例与说明段落。跳过。
   * 用户在技能栏编辑保存后这个标记不再写入，那份才算自定义，才会生效。
   */
  if (metadata["generated"] === true) return false;
  if (metadata["name"] === expectedName) return true;
  if (metadata["canonical_step"] === step) return true;
  const hints = metadata["toolHints"];
  if (Array.isArray(hints) && hints.some((h) => String(h).trim() === `canonical_step:${step}`)) return true;
  return false;
}

const parsedDiskSkillCache = new Map<string, { readonly mtimeMs: number; readonly protocol: StepSkillProtocol }>();

/** 解析并校验单个步骤 Skill 文件（基于 mtimeMs 缓存，人工修改盘上文件即刻失效，避免反复同步读盘和 YAML 解析）。 */
function parseStepSkill(step: CreationStep, path: string): StepSkillProtocol {
  // 映射先查：没有映射的步骤要报「没有映射」，而不是「文件读不到」——
  // 后者会把「传错了 step」误导成「包装坏了」。
  if (!SKILL_NAMES[step] || !SKILL_FILE_NAMES[step]) {
    throw new Error(`No Skill file mapping for creation step: ${step}`);
  }
  const cacheKey = `${step}\0${path}`;
  try {
    const mtimeMs = statSync(path).mtimeMs;
    const hit = parsedDiskSkillCache.get(cacheKey);
    if (hit && hit.mtimeMs === mtimeMs) return hit.protocol;
    const protocol = parseStepSkillSource(step, readFileSync(path, "utf8"), path);
    parsedDiskSkillCache.set(cacheKey, { mtimeMs, protocol });
    return protocol;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`No Skill file for creation step ${step}: ${path}`);
    }
    throw error;
  }
}

/**
 * 从正文解析步骤 Skill。
 *
 * 与 {@link parseStepSkill} 共用同一份校验，只是来源不同：内置件来自包内文件，
 * 用户覆盖件来自数据库（asset_content）。两条来源共用校验，格式要求才不会分叉——
 * 分叉的那一天，用户在技能栏改的东西「聊天里生效、七步编排里不生效」。
 *
 * @param path 只用于错误信息，指出这份东西哪来的（`db:<id>` 或文件路径）。
 */
export function parseStepSkillSource(step: CreationStep, raw: string, path: string): StepSkillProtocol {
  const expectedName = SKILL_NAMES[step];
  const fileName = SKILL_FILE_NAMES[step];
  if (!expectedName || !fileName) {
    throw new Error(`No Skill file mapping for creation step: ${step}`);
  }

  const [metadata, markdown] = splitFrontmatter(raw, path);
  const sectionsMap = sections(markdown);

  const expectedId = `system-${step}`;
  if (!metadata["name"] || !metadata["description"]) {
    throw new Error(`Skill frontmatter 必须包含 name 和 description: ${path}`);
  }
  /**
   * 认领校验：这份 Skill 到底是不是「这一步」的？
   *
   * 同一个步骤 Skill 在系统里有两种合法写法，必须都认：
   *   内置件      `kind: step` + `runtime: required` + `name: worldbuilding`（英文 slug）
   *   技能库件    `id: creation-worldview` + `toolHints: [canonical_step:worldview]`
   *              （`.skoob/skills/` 下由技能库落盘，用户在「技能」栏编辑的就是它，
   *                name 是中文「世界观设定」）
   *
   * 此前只认第一种，于是用户在技能栏改完保存 → 永远过不了校验 → 永远回落内置，
   * 而且每次都刷一条告警。三种标识任一命中即认领，结构校验（一级标题 + 五章）
   * 两种格式一视同仁，谁也不放水。
   */
  if (!claimsStep(metadata, step, expectedName)) {
    throw new Error(
      `Skill 未声明属于步骤 ${step}：需 name=${expectedName}，`
      + `或 canonical_step=${step}，或 toolHints 含 canonical_step:${step}（${path}）`,
    );
  }
  // 内置件靠 kind/runtime 自证；技能库件由 canonical_step 认领，没这两个字段也行。
  // 但**写了就必须写对**——写成 supplement/optional 说明作者搞错了文件用途。
  if (metadata["kind"] !== undefined && metadata["kind"] !== "step") {
    throw new Error(`Skill kind 只能是 step: ${path}`);
  }
  if (metadata["runtime"] !== undefined && metadata["runtime"] !== "required") {
    throw new Error(`Skill runtime 只能是 required: ${path}`);
  }

  if (!/^#\s+.+?\s*$/m.test(markdown)) {
    throw new Error(`Skill 缺少一级标题: ${path}`);
  }

  const objective = requiredSection(sectionsMap, "目标", path);
  const mustInclude = listItems(requiredSection(sectionsMap, "必含信息", path));
  const rules = listItems(requiredSection(sectionsMap, "执行规范", path));
  const outputFormat = listItems(requiredSection(sectionsMap, "输出格式", path));
  const qualityChecks = listItems(requiredSection(sectionsMap, "质量验收", path));
  if (!mustInclude.length || !rules.length || !outputFormat.length || !qualityChecks.length) {
    throw new Error(`Skill 的规范章节必须使用 Markdown 列表: ${path}`);
  }

  const titleMatch = markdown.match(/^#\s+(.+?)\s*$/m)!;

  return {
    skillId: expectedId,
    name: titleMatch[1].trim(),
    objective,
    ...(typeof metadata["whenToUse"] === "string" && metadata["whenToUse"].trim()
      ? { whenToUse: metadata["whenToUse"].trim() }
      : {}),
    mustInclude,
    rules,
    outputFormat,
    qualityChecks,
    sourcePath: path,
    markdown,
  };
}

/** 列出 skills 目录全部 md 文件(供技能库注册/Task 2 使用)。 */
export function listSkillFiles(
  skillsRoot: string = SKILLS_ROOT,
): ReadonlyArray<{ fileName: string; step?: CreationStep; kind: "step" | "orchestration" | "supplement" | "mode" }> {
  const entries = readdirSync(skillsRoot).filter((name) => name.endsWith(".md"));
  return entries.map((fileName) => {
    const step = STEP_SKILL_ORDER.find((s) => SKILL_FILE_NAMES[s] === fileName);
    if (step) return { fileName, step, kind: "step" as const };
    if (fileName === ORCHESTRATION_SKILL_FILE) return { fileName, kind: "orchestration" as const };
    if (fileName.startsWith("A-") || fileName.startsWith("B-") || fileName.startsWith("C-") || fileName.startsWith("D-") || fileName.startsWith("E-")) {
      return { fileName, kind: "mode" as const };
    }
    return { fileName, kind: "supplement" as const };
  });
}

/** 二创模式 skill 的 frontmatter name → 文件名。 */
const MODE_SKILL_FILES: Record<string, string> = {
  "sequel-policy": "A-续作模式-Skill.md",
  "remold-policy": "B-魔改模式-Skill.md",
  "mixed-policy": "C-融合模式-Skill.md",
  "fresh-policy": "D-原创模式-Skill.md",
  "fanfic-policy": "E-同人模式-Skill.md",
};

/** 按 mode skill id(如 sequel-policy)取完整 Skill 正文;未找到返回空。 */
export function getModeSkill(
  modeId: string,
  skillsRoot: string = SKILLS_ROOT,
): string {
  const fileName = MODE_SKILL_FILES[modeId];
  if (!fileName) return "";
  try {
    return readFileSync(join(skillsRoot, fileName), "utf8");
  } catch {
    return "";
  }
}

function readFileOrThrow(path: string, buildMessage: () => string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Error(buildMessage());
  }
}
