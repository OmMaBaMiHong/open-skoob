/**
 * 天衍推演配置 truth 文件生成器 —— 本体/项目/智能体三项配置。
 *
 * 推演完成后写入 books/<id>/story/tianyan/*.md,前端右侧「核心文件」区
 * 自动列出(foundationFileLabel),可随时查看、直接在 ArtifactView 编辑保存。
 * 纯函数:内容可测,不依赖 server。
 */

// 注意:必须从 "./config" 子路径导入——barrel("@skoob/tianyan")会拉进
// neo4j/better-sqlite3 等 Node-only 依赖,前端 Vite 打包直接崩。
import { agentTypeLabel } from "@skoob/tianyan/config";

export interface TianyanOntologyInput {
  readonly entity_types: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly attributes?: ReadonlyArray<string>;
  }>;
  readonly relation_types: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
  }>;
  readonly world_rules: ReadonlyArray<{
    readonly rule: string;
    readonly implication?: string;
  }>;
  readonly analysis_summary?: string;
}

export interface TianyanProjectInput {
  readonly title: string;
  readonly genre?: string;
  readonly platform?: string;
  readonly targetChapters?: number;
  readonly chapterWordCount?: number;
  readonly language?: string;
  readonly storyDirection?: string;
  /** 叙事模式:单主角 / 群像文(多核心)。 */
  readonly narrativeMode?: "single" | "ensemble";
  /** 核心主角名单与权重(群像文 3-5 个;单主角 1 个)。 */
  readonly protagonists?: ReadonlyArray<{ readonly name: string; readonly weight: number }>;
}

export interface TianyanActivationInput {
  /** 叙事引导方向(与项目配置的剧情方向联动)。 */
  readonly narrativeDirection?: string;
  /** 叙事方向指引(用户灵感/种子文本)——推演与大纲的原点。 */
  readonly narrativeGuidance?: string;
  /** 初始热门话题。 */
  readonly hotTopics?: ReadonlyArray<string>;
  /** 初始激活序列(首轮激活帖子:发布者 + 内容)。 */
  readonly activationPosts?: ReadonlyArray<{ readonly author: string; readonly content: string }>;
}

