/**
 * 拆书 → 写书：把母本的「写法」落成新书的 story/style_guide.md。
 *
 * 拆书早就把写法拆出来了——图谱 Graph 节点上的 style（视角/距离/节奏/对话/悬念）、
 * 开篇写法报告（GoldenThree）与逐章钩子/爽点/节奏的聚合分布——
 * 但写书那一侧没有任何地方读它们：正文写手只认 story/style_guide.md，
 * 而这个文件只有「仿写导入」会写。于是选了母本的书，世界观和角色参考了母本，
 * 文风却是平台默认的。
 *
 * 这里把母本写法渲染成那个文件。编排师（composer）本来就会把它放进正文上下文，
 * 不必再开一条注入通道。
 *
 * 只学写法，不搬内容：人物、设定、原句都不许照抄，文件开头写明。
 */
import { query } from "@skoob/core/db";
import { bookFs } from "@skoob/core";
import { join } from "node:path";
import type { AuditGraphPort } from "./deconstruction-audit.js";
import { GRAPH_BOOK_FACTS_CYPHER, styleFromGraphFacts } from "./book-data-from-graph.js";
import { legacyOpeningObservations } from "./deconstruction-view.js";
import { remixModeOf } from "./remix-branches.js";
import { novelSkillService } from "./novel-source-service.js";

/** 自动生成的标记：带这个头的文件可以重写；没有的是作者/仿写导入写的，不碰。 */
export const SOURCE_STYLE_GUIDE_MARKER = "<!-- skoob:source-style-guide -->";
/** 例证段与终局卡的自动标记，语义同上。 */
export const STYLE_EXAMPLES_MARKER = "<!-- skoob:source-style-examples -->";
export const SOURCE_FINALE_MARKER = "<!-- skoob:source-finale -->";

const STYLE_LABELS: Record<string, string> = {
  perspective: "视角",
  narrativeDistance: "叙事距离",
  proseRhythm: "行文节奏",
  dialoguePattern: "对话方式",
  suspensePattern: "悬念方式",
  dialogueDensity: "对话密度",
};

/* ── 继承范围（inheritScope）：母本对一本新书「给多少」的档位 ──
 *
 * 与五模式（续作/同人/魔改/融合/原创）正交：确认卡上用户可改，不选按模式推导。
 *   full       全盘继承——文风指南+例证、终局卡（续作/同人）、角色分身、境界天梯全给；
 *   style-only 只借写法——文风指南+例证照给，角色/境界/终局一概不挂，
 *              母本素材仅作写法与结构参考，人物设定事件不得作为本书事实；
 *   none       不借——三件全跳，等同纯原创。
 */
export type InheritScope = "full" | "style-only" | "none";

export function normalizeInheritScope(value: unknown): InheritScope | null {
  return value === "full" || value === "style-only" || value === "none" ? value : null;
}

/** 档位缺省：选了母本且模式是续作/同人/魔改/融合 → 全盘；选了母本没选模式 → 只借写法；无母本 → 不借。 */
export function defaultInheritScope(templateIds: readonly string[]): InheritScope {
  if (!templateIds.some(id => id.startsWith("novel-source-"))) return "none";
  const mode = remixModeOf(templateIds);
  return mode && mode !== "fresh" ? "full" : "style-only";
}

/** 单个挂载件的落地回执：written=本次写了；skipped=已合适无需写；absent=想给没给成；off=档位不要。 */
export interface MountStatus {
  readonly status: "written" | "skipped" | "absent" | "off";
  readonly reason?: string;
}

export interface SourceInheritanceReport {
  readonly scope: InheritScope;
  readonly styleGuide: MountStatus;
  readonly examples: MountStatus;
  readonly finale: MountStatus;
}

