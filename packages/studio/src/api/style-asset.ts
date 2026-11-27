/**
 * 风格资产：把「写法」做成可独立复用的技能资产（asset type='skill', subtype='style'）。
 *
 * 原先文风画像只挂在母本图谱的 Graph.style 上，二创只能从母本图直读——
 * 风格钉死在书上，没有跨书复用、单独流通的通道。这里把它升为一等资产：
 *   · 拆书收口自动生成（generateDeconstructionStyleAsset）：图谱画像+例证 → SKILL.md；
 *   · 任意文本蒸馏（distillStyleAsset）：上传文段 → 风格分析师提示词 → 同款 SKILL.md。
 * 产物与普通技能同构（订阅/版本/市场/挂载全复用既有基建），可被任何书选中挂载。
 */
import { createHash } from "node:crypto";
import { upsertCapability, subscribeCapability, query } from "@skoob/core/db";
import { readSourceRow } from "@skoob/core/db";
import { chatCompletion } from "@skoob/core";
import { findPublishedSkillId } from "./deconstruction-record.js";
import {
  readSourceWritingProfile,
  renderExampleSection,
  type NovelSourceSkill,
} from "./source-style-guide.js";
import type { AuditGraphPort } from "./deconstruction-audit.js";

export const STYLE_ASSET_SUBTYPE = "style";
/** 风格资产的 slug 前缀；书配置里的 styleAssetIds 用的是资产 slug。 */
export const STYLE_ASSET_PREFIX = "style-";

export function isStyleAssetId(id: string): boolean {
  return id.startsWith(STYLE_ASSET_PREFIX);
}

/* ── SKILL.md 装配 ── */

export interface StyleSkillFiles {
  readonly files: ReadonlyArray<{ path: string; content: string }>;
  readonly summary: string;
}

