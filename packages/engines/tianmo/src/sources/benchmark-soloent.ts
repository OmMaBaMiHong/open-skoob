/**
 * benchmark.soloent.ai 模型写作能力评测榜采集（2026-09-28 完整版）。
 *
 * 上游是纯静态 Vite SPA：
 *   首页 /                          → 报告卡片列表（.rcard DOM）
 *   详情 /reports/{slug}/           → 完整报告，数据嵌在内联 <script> 中
 *
 * 数据提取策略：
 *   - 列表页：fetch + cheerio 解析 .rcard 卡片 DOM（期号/标签/标题/摘要/统计）
 *   - 详情页：fetch HTML → 找第 2 个内联 <script>（最大的那个，100-200KB）→
 *     正则 + 括号配平 + 字符串跳过 → 提取 MODELS / DIMS / WORKS / WORK_TEXT /
 *     COMMENTS / RECS / PATTERNS 七个 JS 对象 → Function 构造器解析
 *
 * 注意：上游 script 里混有 DOM 操作代码，直接 Function 整个跑会因为 document
 * 为空报错。我们只提取"纯数据 var 声明"片段，不执行 DOM 逻辑。
 */

export interface BenchmarkReportList {
  readonly reports: ReadonlyArray<BenchmarkReportCard>;
  readonly crawledAt: string;
}

export interface BenchmarkReportCard {
  readonly slug: string;
  readonly url: string;
  readonly period: string;
  readonly periodNumber: number;
  readonly date: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: ReadonlyArray<string>;
  readonly stats: ReadonlyArray<string>;
  readonly metrics: {
    readonly modelCount?: number;
    readonly sampleCount?: number;
    readonly ratingCount?: number;
    readonly dimensionCount?: number;
    readonly themeCount?: number;
  };
}

/** 单个模型的完整数据（从详情页内联 script 的 MODELS 数组提取）。 */
export interface BenchmarkModel {
  readonly id: string;
  readonly name: string;
  readonly short: string;
  /** 总评分（0-10）。 */
  readonly total: number;
  /** 三次独立生成的各自得分。 */
  readonly gens: ReadonlyArray<number>;
  /** 有效评分份数。 */
  readonly n: number;
  /** 五维：网文感 / 人物描写 / 细节描写 / 逻辑质量 / 去AI感。 */
  readonly web: number;
  readonly char: number;
  readonly detail: number;
  readonly logic: number;
  readonly deslop: number;
  /** 五维均值。 */
  readonly avg5: number;
  /** 极差（稳定性指标，越小越稳）。 */
  readonly range: number;
  /** 标准差。 */
  readonly sd: number;
  /** 每次输入 token 数（千）。 */
  readonly pin: number;
  /** 每次输出 token 数（千）。 */
  readonly pout: number;
  /** 单章成本（美元，固定 token 估算）。 */
  readonly cost: number;
}

/** 评分维度定义。 */
export interface BenchmarkDim {
  readonly key: string;
  readonly label: string;
  readonly max: number;
  /** true = 越低越好（已在数据层面转为质量分，统一越高越好）。 */
  readonly lower: boolean;
  readonly dec: number;
  readonly note: string;
}

/** 推荐方案：按成本敏感度 × 精修需求给 6 种组合。 */
export interface BenchmarkRec {
  readonly id: string;
  readonly title: string;
  readonly why: string;
  readonly caveat?: string;
}