/** 档位 → 各挂载点开关。角色分身与境界天梯是「全盘」才有的骨架级继承；终局卡只认续作/同人。 */
export function inheritanceMounts(scope: InheritScope, templateIds: readonly string[]): {
  readonly styleGuide: boolean;
  readonly finale: boolean;
  readonly cast: boolean;
  readonly realmLadder: boolean;
} {
  const mode = remixModeOf(templateIds);
  if (scope === "none") return { styleGuide: false, finale: false, cast: false, realmLadder: false };
  if (scope === "style-only") return { styleGuide: true, finale: false, cast: false, realmLadder: false };
  return { styleGuide: true, finale: mode === "sequel" || mode === "fanfic", cast: true, realmLadder: true };
}

export interface NovelSourceSkill {
  readonly id: string;
  readonly title: string;
  readonly graphId: string;
}

/** 按模板 id 读已发布的 novel-skill.json。读不到返回 null。 */
export async function readNovelSourceSkill(templateId: string): Promise<NovelSourceSkill | null> {
  if (!templateId.startsWith("novel-source-")) return null;
  // 全库禁 JOIN：先查资产，再按 id 查内容。
  const assets = await query<{ id: string; title: string | null }>(
    "SELECT id::text, title FROM asset WHERE type = 'skill' AND slug = $1 LIMIT 1", [templateId]);
  const asset = assets[0];
  if (!asset) return null;
  const files = await query<{ content: string }>(
    "SELECT content FROM asset_content WHERE asset_id = $1 AND path = 'novel-skill.json'", [asset.id]);
  const raw = files[0]?.content;
  if (!raw) return null;
  // Skill 只是入口：只取身份与图谱链接，写法本身按链接去图谱读。
  const parsed = JSON.parse(raw) as { name?: string; graphId?: string; sourceBookId?: string };
  const graphId = parsed.graphId ?? parsed.sourceBookId;
  if (!graphId) return null;
  return {
    id: templateId,
    title: (asset.title ?? parsed.name ?? graphId).replace(/\s*Skill$/u, ""),
    graphId,
  };
}

export interface SourceWritingProfile {
  readonly title: string;
  readonly style: Record<string, unknown>;
  readonly opening?: { readonly approach?: string; readonly observations: string[]; readonly cautions: string[] };
  /** 维度 → [标签, 章数]，按章数降序。 */
  readonly distributions: Record<string, Array<[string, number]>>;
}

const toNum = (v: unknown): number => typeof v === "number" ? v : Number((v as { toNumber?: () => number })?.toNumber?.() ?? v ?? 0);

/** 从图谱读书级风格、开篇报告与聚合分布；不把原文句子装进写作上下文。 */
export async function readSourceWritingProfile(graph: AuditGraphPort, skill: NovelSourceSkill): Promise<SourceWritingProfile> {
  const params = { graphId: skill.graphId };
  const [factRows, openingRows, distRows] = await Promise.all([
    graph.executeRead<Record<string, unknown>>(GRAPH_BOOK_FACTS_CYPHER, params),
    graph.executeRead<{ report: string | null }>(
      `MATCH (g:Graph {graph_id:$graphId})-[:HAS_GOLDEN_THREE]->(t:GoldenThree) RETURN t.report AS report LIMIT 1`, params),
    graph.executeRead<{ d: string; l: string; n: unknown }>(
      `MATCH (g:Graph {graph_id:$graphId})-[:HAS_WRITING_OBSERVATION]->(o:WritingObservation)
       WHERE o.dimension IN ['hook','climax','rhythm'] AND coalesce(o.label,'') <> ''
       RETURN o.dimension AS d, coalesce(o.label_zh, o.label) AS l, count(*) AS n ORDER BY n DESC LIMIT 60`, params),
  ]);
  let opening: SourceWritingProfile["opening"];
  const rawReport = openingRows[0]?.report;
  if (rawReport) {
    try {
      const report = JSON.parse(rawReport) as Record<string, unknown> & { openingApproach?: string; cautions?: string[];
        observations?: Array<{ dimension?: string; finding?: string; chapter?: number | null }> };
      const observations = report.observations?.length ? report.observations
        : legacyOpeningObservations(report, { includeSourceQuotes: false });
      opening = {
        ...(report.openingApproach ? { approach: report.openingApproach } : {}),
        observations: observations.filter(o => o.finding)
          .map(o => `${o.dimension ?? "开篇"}${o.chapter ? `（第 ${o.chapter} 章）` : ""}：${o.finding}`),
        cautions: report.cautions ?? [],
      };
    } catch {
      // 报告坏了就当没有这份资产，写法指南照样生成其余部分。
    }
  }
  const distributions: Record<string, Array<[string, number]>> = {};
  for (const row of distRows) {
    if (!row.l || row.l === "无" || row.l === "none") continue;
    (distributions[row.d] ??= []).push([row.l, toNum(row.n)]);
  }
  const style = factRows[0] ? styleFromGraphFacts(factRows[0]) : {};
  return { title: skill.title, style, ...(opening ? { opening } : {}), distributions };
}