function frontmatter(fields: Record<string, string>): string {
  return `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${v.replace(/\n/g, " ").trim()}`).join("\n")}\n---`;
}

function firstSentences(text: string, max: number): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/** 拆书画像 → SKILL.md + references/examples.md。画像空就返回 null（如实缺席，不写空壳）。 */
export async function renderDeconstructionStyleSkill(input: {
  readonly graph: AuditGraphPort;
  readonly root: string;
  readonly slug: string;
  readonly title: string;
}): Promise<StyleSkillFiles | null> {
  const skill: NovelSourceSkill = { id: input.slug, title: input.title, graphId: input.slug };
  const profile = await readSourceWritingProfile(input.graph, skill);
  const hasStyle = Object.values(profile.style).some(v => typeof v === "string" && v.trim());
  const hasOpening = profile.opening && (profile.opening.approach || profile.opening.observations.length);
  if (!hasStyle && !hasOpening) return null;
  const publishedId = await findPublishedSkillId(input.root, input.slug).catch(() => null);
  const exampleSection = publishedId
    ? await renderExampleSection(publishedId, skill, input.graph).catch(() => "")
    : "";

  const out: string[] = [
    frontmatter({
      name: `${input.title} 文风`,
      description: firstSentences(
        `${input.title} 的写作风格画像：${Object.entries(profile.style)
          .filter(([, v]) => typeof v === "string" && v.trim())
          .map(([k, v]) => `${{ perspective: "视角", narrativeDistance: "叙事距离", proseRhythm: "行文节奏", dialoguePattern: "对话方式", suspensePattern: "悬念方式" }[k] ?? k}=${String(v).trim().slice(0, 40)}`)
          .join("；")}`,
        400,
      ),
      whenToUse: "写作时挂载：让正文学习这套叙事视角、节奏与对话写法。只学写法，不搬人物与情节。",
    }),
    "",
    `# 文风指南：《${input.title}》`,
    "",
    "> 由拆书结果自动生成。只学写法——句子怎么干活、钩子怎么下、节奏怎么排；",
    "> 不复述原句，人物、设定、情节不作为任何书的事实。",
  ];
  const STYLE_LABELS: Record<string, string> = {
    perspective: "视角", narrativeDistance: "叙事距离", proseRhythm: "行文节奏",
    dialoguePattern: "对话方式", suspensePattern: "悬念方式", dialogueDensity: "对话密度",
  };
  const styleLines = Object.entries(profile.style)
    .filter(([, v]) => typeof v === "string" && v.trim())
    .map(([k, v]) => `- ${STYLE_LABELS[k] ?? k}：${String(v).trim()}`);
  if (styleLines.length) out.push("", "## 叙事写法", ...styleLines);
  if (profile.opening && (profile.opening.approach || profile.opening.observations.length)) {
    out.push("", "## 开篇打法（前三章参考）");
    if (profile.opening.approach) out.push(`- 总体：${profile.opening.approach}`);
    out.push(...profile.opening.observations.map(o => `- ${o}`));
    if (profile.opening.cautions.length) out.push(`- 照搬注意：${profile.opening.cautions.join("；")}`);
  }
  const DIMENSION_LABELS: Record<string, string> = { hook: "章末钩子", climax: "爽点量级", rhythm: "节奏位置" };
  const dists = Object.entries(profile.distributions).filter(([, rows]) => rows.length);
  if (dists.length) {
    out.push("", "## 章节写法分布（全书统计）");
    for (const [d, rows] of dists) out.push(`- ${DIMENSION_LABELS[d] ?? d}：${rows.slice(0, 6).map(([l, n]) => `${l}×${n}`).join("、")}`);
  }
  const files: Array<{ path: string; content: string }> = [{ path: "SKILL.md", content: `${out.join("\n")}\n` }];
  if (exampleSection) files.push({ path: "references/examples.md", content: `${exampleSection}\n` });
  /*
   * 简介写这个风格本身是什么（悬疑诡秘/轻松搞笑、视角与节奏怎么写），
   * 从图谱画像的各维度取首个短语拼成；不写「画像/分布」这类栏目说明——
   * 用户在列表里要看的是风格长什么样，不是资产结构。
   */
  const firstPhrase = (value: unknown) => typeof value === "string"
    ? value.trim().split(/[，。；;、\n]/)[0]!.slice(0, 12) : "";
  const flavor = [
    firstPhrase(profile.style.perspective),
    firstPhrase(profile.style.proseRhythm),
    firstPhrase(profile.style.dialoguePattern),
    ...(profile.opening?.approach ? [firstPhrase(profile.opening.approach)] : []),
  ].filter(Boolean);
  const summary = flavor.length
    ? firstSentences(`${flavor.join(" · ")}——学自《${input.title}》的写法`, 80)
    : firstSentences(`《${input.title}》的文风画像`, 60);
  return { files, summary };
}

/** 拆书收口：生成（或母本重拆后更新）风格资产。属主=拆书发起人；平台预置书无属主则公开。 */
export async function generateDeconstructionStyleAsset(input: {
  readonly graph: AuditGraphPort;
  readonly root: string;
  readonly slug: string;
  readonly title: string;
  readonly sourceId?: string;
}): Promise<{ assetId: string | null; slug: string; skipped?: string }> {
  const slug = `${STYLE_ASSET_PREFIX}${input.slug}`;
  const rendered = await renderDeconstructionStyleSkill(input);
  if (!rendered) return { assetId: null, slug, skipped: "图谱无文风画像（开卷师/长篇资产未产出）" };
  const owner = input.sourceId ? (await readSourceRow(input.sourceId).catch(() => null))?.ownerUserId ?? null : null;
  const assetId = await upsertCapability({
    type: "skill",
    id: slug,
    title: `《${input.title}》文风`,
    summary: rendered.summary,
    subtype: STYLE_ASSET_SUBTYPE,
    catalogGroup: "writing-craft",
    creationDomains: ["novel"],
    outputModalities: ["text"],
    source: "user",
    creatorUserId: owner,
    visibility: owner ? "private" : "public",
    files: rendered.files,
  });
  if (assetId && owner) await subscribeCapability({ userId: owner, assetId, source: "user" }).catch(() => undefined);
  return { assetId, slug };
}

/* ── 任意文本蒸馏 ── */

/** 采样：开头/中段/结尾各一段，够看清风格又不把全文塞进提示词。 */
const SAMPLE_CHARS = 2_400;
const SAMPLE_COUNT = 3;