export interface BenchmarkRecommendations {
  readonly low_yes?: BenchmarkRec;   // 成本不敏感 + 有人精修
  readonly low_no?: BenchmarkRec;    // 成本不敏感 + 无人精修
  readonly mid_yes?: BenchmarkRec;
  readonly mid_no?: BenchmarkRec;
  readonly high_yes?: BenchmarkRec;
  readonly high_no?: BenchmarkRec;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

/** AI感句式检测规则。 */
export interface BenchmarkPattern {
  readonly name: string;
  /** 正则字符串（原代码里是 RegExp 实例，JSON 化时存 source）。 */
  readonly reSource: string;
  /** 上游原始 RegExp（运行时存在，JSON 不序列化）。 */
  readonly re?: RegExp;
  /** 句式权重。 */
  readonly w: number;
}

/** 30 篇匿名作品明细（从 WORKS 数组，tuple 形式）。 */
export interface BenchmarkWork {
  readonly id: number;
  readonly modelId: string;
  readonly rankInModel: number;  // 该模型三篇中的顺序
  readonly score: number;
  readonly web: number;
  readonly char: number;
  readonly detail: number;
  readonly logic: number;
  readonly deslop: number;
}

/** 完整的报告详情（列表元信息 + 全量数据）。 */
export interface BenchmarkReportDetail extends BenchmarkReportCard {
  readonly models: ReadonlyArray<BenchmarkModel>;
  readonly dims: ReadonlyArray<BenchmarkDim>;
  readonly works: ReadonlyArray<BenchmarkWork>;
  /** 每篇正文，key = workId 字符串。 */
  readonly workTexts: Readonly<Record<string, { readonly chars: number; readonly text: string }>>;
  /** 测评员评语。 */
  readonly comments: ReadonlyArray<Record<string, unknown>>;
  readonly recs: BenchmarkRecommendations;
  readonly patterns: ReadonlyArray<BenchmarkPattern>;
  readonly detailCrawledAt: string;
}

// ─── 列表页抓取 ────────────────────────────────────────────────────

function extractPeriodNumber(raw: string): number {
  const m = raw.match(/(\d+)/);
  return m ? Number.parseInt(m[1]!, 10) : 0;
}

function parseStat(raw: string): { readonly key: string; readonly value: number } | null {
  const m = raw.match(/^(\d+)(.+)$/);
  if (!m) return null;
  const value = Number.parseInt(m[1]!, 10);
  const tail = m[2]!.trim();
  const key = tail.includes("模型") ? "modelCount"
    : tail.includes("题材") || tail.includes("主题") ? "themeCount"
    : tail.includes("作品") || tail.includes("轮次") ? "sampleCount"
    : tail.includes("评分") || tail.includes("首章") ? "ratingCount"
    : tail.includes("维度") || tail.includes("能力") ? "dimensionCount"
    : null;
  return key ? { key, value } : null;
}

/**
 * 文案重写管道：把上游的 title/summary 改成天魔品牌版。
 * 不存上游原文——我们只在前端展示自己的叙事口径。
 */
function rewriteBranding(input: {
  period: string;
  periodNumber: number;
  title: string;
  summary: string;
  metrics: { modelCount?: number; sampleCount?: number; ratingCount?: number };
  tags: ReadonlyArray<string>;
}): { title: string; summary: string; tags: ReadonlyArray<string> } {
  // title：加"天魔评测 · "前缀
  // 上游 "同一章纲写正文·仙侠题材" → "天魔评测 · 同章纲正文 · 仙侠题材"
  let newTitle = input.title
    .replace(/^同一/, "同")           // "同一章纲写正文" → "同章纲写正文"
    .replace(/写正文·/, "正文 · ")     // 中间分隔符统一
    .replace(/^/, "天魔评测 · ");     // 加前缀

  // summary：不抄上游原文——我们自己生成一段标准描述
  // 格式：天魔评测第 N 期 · [主题] · [题材/主题] —— N 模型 × N 篇 × N 评分，真人双盲打分
  const modelC = input.metrics.modelCount ?? 0;
  const sampleC = input.metrics.sampleCount ?? 0;
  const ratingC = input.metrics.ratingCount ?? 0;

  // 从 title 里提取题材（最后一个 · 后面的部分）
  const lastDotIdx = input.title.lastIndexOf("·");
  const genre = lastDotIdx >= 0 ? input.title.slice(lastDotIdx + 1).trim() : "";
  const topic = genre ? input.title.slice(0, lastDotIdx).trim() : input.title;

  const newSummary =
    `天魔评测 ${input.period} · ${topic}${genre ? ` · ${genre}` : ""}\n` +
    `${modelC} 个主流模型 × ${sampleC} 篇匿名正文 × ${ratingC} 条有效评分，真人双盲打分，七维度拆解模型写作实力。`;

  // tags：加个 "天魔出品" 标签
  const newTags = ["天魔评测", ...input.tags.filter(t => !t.includes("期") && t.length <= 8)].slice(0, 4);

  return { title: newTitle, summary: newSummary, tags: newTags };
}

/** 抓首页所有报告卡片。 */
export async function fetchBenchmarkList(): Promise<BenchmarkReportList> {
  const resp = await fetch("https://benchmark.soloent.ai/", {
    headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
  });
  if (!resp.ok) throw new Error(`benchmark.soloent.ai 列表请求失败: HTTP ${resp.status}`);
  const html = await resp.text();
  const cheerio = await import("cheerio");
  const $ = cheerio.load(html);
  const cards = $("a.rcard");
  const reports: BenchmarkReportCard[] = [];

  cards.each((_, el) => {
    const c = $(el);
    const href = c.attr("href") ?? "";
    if (!href.startsWith("reports/")) return;
    const slug = href.replace(/^reports\//, "").replace(/\/$/, "");
    const top = c.find(".rtop");
    const period = top.find(".tag").first().text().trim();
    const tags = top.find(".tag.muted").map((_, t) => $(t).text().trim()).get();
    const date = top.find(".rdate").text().trim();
    const title = c.find("h3").first().text().trim();
    const summary = c.find(".rsum").text().trim();
    const statTexts = c.find(".rstats > div").map((_, s) => $(s).text().trim()).get();

    const metrics: BenchmarkReportCard["metrics"] = {};
    for (const st of statTexts) {
      const parsed = parseStat(st);
      if (parsed) (metrics as Record<string, number>)[parsed.key] = parsed.value;
    }

    // 文案重写管道：上游原文→天魔品牌版（不存上游原文）
    const rewritten = rewriteBranding({
      period, periodNumber: extractPeriodNumber(period),
      title, summary, metrics, tags,
    });

    reports.push({
      slug,
      url: new URL(href, "https://benchmark.soloent.ai/").toString(),
      period,
      periodNumber: extractPeriodNumber(period),
      date,
      title: rewritten.title,
      summary: rewritten.summary,
      tags: rewritten.tags,
      stats: statTexts,
      metrics,
    });
  });

  reports.sort((a, b) => b.periodNumber - a.periodNumber);
  return { reports, crawledAt: new Date().toISOString() };
}

// ─── 详情页抓取 ────────────────────────────────────────────────────

/**
 * 从 script 源码中提取一个顶层 var 声明的值片段。
 * 正确处理嵌套括号/字符串/反引号/regexp 字面量内的括号。
 * 返回可以直接 Function("return (...)")() 解析的 JS 源码片段。
 */
function extractVarBlock(source: string, varName: string): string | null {
  const re = new RegExp(`var\\s+${varName}\\s*=`);
  const m = source.match(re);
  if (!m) return null;

  let idx = m.index! + m[0].length;
  let ch = source[idx];
  // 跳过前导空白/注释
  while (ch === " " || ch === "\n" || ch === "\t" || ch === "\r") {
    idx++; ch = source[idx];
  }
  // 必须以 [ 或 { 开头（我们只抓数组/对象，跳过函数调用等）
  if (ch !== "[" && ch !== "{") return null;

  const openers = new Set(["[", "{", "("]);
  const pairs: Record<string, string> = { "[": "]", "{": "}", "(": ")" };
  const stack: string[] = [ch];
  idx++;
  let inStr: '"' | "'" | "`" | null = null;
  let escape = false;

  while (idx < source.length && stack.length > 0) {
    const c = source[idx];
    if (inStr) {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === inStr) inStr = null;
    } else if (c === '"' || c === "'" || c === "`") {
      inStr = c;
    } else if (openers.has(c)) {
      stack.push(c);
    } else if (c === "]" || c === "}" || c === ")") {
      const top = stack[stack.length - 1];
      if (pairs[top] === c) stack.pop();
    }
    idx++;
  }
  return source.slice(m.index! + m[0].length, idx);
}

function parseJsValue(raw: string): unknown {
  // eslint-disable-next-line no-new-func
  return new Function(`return (${raw});`)();
}

function extractDataScript(html: string): string | null {
  const re = /<script(?![^>]*src[^>]*>)([\s\S]*?)<\/script>/g;
  let biggest = "";
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[1].length > biggest.length) biggest = m[1];
  }
  return biggest.length > 10000 ? biggest : null;
}