const DIMENSION_LABELS: Record<string, string> = { hook: "章末钩子", climax: "爽点量级", rhythm: "节奏位置" };

/** 渲染成 style_guide.md。没有的东西不占位。档位决定免责线的口径。 */
export function renderSourceStyleGuide(profiles: ReadonlyArray<SourceWritingProfile>, scope: InheritScope = "full"): string {
  const out: string[] = [
    SOURCE_STYLE_GUIDE_MARKER,
    `# 文风指南（参考母本：${profiles.map(p => `《${p.title}》`).join("、")}）`,
    "",
    "> 由拆书结果自动生成。**只学写法**——句子怎么干活、钩子怎么下、节奏怎么排；",
    ...(scope === "style-only"
      ? ["> 继承范围＝只借写法：母本的人物、设定、情节、原句一律不得作为本书事实或搬进正文。",
          "> 本书世界观与大纲按原创展开，本文件只约束「怎么写」，不约束「写什么」。"]
      : ["> 正文不复述母本原句；母本的世界观与人物按意图卡保留清单处理，未列入改造项的维持母本依据。"]),
  ];
  for (const p of profiles) {
    if (profiles.length > 1) out.push("", `## 《${p.title}》`);
    // 去重：图谱映射里 dialoguePattern 与 dialogueDensity 可能同值（开卷师口径回落），
    // 渲染成两行不同标签只会稀释写法信号——同文本只保留第一条。
    const seenStyleTexts = new Set<string>();
    const styleLines = Object.entries(p.style)
      .filter(([, v]) => typeof v === "string" && v.trim())
      .map(([k, v]) => {
        // 悬念方式会被开篇钩子的整段描述撑爆；开篇打法段已有全文，这里只留一句。
        const text = k === "suspensePattern" ? `${String(v).trim().split("\n")[0]}……（详见开篇打法）`
          : String(v).trim();
        return { key: k, text };
      })
      .filter(({ text }) => {
        const normalized = text.replace(/\s+/gu, "");
        if (seenStyleTexts.has(normalized)) return false;
        seenStyleTexts.add(normalized);
        return true;
      })
      .map(({ key, text }) => `- ${STYLE_LABELS[key] ?? key}：${text}`);
    if (styleLines.length) out.push("", "### 叙事写法", ...styleLines);
    if (p.opening && (p.opening.approach || p.opening.observations.length)) {
      out.push("", "### 开篇打法（前三章参考）");
      if (p.opening.approach) out.push(`- 总体：${p.opening.approach}`);
      out.push(...p.opening.observations.map(o => `- ${o}`));
      if (p.opening.cautions.length) out.push(`- 照搬注意：${p.opening.cautions.join("；")}`);
    }
    const dists = Object.entries(p.distributions).filter(([, rows]) => rows.length);
    if (dists.length) {
      out.push("", "### 章节写法分布（母本全书统计）");
      for (const [d, rows] of dists) {
        out.push(`- ${DIMENSION_LABELS[d] ?? d}：${rows.slice(0, 6).map(([l, n]) => `${l}×${n}`).join("、")}`);
      }
    }
  }
  return `${out.join("\n")}\n`;
}