export function pickStyleSamples(text: string): string[] {
  const flat = text.replace(/\r\n/g, "\n").trim();
  if (flat.length <= SAMPLE_CHARS * SAMPLE_COUNT) return [flat];
  const third = Math.floor(flat.length / 3);
  return [0, third, flat.length - SAMPLE_CHARS].map(offset => flat.slice(offset, offset + SAMPLE_CHARS));
}

/** 风格分析师提示词：固定骨架 + 防复述禁令。 */
function styleAnalystPrompt(samples: readonly string[], note?: string, correction?: string): string {
  return [
    "你是文学风格分析师。你的唯一任务是从下面的小说文本样本中提炼写作风格，输出一份风格指南。",
    "",
    "## 严格禁止",
    "- 禁止复述、转写、引用或输出原文内容本身（包括样本的开头、中间、结尾的任何段落）。",
    "- 你输出的每一句话都必须是对原文风格的分析，而不是原文本身。",
    "- 写作示例一栏只允许你按该风格自拟的例句，禁止照抄样本原句。",
    "",
    "## 输出格式",
    "直接输出以下 Markdown 结构，不要有任何开场白、解释或多余内容：",
    "## 风格概述",
    "[2-3句话描述整体风格]",
    "## 核心特点",
    "- 叙事视角：[说明]",
    "- 语言风格：[说明]",
    "- 对话特点：[说明]",
    "- 描写手法：[说明]",
    "## 特色表达",
    "列举5-10个特色词汇或表达方式（只列词与短语，不引原句）",
    "## 写作示例",
    "### 推荐写法",
    "[1-2个按此风格自拟的简短示例]",
    "### 避免写法",
    "[1-2个违背此风格的简短示例]",
    "## 注意事项",
    "[2-3条关键要点]",
    ...(note ? ["", `补充要求（用户填写，必须遵守）：${note}`] : []),
    ...(correction ? ["", `你上一次的输出不符合要求：${correction}。请重新输出完整的风格指南。`] : []),
    "",
    "## 文本样本（供分析用，禁止复制）",
    ...samples.map((sample, i) => `### 样本${i + 1}\n${sample}`),
  ].join("\n");
}

/** 复述检测：输出里出现与输入样本连续重合 ≥30 字的片段即判定复述（短于它的合法短语不误伤）。 */
const RECITATION_WINDOW = 30;

export function detectRecitation(output: string, samples: readonly string[]): string | null {
  const flat = output.replace(/\s+/gu, "");
  if (flat.length < RECITATION_WINDOW) return null;
  for (let i = 0; i + RECITATION_WINDOW <= flat.length; i += 1) {
    const window = flat.slice(i, i + RECITATION_WINDOW);
    for (const sample of samples) {
      if (sample.replace(/\s+/gu, "").includes(window)) return window.slice(0, 40);
    }
  }
  return null;
}

function hasGuideSkeleton(output: string): boolean {
  return output.includes("风格概述") && output.includes("核心特点");
}

function slugifyStyleName(name: string): string {
  const kebab = name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  return kebab || "style";
}

export type DistillResult =
  | { ok: true; assetId: string; slug: string; retries: number }
  | { ok: false; error: "LLM_NOT_CONFIGURED" | "RECITATION"; message: string };

/**
 * 蒸馏：样本 → 风格分析师 → 防复述校验（失败注入纠偏重试一次，再失败透出换模型）→ 风格资产。
 * 不做无限重试：模型反复复述原文时如实返回，让用户换模型再试。
 */