function readString(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function readAttr(value: unknown): string {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(", ") : "";
}

/** 本体配置 → markdown(实体类型表 + 关系类型表 + 世界规则 + 分析摘要)。 */
function buildOntologyMd(ontology: TianyanOntologyInput): string {
  const lines: string[] = [
    "# 本体配置",
    "",
    "> 天衍推演生成的本体结构(实体类型 / 关系类型 / 世界规则)。可直接编辑保存。",
    "",
  ];
  if (ontology.analysis_summary?.trim()) {
    lines.push("## 分析摘要", "", ontology.analysis_summary.trim(), "");
  }
  lines.push("## 实体类型", "", "| 名称 | 说明 | 关键属性 |", "|---|---|---|");
  if (ontology.entity_types.length === 0) {
    lines.push("| 暂无 | — | — |");
  } else {
    for (const et of ontology.entity_types) {
      lines.push(`| ${et.name} | ${readString(et.description) || "—"} | ${readAttr(et.attributes) || "—"} |`);
    }
  }
  lines.push("", "## 关系类型", "", "| 名称 | 说明 |", "|---|---|");
  if (ontology.relation_types.length === 0) {
    lines.push("| 暂无 | — |");
  } else {
    for (const rt of ontology.relation_types) {
      lines.push(`| ${rt.name} | ${readString(rt.description) || "—"} |`);
    }
  }
  lines.push("", "## 世界规则", "");
  if (ontology.world_rules.length === 0) {
    lines.push("- 暂无");
  } else {
    for (const wr of ontology.world_rules) {
      const implication = readString(wr.implication);
      lines.push(`- **${wr.rule}**${implication ? `（后果：${implication}）` : ""}`);
    }
  }
  return lines.join("\n");
}

/** 项目配置 → markdown(书名/题材/平台/篇幅/语言/剧情方向 + 叙事模式 + 核心主角名单)。 */
export function buildProjectMd(project: TianyanProjectInput): string {
  const rows: Array<[string, string]> = [
    ["书名", readString(project.title) || "—"],
    ["题材", readString(project.genre) || "—"],
    ["平台", readString(project.platform) || "—"],
    ["目标篇幅", project.targetChapters != null ? `${project.targetChapters} 章` : "—"],
    ["单章字数", project.chapterWordCount != null ? `${project.chapterWordCount} 字` : "—"],
    ["语言", readString(project.language) || "—"],
    ["剧情方向", readString(project.storyDirection) || "—"],
    ["叙事模式", project.narrativeMode === "ensemble" ? "群像文(多核心)" : project.narrativeMode === "single" ? "单主角" : "—"],
  ];
  const lines: string[] = [
    "# 项目配置",
    "",
    "> 建书时的项目级配置。可直接编辑保存。",
    "",
    "| 配置项 | 值 |",
    "|---|---|",
  ];
  for (const [k, v] of rows) lines.push(`| ${k} | ${v} |`);
  const protagonists = project.protagonists ?? [];
  if (protagonists.length > 0) {
    lines.push("", "## 核心主角", "", "| 名字 | 权重 |", "|---|---|");
    for (const p of protagonists) {
      lines.push(`| ${readString(p.name) || "—"} | ${typeof p.weight === "number" && Number.isFinite(p.weight) ? p.weight : 95} |`);
    }
  }
  return lines.join("\n");
}

/** 智能体配置 → markdown(每个 agent 一张卡片:名字/@用户名/简介/人设)。 */
function buildAgentsMd(agents: ReadonlyArray<Record<string, unknown>>): string {
  const lines: string[] = [
    "# 智能体配置",
    "",
    "> 天衍推演生成的仿真智能体画像。结构化字段(分类/档位/目标/简介/人设/剧情参与/流派标签)。",
    "",
  ];
  if (agents.length === 0) {
    lines.push("暂无智能体配置。");
    return lines.join("\n");
  }
  const cell = (v: unknown): string => String(v ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
  const typeLabel = (c: Record<string, unknown>): string => agentTypeLabel(String(c.agent_type ?? c.type ?? ""));
  const tierLabel = (c: Record<string, unknown>): string =>
    String(c.tier ?? "") === "major" ? "主要" : String(c.tier ?? "") === "minor" ? "次要" : "";
  const tags = (c: Record<string, unknown>): string =>
    Array.isArray(c.flow_tags) ? c.flow_tags.map(String).join("、") : "";
  const rows = agents.map((c) => {
    const cols = [
      cell(c.name), typeLabel(c), tierLabel(c), cell(c.goal),
      cell(c.bio ?? c.description), cell(c.persona ?? c.user_char),
      cell(c.plot_participation ?? c.plot_weight), tags(c),
    ];
    return `| ${cols.join(" | ")} |`;
  });
  lines.push(
    "| 名字 | 分类 | 档位 | 目标 | 简介 | 人设 | 剧情参与 | 流派标签 |",
    "|---|---|---|---|---|---|---|---|",
    ...rows,
  );
  return lines.join("\n");
}

export interface TianyanConfigFilesInput {
  readonly ontology: TianyanOntologyInput;
  readonly project: TianyanProjectInput;
  readonly agents: ReadonlyArray<Record<string, unknown>>;
  /** 可选:初始激活编排(叙事引导方向/热门话题/激活序列)。提供时生成第 4 个 truth 文件。 */
  readonly activation?: TianyanActivationInput;
}

/** 生成 4 个配置 truth 文件(相对 story/ 的路径 + markdown 内容)。 */
export function buildTianyanConfigFiles(
  input: TianyanConfigFilesInput,
): ReadonlyArray<{ readonly file: string; readonly content: string }> {
  const files: Array<{ file: string; content: string }> = [
    { file: "tianyan/ontology.md", content: buildOntologyMd(input.ontology) },
    { file: "tianyan/project_config.md", content: buildProjectMd(input.project) },
    { file: "tianyan/agent_configs.md", content: buildAgentsMd(input.agents) },
  ];
  if (input.activation) {
    files.push({ file: "tianyan/activation.md", content: buildActivationMd(input.activation) });
  }
  return files;
}

/** 初始激活编排 → markdown(叙事引导方向/初始热门话题/初始激活序列)。 */
export function buildActivationMd(activation: TianyanActivationInput): string {
  const lines: string[] = [
    "# 初始激活编排",
    "",
    "> 推演启动时的叙事方向指引 / 叙事引导方向 / 初始热门话题 / 初始激活序列。可直接编辑保存。",
    "",
    "## 叙事方向指引(灵感)",
    "",
    readString(activation.narrativeGuidance) || "—",
    "",
    "## 叙事引导方向",
    "",
    readString(activation.narrativeDirection) || "—",
    "",
    "## 初始热门话题",
    "",
  ];
  const topics = activation.hotTopics ?? [];
  if (topics.length === 0) {
    lines.push("- 暂无");
  } else {
    for (const t of topics) lines.push(`- ${readString(t) || "—"}`);
  }
  lines.push("", "## 初始激活序列", "");
  const posts = activation.activationPosts ?? [];
  if (posts.length === 0) {
    lines.push("- 暂无");
  } else {
    posts.forEach((p, i) => {
      lines.push(`${i + 1}. **${readString(p.author) || "发布者"}**：${readString(p.content) || "—"}`);
    });
  }
  return lines.join("\n");
}

// ── 解析(配置页可视编辑回读) ──────────────────────────────────────

export interface ParsedOntologyConfig {
  readonly analysisSummary: string;
  readonly entityTypes: ReadonlyArray<{ readonly name: string; readonly description: string; readonly attributes: string }>;
  readonly relationTypes: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  readonly worldRules: ReadonlyArray<{ readonly rule: string; readonly implication: string }>;
}

/** 解析 ontology.md(分析摘要/实体类型表/关系类型表/世界规则)。 */
export function parseOntologyConfig(md: string): ParsedOntologyConfig {
  const section = (title: string): string => {
    const m = md.match(new RegExp(`## ${escapeRegExp(title)}[\\s\\S]*?(?=## |$)`));
    return m ? m[0].replace(new RegExp(`^## ${escapeRegExp(title)}`), "").trim() : "";
  };
  const analysisSummary = section("分析摘要").split("\n")[0]?.trim() ?? "";
  const entityTypes: Array<{ name: string; description: string; attributes: string }> = [];
  for (const line of section("实体类型").split("\n")) {
    const m = line.match(/^\|\s*([^\|]+?)\s*\|\s*([^\|]*?)\s*\|\s*([^\|]*?)\s*\|$/);
    if (m && m[1]!.trim() !== "名称" && m[1]!.trim() !== "暂无" && !m[1]!.includes("---")) {
      entityTypes.push({ name: m[1]!.trim(), description: m[2]!.trim(), attributes: m[3]!.trim() });
    }
  }
  const relationTypes: Array<{ name: string; description: string }> = [];
  for (const line of section("关系类型").split("\n")) {
    const m = line.match(/^\|\s*([^\|]+?)\s*\|\s*([^\|]*?)\s*\|$/);
    if (m && m[1]!.trim() !== "名称" && m[1]!.trim() !== "暂无" && !m[1]!.includes("---")) {
      relationTypes.push({ name: m[1]!.trim(), description: m[2]!.trim() });
    }
  }
  const worldRules: Array<{ rule: string; implication: string }> = [];
  for (const line of section("世界规则").split("\n")) {
    const m = line.match(/^-\s*\*\*([^\*]+?)\*\*(?:（后果：([^）]*)）)?$/);
    if (m && m[1]!.trim() !== "暂无") {
      worldRules.push({ rule: m[1]!.trim(), implication: (m[2] ?? "").trim() });
    }
  }
  return { analysisSummary, entityTypes, relationTypes, worldRules };
}

export interface ParsedProjectConfig {
  readonly title: string;
  readonly genre: string;
  readonly platform: string;
  readonly targetChapters: number | null;
  readonly chapterWordCount: number | null;
  readonly language: string;
  readonly storyDirection: string;
  readonly narrativeMode: "single" | "ensemble" | null;
  readonly protagonists: ReadonlyArray<{ readonly name: string; readonly weight: number }>;
}

export function parseProjectConfig(md: string): ParsedProjectConfig {
  const row = (label: string): string => {
    const re = new RegExp(`^\\|\\s*${escapeRegExp(label)}\\s*\\|\\s*([^\\|]*)\\|`, "m");
    const m = md.match(re);
    return m ? m[1]!.trim() : "";
  };
  const num = (s: string): number | null => {
    const m = s.match(/(\d+)/);
    return m ? Number(m[1]) : null;
  };
  const narrativeModeRaw = row("叙事模式");
  const narrativeMode: "single" | "ensemble" | null =
    narrativeModeRaw.includes("群像") ? "ensemble" : narrativeModeRaw.includes("单主角") ? "single" : null;
  const protagonists: Array<{ name: string; weight: number }> = [];
  const section = md.match(/## 核心主角[\s\S]*$/);
  if (section) {
    const tableLines = section[0].split("\n");
    for (const line of tableLines) {
      const m = line.match(/^\|\s*([^\|]+?)\s*\|\s*(\d+)\s*\|$/);
      if (m) protagonists.push({ name: m[1]!.trim(), weight: Number(m[2]) });
    }
  }
  return {
    title: row("书名") || "—",
    genre: row("题材") || "",
    platform: row("平台") || "",
    targetChapters: num(row("目标篇幅")),
    chapterWordCount: num(row("单章字数")),
    language: row("语言") || "",
    storyDirection: row("剧情方向") || "",
    narrativeMode,
    protagonists,
  };
}

export interface ParsedAgentConfig {
  readonly name: string;
  readonly agentType: string;
  readonly description: string;
  readonly persona: string;
}

/** 解析 agent_configs.md(每 agent 一张卡:名字/@用户名/类型/简介/人设)。 */
export function parseAgentConfigs(md: string): ReadonlyArray<ParsedAgentConfig> {
  // 表格格式(新):| 名字 | 分类 | 档位 | 目标 | 简介 | 人设 | 剧情参与 | 流派标签 |
  if (/^\|.*\|/m.test(md) && /^\|\s*-+\s*\|/m.test(md)) {
    const agents: ParsedAgentConfig[] = [];
    for (const row of md.split("\n")) {
      const line = row.trim();
      if (!line.startsWith("|")) continue;
      if (/^\|\s*-+\s*\|/.test(line)) continue; // 分隔行
      const cols = line.split("|").map((c) => c.trim());
      if (cols.length < 2) continue;
      // 去掉首尾空串(row 以 | 开头结尾)。
      const cells = cols.slice(1, -1);
      const name = (cells[0] ?? "").trim();
      if (!name || /名字|分类|档位/.test(name)) continue; // 表头
      agents.push({
        name,
        agentType: (cells[1] ?? "").trim(),
        description: (cells[4] ?? "").trim(),
        persona: (cells[5] ?? "").trim(),
      });
    }
    return agents;
  }
  /* 写出去的只有上面那种表格。解析不出表格 = 文件不是这个格式，
     返回空而不是去猜另一种写法 —— 猜的那套（旧卡片格式）已经删了。 */
  return [];
}

/** 把解析后的智能体列表还原成 agent_configs.md(编辑后回写)。 */
export function buildAgentsMdFromParsed(
  agents: ReadonlyArray<ParsedAgentConfig>,
): string {
  return buildAgentsMd(agents.map((a) => ({
    name: a.name,
    agent_type: a.agentType || undefined,
    description: a.description || undefined,
    user_char: a.persona || undefined,
  })));
}

export interface ParsedActivationConfig {
  readonly narrativeGuidance: string;
  readonly narrativeDirection: string;
  readonly hotTopics: ReadonlyArray<string>;
  readonly activationPosts: ReadonlyArray<{ readonly author: string; readonly content: string }>;
}

/** 解析 activation.md(叙事方向指引/叙事引导方向/初始热门话题/初始激活序列)。 */
export function parseActivationConfig(md: string): ParsedActivationConfig {
  const section = (title: string): string => {
    const m = md.match(new RegExp(`## ${escapeRegExp(title)}[\\s\\S]*?(?=## |$)`));
    return m ? m[0].replace(new RegExp(`^## ${escapeRegExp(title)}`), "").trim() : "";
  };
  const narrativeGuidance = section("叙事方向指引(灵感)").split("\n")[0]?.trim() ?? "";
  const narrativeDirection = section("叙事引导方向").split("\n")[0]?.trim() ?? "";
  const hotTopics = section("初始热门话题")
    .split("\n")
    .map((l) => l.replace(/^-\s*/, "").trim())
    .filter((l) => l.length > 0 && l !== "暂无");
  const posts: Array<{ author: string; content: string }> = [];
  for (const line of section("初始激活序列").split("\n")) {
    const m = line.match(/^\d+\.\s*\*\*([^\*]+?)\*\*：([\s\S]*)$/);
    if (m) posts.push({ author: m[1]!.trim(), content: m[2]!.trim() });
  }
  return { narrativeGuidance, narrativeDirection, hotTopics, activationPosts: posts };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