export interface EnsureSourceStyleGuideDeps {
  /** 项目根（绝对路径）：门面按 <root>/books/<id>/… 认书域。 */
  readonly projectRoot: string;
  readonly graph: AuditGraphPort | null;
  readonly readSkill?: typeof readNovelSourceSkill;
  /** 恢复已确认的创作成果时，只在文件缺失时补写，不覆盖任何已存在文件。 */
  readonly preserveExisting?: boolean;
  /** 书配置里存的档位（确认卡写入）；缺省按模式推导。 */
  readonly explicitScope?: unknown;
  /** 显式选中的风格资产（书配置 styleAssetIds 解析后的内容）。用户点名要的，不受母本档位闸控。 */
  readonly styleAssets?: ReadonlyArray<{ readonly slug: string; readonly title: string; readonly body: string; readonly examples?: string }>;
}

const AUTO_FILE_PLACEHOLDERS = new Set(["", "(文件尚未创建)"]);

/** 自动生成文件通用的「能不能动它」判定：空/占位可写；带自动标记可重写；作者手写的不碰。 */
function autoFileState(existing: string, marker: string): "blank" | "auto" | "authored" {
  const text = existing.trim();
  if (AUTO_FILE_PLACEHOLDERS.has(text)) return "blank";
  return text.startsWith(marker) ? "auto" : "authored";
}

/** 二级挂载件（例证/终局卡）的上限：渐进式加载铁律——超限截断，不把全文硬塞进上下文。 */
const MOUNTED_DOC_MAX_CHARS = 6_000;
const EXAMPLE_CHARS = 320;

/** 风格资产段：显式选中的文风指南，接在母本指南之后（或无母本时单独成文）。 */
function renderStyleAssetSections(styleAssets: ReadonlyArray<{ slug: string; title: string; body: string }>): string[] {
  const out: string[] = [];
  for (const asset of styleAssets) {
    out.push("", `## 风格资产：《${asset.title}》`, "", asset.body);
  }
  return out;
}

/**
 * 为书写 style_guide.md：母本写法 + 显式选中的风格资产。
 *
 * 已有的非自动生成文件（作者写的、仿写导入的）不覆盖；自动生成的每次重写，
 * 母本重拆之后新书能跟上。图谱读不到时不写空壳指南——空壳等于骗人，如实报 absent。
 */
export async function ensureSourceStyleGuide(
  bookId: string,
  templateIds: ReadonlyArray<string>,
  deps: EnsureSourceStyleGuideDeps,
): Promise<MountStatus> {
  const sourceIds = templateIds.filter(id => id.startsWith("novel-source-"));
  const styleAssets = deps.styleAssets ?? [];
  if (sourceIds.length === 0 && styleAssets.length === 0) return { status: "off", reason: "未选母本或风格资产" };
  const storyDir = join(deps.projectRoot, "books", bookId, "story");
  const path = join(storyDir, "style_guide.md");
  const existing = await bookFs.readFile(path, "utf-8").catch(() => "");
  const state = autoFileState(existing, SOURCE_STYLE_GUIDE_MARKER);
  if (state === "authored") return { status: "skipped", reason: "作者手写的指南，不覆盖" };
  if (deps.preserveExisting && state === "auto") return { status: "skipped", reason: "已存在，保留现有指南" };
  const readSkill = deps.readSkill ?? readNovelSourceSkill;
  const profiles: SourceWritingProfile[] = [];
  if (sourceIds.length > 0) {
    if (!deps.graph) return { status: "absent", reason: "图谱查询端不可用，读不到母本写法" };
    for (const id of sourceIds) {
      const skill = await readSkill(id);
      if (!skill) continue;
      profiles.push(await readSourceWritingProfile(deps.graph, skill));
    }
    if (profiles.length === 0) return { status: "absent", reason: "母本 Skill 未发布或写法读取失败" };
  }
  const scope = normalizeInheritScope(deps.explicitScope) ?? defaultInheritScope(templateIds);
  const parts: string[] = [];
  if (profiles.length) parts.push(renderSourceStyleGuide(profiles, scope));
  else parts.push(SOURCE_STYLE_GUIDE_MARKER, "# 文风指南", "", "> 本书选用的风格资产指南。只学写法——句子怎么干活、节奏怎么排；", "> 不复述原句，人物、设定、情节不作为本书事实。");
  parts.push(...renderStyleAssetSections(styleAssets));
  const content = parts.join("\n");
  if (content === existing) return { status: "skipped", reason: "内容无变化" };
  await bookFs.mkdir(storyDir, { recursive: true });
  await bookFs.writeFile(path, content, "utf-8");
  return { status: "written" };
}