export async function distillStyleAsset(input: {
  readonly userId: string;
  /** 可空：不指定时用风格概述的首句自动命名（输入框蒸馏不逼用户先起名）。 */
  readonly name: string;
  readonly text: string;
  readonly note?: string;
  readonly client: Parameters<typeof chatCompletion>[0];
  readonly model: string;
}): Promise<DistillResult> {
  const samples = pickStyleSamples(input.text);
  const messages: Array<{ role: "user"; content: string }> = [{ role: "user", content: styleAnalystPrompt(samples, input.note) }];
  let guide = "";
  let retries = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await chatCompletion(input.client, input.model, messages);
    guide = response.content.trim();
    if (hasGuideSkeleton(guide)) {
      const recited = detectRecitation(guide, samples);
      if (!recited) break;
      retries += 1;
      messages.push({ role: "user", content: styleAnalystPrompt(samples, input.note, `你直接复述或转写了原文（重合片段：“${recited}…”），而没有进行风格分析`) });
      continue;
    }
    retries += 1;
    messages.push({ role: "user", content: styleAnalystPrompt(samples, input.note, "输出缺少「风格概述/核心特点」结构，或包含了开场白与解释") });
  }
  if (!hasGuideSkeleton(guide)) {
    return { ok: false, error: "RECITATION", message: "模型多次未按要求生成风格指南（可能复述了原文），请重试或更换模型。" };
  }
  const recited = detectRecitation(guide, samples);
  if (recited) {
    return { ok: false, error: "RECITATION", message: "模型多次复述了原文而不是分析风格，请重试或更换模型。" };
  }

  const overview = /^## 风格概述\s*\n+([\s\S]*?)(?=\n## |$)/mu.exec(guide)?.[1]?.trim() ?? "";
  const autoName = overview.split(/[。！？；;，,\n]/)[0]!.slice(0, 20).trim() || "蒸馏风格";
  const name = input.name.trim() || autoName;
  const slug = `${STYLE_ASSET_PREFIX}${slugifyStyleName(name)}-${createHash("sha256").update(name + input.userId).digest("hex").slice(0, 6)}`;
  const body = [
    frontmatter({
      name,
      description: firstSentences(overview || `${name} 的写作风格指南（蒸馏生成）。`, 400),
      whenToUse: "写作时挂载：让正文学习这套叙事视角、节奏与对话写法。只学写法，不搬人物与情节。",
    }),
    "",
    `# 文风指南：${name}`,
    "",
    "> 由文本蒸馏自动生成，只含风格分析，不含原文。",
    "",
    guide,
  ].join("\n");
  const assetId = await upsertCapability({
    type: "skill",
    id: slug,
    title: name,
    summary: firstSentences(overview || `${name} 的写作风格指南（蒸馏生成）。`, 200),
    subtype: STYLE_ASSET_SUBTYPE,
    catalogGroup: "writing-craft",
    creationDomains: ["novel"],
    outputModalities: ["text"],
    source: "user",
    creatorUserId: input.userId,
    visibility: "private",
    files: [{ path: "SKILL.md", content: `${body}\n` }],
  });
  if (assetId) await subscribeCapability({ userId: input.userId, assetId, source: "user" }).catch(() => undefined);
  return assetId
    ? { ok: true, assetId, slug, retries }
    : { ok: false, error: "LLM_NOT_CONFIGURED", message: "数据库不可用，风格资产没有入库。" };
}

/* ── 消费端：按资产 slug 读风格文件（挂载用） ── */

export interface StyleAssetContent {
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly examples: string;
}

/** 剥掉 frontmatter 取正文；references/examples.md 原样。读不到（不存在/无权）返回 null。 */
export async function readStyleAssetContent(styleAssetId: string, userId: string | null): Promise<StyleAssetContent | null> {
  const assets = await query<{ id: string; title: string }>(
    `SELECT id::text, title FROM asset WHERE type='skill' AND subtype=$1 AND slug=$2
       AND (creator_user_id IS NOT DISTINCT FROM $3::text OR (visibility='public' AND review_status='approved') OR visibility='unlisted') LIMIT 1`,
    [STYLE_ASSET_SUBTYPE, styleAssetId, userId]);
  const asset = assets[0];
  if (!asset) return null;
  const files = await query<{ path: string; content: string }>(
    "SELECT path, content FROM asset_content WHERE asset_id=$1 AND path IN ('SKILL.md','references/examples.md')", [asset.id]);
  const skill = files.find(f => f.path === "SKILL.md");
  if (!skill) return null;
  const body = skill.content.replace(/^---[ \t]*\n[\s\S]*?\n---[ \t]*\n?/u, "").trim();
  return { slug: styleAssetId, title: asset.title, body, examples: files.find(f => f.path === "references/examples.md")?.content.trim() ?? "" };
}