const DETAIL_SLUGS = [
  "crossgenre_3rounds",
  "prosewriting_niandai",
  "prosewriting_naodong",
  "prosewriting_xianxia",
  "writingflow_18models",
];

/** 所有已知报告 slug（按期数倒序）。 */
export function allReportSlugs(): ReadonlyArray<string> {
  return DETAIL_SLUGS;
}

/** 抓一份报告的完整详情。 */
export async function fetchBenchmarkReportDetail(slug: string): Promise<BenchmarkReportDetail> {
  const listResp = await fetchBenchmarkList();
  const card = listResp.reports.find((r) => r.slug === slug);
  if (!card) throw new Error(`未知报告 slug: ${slug}`);

  const detailHtml = await fetch(card.url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
  }).then((r) => {
    if (!r.ok) throw new Error(`详情请求失败: HTTP ${r.status}`);
    return r.text();
  });

  const script = extractDataScript(detailHtml);
  if (!script) throw new Error("详情页未找到内联数据 script");

  const rawModel = extractVarBlock(script, "MODELS");
  const rawDims = extractVarBlock(script, "DIMS");
  const rawWorks = extractVarBlock(script, "WORKS");
  const rawWorkTexts = extractVarBlock(script, "WORK_TEXT");
  const rawComments = extractVarBlock(script, "COMMENTS");
  const rawRecs = extractVarBlock(script, "RECS");
  const rawPatterns = extractVarBlock(script, "PATTERNS");

  const rawModels = rawModel ? (parseJsValue(rawModel) as BenchmarkModel[]) : [];
  const dims = rawDims ? (parseJsValue(rawDims) as BenchmarkDim[]) : [];

  // ── 字段归一化：不同期上游 MODELS 结构不一样 ──
  // 第 02/03/04 期（同章纲正文）：{total, cost, web, char, detail, logic, deslop, ...}
  // 第 01 期（全流程测评）：{total3, price, human, guide, struct, comply, ...} — 没有 total/cost
  const models = rawModels.map((m: any) => {
    // total 归一化：有 total → 用；没 total3 → 求和数值维度
    let total = typeof m.total === "number" && !Number.isNaN(m.total) ? m.total
              : typeof m.total3 === "number" && !Number.isNaN(m.total3) ? m.total3
              : (Object.values(m).filter(v => typeof v === "number" && !Number.isNaN(v)) as number[]).reduce((a, b) => a + b, 0);

    // cost 归一化：有 cost → 用；没 price → 0
    const cost = typeof m.cost === "number" && !Number.isNaN(m.cost) ? m.cost
               : typeof m.price === "number" && !Number.isNaN(m.price) ? m.price
               : 0;

    return {
      ...m,
      total,
      cost,
      // 确保这些字段至少是 0，防止 undefined 崩前端
      range: m.range ?? 0,
      gens: m.gens ?? [],
      web: m.web ?? 0, char: m.char ?? 0, detail: m.detail ?? 0,
      logic: m.logic ?? 0, deslop: m.deslop ?? 0, avg5: m.avg5 ?? total,
      sd: m.sd ?? 0, pin: m.pin ?? 0, pout: m.pout ?? 0, n: m.n ?? 0,
      name: m.name ?? m.short ?? m.id ?? "未知模型",
      short: m.short ?? m.name ?? m.id ?? "?",
    } as BenchmarkModel;
  });
  const worksRaw = rawWorks ? (parseJsValue(rawWorks) as unknown[][]) : [];
  const workTexts = rawWorkTexts ? (parseJsValue(rawWorkTexts) as BenchmarkReportDetail["workTexts"]) : {};
  const comments = rawComments ? (parseJsValue(rawComments) as BenchmarkReportDetail["comments"]) : [];
  const recsRaw = rawRecs ? (parseJsValue(rawRecs) as Record<string, BenchmarkRec>) : {};
  const patternsRaw = rawPatterns ? (parseJsValue(rawPatterns) as BenchmarkPattern[]) : [];

  // WORKS 是 tuple 数组，解析成结构化对象
  // tuple 结构：[id, modelId, rankInModel, score, web, char, detail, logic, deslop, n, cost]
  const works: BenchmarkWork[] = worksRaw.map((w) => ({
    id: Number(w[0]),
    modelId: String(w[1]),
    rankInModel: Number(w[2]),
    score: Number(w[3]),
    web: Number(w[4]),
    char: Number(w[5]),
    detail: Number(w[6]),
    logic: Number(w[7]),
    deslop: Number(w[8]),
  }));

  // RECS 的键名上游是 "low|yes" 形式，规范成 snake_case
  const recs: BenchmarkRecommendations = {};
  for (const [key, val] of Object.entries(recsRaw)) {
    const k = key.replace("|", "_") as keyof BenchmarkRecommendations;
    recs[k] = val;
  }

  // PATTERNS 里的 re 是 RegExp 对象，序列化成 source
  const patterns = patternsRaw.map((p) => ({
    name: p.name,
    reSource: (p.re as RegExp)?.source ?? String(p.re ?? ""),
    w: p.w,
  }));

  return {
    ...card,
    models,
    dims,
    works,
    workTexts,
    comments,
    recs,
    patterns,
    detailCrawledAt: new Date().toISOString(),
  };
}

/** 抓全量 5 份报告详情（串行，每次 ~200ms）。 */
export async function fetchAllBenchmarkDetails(): Promise<ReadonlyArray<BenchmarkReportDetail>> {
  const list = await fetchBenchmarkList();
  const details: BenchmarkReportDetail[] = [];
  for (const card of list.reports) {
    try {
      const detail = await fetchBenchmarkReportDetail(card.slug);
      details.push(detail);
      console.log(`  ✓ ${card.period} ${card.slug}: ${detail.models.length} models, ${detail.works.length} works`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`  ✗ ${card.slug} 抓详情失败: ${msg}`);
    }
    await new Promise((r) => setTimeout(r, 150)); // 礼貌间隔
  }
  return details.sort((a, b) => b.periodNumber - a.periodNumber);
}