/* ── 表达例证：母本原文的三段表达样本（对话/叙事/章尾钩子），二级挂载件 ── */

async function readChapterCount(graph: AuditGraphPort, graphId: string): Promise<number> {
  const rows = await graph.executeRead<{ n: unknown }>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter) RETURN count(c) AS n`, { graphId });
  return toNum(rows[0]?.n);
}

/** 取一段原文表达样本。offsetRatio 为数字取章节按比例处，"end" 取章尾（钩子所在）。 */
async function readProseSample(skillId: string, chapter: number, offsetRatio: number | "end"): Promise<string | null> {
  try {
    const service = novelSkillService();
    const probe = await service.readEvidence({ skillId, nodeId: `chapter-${chapter}`, offset: 0, maxCharacters: 1 });
    if (!probe || probe.found === false) return null;
    const total = probe.totalCharacters;
    if (!total || total < 200) return null;
    const offset = offsetRatio === "end" ? Math.max(0, total - EXAMPLE_CHARS) : Math.floor(total * offsetRatio);
    const page = await service.readEvidence({ skillId, nodeId: `chapter-${chapter}`, offset, maxCharacters: EXAMPLE_CHARS });
    if (!page || page.found === false || !page.text.trim()) return null;
    // 例证只留散文形态：剥掉样例里的标题行与多余空行。
    return page.text.replace(/^#{1,6}\s.*$/gmu, "").replace(/\n{2,}/gu, "\n").trim() || null;
  } catch {
    return null;
  }
}

const blockquote = (text: string) => text.split("\n").map(line => `> ${line}`).join("\n");

export async function renderExampleSection(skillId: string, skill: NovelSourceSkill, graph: AuditGraphPort | null): Promise<string> {
  if (!graph) return "";
  const total = await readChapterCount(graph, skill.graphId).catch(() => 0);
  if (total < 1) return "";
  const mid = Math.min(total, Math.max(2, Math.round(total / 2)));
  const late = Math.min(total, Math.max(mid + 1, Math.round(total * 0.9)));
  const [dialogue, action, hook] = await Promise.all([
    readProseSample(skillId, 1, 0.35),
    readProseSample(skillId, mid, 0.5),
    readProseSample(skillId, late, "end"),
  ]);
  return [
    dialogue ? `### 对话推进样本（第 1 章中段）\n${blockquote(dialogue)}` : "",
    action ? `### 叙事推进样本（第 ${mid} 章中段）\n${blockquote(action)}` : "",
    hook ? `### 章尾钩子样本（第 ${late} 章结尾）\n${blockquote(hook)}` : "",
  ].filter(Boolean).join("\n\n");
}

async function writeStyleExamples(storyDir: string, templateIds: ReadonlyArray<string>, deps: EnsureSourceStyleGuideDeps): Promise<MountStatus> {
  const sourceIds = templateIds.filter(id => id.startsWith("novel-source-"));
  const styleAssets = deps.styleAssets ?? [];
  if (sourceIds.length === 0 && styleAssets.length === 0) return { status: "off", reason: "未选母本或风格资产" };
  const path = join(storyDir, "style_guide.examples.md");
  const existing = await bookFs.readFile(path, "utf-8").catch(() => "");
  const state = autoFileState(existing, STYLE_EXAMPLES_MARKER);
  if (state === "authored") return { status: "skipped", reason: "非自动生成的例证文件，不覆盖" };
  if (deps.preserveExisting && state === "auto") return { status: "skipped", reason: "已存在，保留" };
  const readSkill = deps.readSkill ?? readNovelSourceSkill;
  const sections: string[] = [];
  for (const id of sourceIds) {
    const skill = await readSkill(id);
    if (!skill) continue;
    const section = await renderExampleSection(id, skill, deps.graph);
    if (section) sections.push(section);
  }
  for (const asset of styleAssets) {
    if (asset.examples?.trim()) sections.push(`### 《${asset.title}》表达例证\n${asset.examples.trim()}`);
  }
  if (!sections.length) {
    return sourceIds.length > 0
      ? { status: "absent", reason: "母本原文不可读（未入库或章节索引缺失）" }
      : { status: "off", reason: "所选风格资产不带表达例证（蒸馏产物只含风格分析）" };
  }
  let doc = [
    STYLE_EXAMPLES_MARKER,
    "# 表达例证",
    "",
    "> 只示范「句子怎么干活」：对话怎么推、动作怎么压、章尾钩子怎么下。",
    "> 例证不是事实来源：人物、设定、情节与原句一律不得搬进本书。",
    "",
    sections.join("\n\n"),
    "",
  ].join("\n");
  if (doc.length > MOUNTED_DOC_MAX_CHARS) doc = `${doc.slice(0, MOUNTED_DOC_MAX_CHARS)}\n\n（超出挂载上限，已截断。）\n`;
  if (doc === existing) return { status: "skipped", reason: "内容无变化" };
  await bookFs.mkdir(storyDir, { recursive: true });
  await bookFs.writeFile(path, doc, "utf-8");
  return { status: "written" };
}

/* ── 母本终局状态卡：续作/同人的承接基准（分歧点之前的正史事实） ── */

async function renderFinaleSection(graph: AuditGraphPort, skill: NovelSourceSkill): Promise<string> {
  const params = { graphId: skill.graphId };
  const [outlineRows, countRows, majorRows] = await Promise.all([
    graph.executeRead<{ kind: string; title: string; summary: string }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_OUTLINE]->(o:Outline) WHERE coalesce(o.current,true)
       RETURN coalesce(o.kind,'') AS kind, coalesce(o.title,'') AS title, coalesce(o.summary,'') AS summary
       ORDER BY coalesce(o.position,0) DESC LIMIT 3`, params),
    graph.executeRead<{ n: unknown }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter) RETURN count(c) AS n`, params),
    graph.executeRead<{ name: string; type: string; persona: string }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity) WHERE e.tier = 'major'
       RETURN e.name AS name, coalesce(e.agent_type, e.agentType, e.type, '') AS type,
              coalesce(e.persona,'') AS persona
       ORDER BY coalesce(e.plot_weight,0) DESC LIMIT 10`, params),
  ]);
  const total = toNum(countRows[0]?.n);
  const tailNumbers = [total, total - 1, total - 2].filter(n => n >= 1);
  const chapterRows = tailNumbers.length
    ? await graph.executeRead<{ number: unknown; title: string; summary: string }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter) WHERE c.number IN $numbers
       RETURN c.number AS number, coalesce(c.title,'') AS title, coalesce(c.summary,'') AS summary`,
      { graphId: skill.graphId, numbers: tailNumbers })
    : [];
  const lines: string[] = [`## 《${skill.title}》`];
  const outlines = outlineRows
    .filter(o => o.title || o.summary)
    .map(o => `- ${o.kind ? `${o.kind}·` : ""}${o.title || "未命名"}${o.summary ? `：${o.summary}` : ""}`);
  if (outlines.length) lines.push("", "### 终局走向（逆向大纲尾部）", ...outlines);
  const chapters = [...chapterRows]
    .sort((a, b) => toNum(b.number) - toNum(a.number))
    .filter(c => c.title || c.summary)
    .map(c => `- 第${toNum(c.number)}章 ${c.title || ""}${c.summary ? `：${c.summary}` : ""}`);
  if (chapters.length) lines.push("", "### 终局章节速览", ...chapters);
  const majors = majorRows.filter(m => m.name).map(m => `${m.name}${m.type ? `（${m.type}）` : ""}${m.persona ? `：${m.persona}` : ""}`);
  if (majors.length) lines.push("", "### 主要角色名录（终局时点在册）", ...majors.map(m => `- ${m}`));
  return lines.length > 1 ? lines.join("\n") : "";
}

async function writeSourceFinale(storyDir: string, templateIds: ReadonlyArray<string>, deps: EnsureSourceStyleGuideDeps): Promise<MountStatus> {
  const mode = remixModeOf(templateIds);
  if (mode !== "sequel" && mode !== "fanfic") return { status: "off", reason: "仅续作/同人挂终局卡" };
  if (!deps.graph) return { status: "absent", reason: "图谱查询端不可用" };
  const path = join(storyDir, "source_finale.md");
  const existing = await bookFs.readFile(path, "utf-8").catch(() => "");
  const state = autoFileState(existing, SOURCE_FINALE_MARKER);
  if (state === "authored") return { status: "skipped", reason: "非自动生成的终局卡，不覆盖" };
  if (deps.preserveExisting && state === "auto") return { status: "skipped", reason: "已存在，保留" };
  const readSkill = deps.readSkill ?? readNovelSourceSkill;
  const sections: string[] = [];
  for (const id of templateIds.filter(sourceId => sourceId.startsWith("novel-source-"))) {
    const skill = await readSkill(id);
    if (!skill) continue;
    const section = await renderFinaleSection(deps.graph, skill).catch(() => "");
    if (section) sections.push(section);
  }
  if (!sections.length) return { status: "absent", reason: "母本终局数据读取失败" };
  let doc = [
    SOURCE_FINALE_MARKER,
    "# 母本终局状态卡",
    "",
    "> 续作/同人承接基准：分歧点之前，以下是正史事实——世界观与大纲步骤先结算它们再立新主线；",
    "> 正文用自己的话写，不复述母本原句，也不把支线冒充正史。",
    "",
    sections.join("\n\n"),
    "",
  ].join("\n");
  if (doc.length > MOUNTED_DOC_MAX_CHARS) doc = `${doc.slice(0, MOUNTED_DOC_MAX_CHARS)}\n\n（超出挂载上限，已截断。）\n`;
  if (doc === existing) return { status: "skipped", reason: "内容无变化" };
  await bookFs.mkdir(storyDir, { recursive: true });
  await bookFs.writeFile(path, doc, "utf-8");
  return { status: "written" };
}

/**
 * 二创继承的唯一挂载入口——建书各入口都走这里。
 *
 * 三个挂载件（文风指南 / 表达例证 / 终局卡）彼此独立成败：一个失败不拖垮另外两个，
 * 也绝不拦建书；全部结果如实进回执，调用方落 book 配置，前端据此透出与重试。
 */
export async function mountSourceInheritance(
  bookId: string,
  templateIds: ReadonlyArray<string>,
  deps: EnsureSourceStyleGuideDeps,
): Promise<SourceInheritanceReport> {
  const scope = normalizeInheritScope(deps.explicitScope) ?? defaultInheritScope(templateIds);
  const hasStyles = (deps.styleAssets ?? []).length > 0;
  const run = async (task: () => Promise<MountStatus>): Promise<MountStatus> => {
    try {
      return await task();
    } catch (error) {
      return { status: "absent", reason: error instanceof Error ? error.message : String(error) };
    }
  };
  const storyDir = join(deps.projectRoot, "books", bookId, "story");
  // 档位只闸母本继承；风格资产是用户显式选中的，选中即挂（「不借」档清空选择才是关）。
  const styleGuide = scope === "none" && !hasStyles
    ? { status: "off" as const, reason: "档位＝不借" }
    : await run(() => ensureSourceStyleGuide(bookId, templateIds, deps));
  const examples = scope === "none" && !hasStyles
    ? { status: "off" as const, reason: "档位＝不借" }
    : await run(() => writeStyleExamples(storyDir, templateIds, deps));
  const finale = scope === "full"
    ? await run(() => writeSourceFinale(storyDir, templateIds, deps))
    : { status: "off" as const, reason: "仅续作/同人的全盘档挂终局卡" };
  return { scope, styleGuide, examples, finale };
}
