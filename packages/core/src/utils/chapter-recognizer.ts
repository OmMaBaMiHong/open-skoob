/**
 * 章节识别器 —— 拆书导入的前置关卡（2026-09-17 用户报障后立项）。
 *
 * 旧 `splitChapters` 只有一条标题正则且无任何校验：标题写法稍有变化
 * （「第 1 章」带空格、`1、标题`、序章/楔子、纯数字行）就整章漏认，
 * 连续漏认把上百章并成三个巨章，直接撑爆下游模型上下文
 * （案例：两界修仙，三章被估出 201,854 tokens）。
 *
 * 本识别器移植 Legado（阅读 App）的工业级做法：
 *   1. 规则库   —— 多组章节标题模式（标准章节/序章楔子番外/纯数字/特殊符号/英文）；
 *   2. 规则选举 —— 每条规则在文件头部 512KB 试算，命中间隔 >1000 字才算有效章
 *                  （目录块的密集匹配自动失效），有效章数最多者胜出；
 *   3. 超长兜底 —— 选优后仍超过 3 万字的巨章，在换行边界等分并加序号标注；
 *   4. 诊断报告 —— 采用的规则、章数、最大章字数、兜底次数随结果返回，
 *                  让"切坏了"在导入那一刻就可见。
 *
 * 参考：
 *   - Legado TextFile.kt + DefaultData txtTocRule.json（Apache-2.0）
 *   - Hearst, TextTiling (1997)：无标题文本的话题边界检测（后续增强方向）
 */

export interface RecognizedChapter {
  readonly title: string;
  readonly content: string;
  /** 卷标题（第N卷/集）——只作标记，不参与逐章分析。 */
  readonly isVolume: boolean;
}

export interface RecognizeReport {
  /** 胜出的规则名。 */
  readonly ruleName: string;
  readonly chapterCount: number;
  /** 最大章的字符数——超窗排障时第一个要看的数据。 */
  readonly maxChapterChars: number;
  /** 触发超长兜底切分的次数。 */
  readonly oversizeSplits: number;
  /** 首章之前是否存在无标题的前言块。 */
  readonly preface: boolean;
}

export interface RecognizeResult {
  readonly chapters: ReadonlyArray<RecognizedChapter>;
  readonly report: RecognizeReport;
}

interface ChapterRule {
  readonly name: string;
  readonly pattern: RegExp;
}

/**
 * 规则库（移植 Legado DefaultData txtTocRule.json 中默认启用的规则族，
 * 语法为 JS 兼容：负向环视与 lookbehind 均为 ES2018+ 标准）。
 * 注意 `(?!课)`、`(?![合和])` 这类负向排除是防误判的关键，不要"简化"掉。
 */
const RULES: ReadonlyArray<ChapterRule> = [
  {
    name: "标准章节(前文空白)",
    pattern: /(?<=[　\s])(?:序章|楔子|正文(?!\S)|终章|后记|尾声|番外|第\s{0,4}[\d〇零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]+?\s{0,4}(?:章|节(?!课)|卷|集(?![合和]))).{0,30}?$/gm,
  },
  {
    name: "标准章节(行首锚定)",
    pattern: /^[ 　\t]{0,4}(?:序章|楔子|正文(?!\S)|终章|后记|尾声|番外|第\s{0,4}[\d〇零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]+?\s{0,4}(?:章|节(?!课)|卷|集(?![合和])|部(?![分赛游])|篇(?!张))).{0,30}?$/gm,
  },
  {
    name: "纯数字标题",
    pattern: /(?<=[　\s])\d+\.?[ 　\t]{0,4}$/gm,
  },
  {
    name: "大写数字标题",
    pattern: /(?<=[　\s])[零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]{1,12}[ 　\t]{0,4}$/gm,
  },
  {
    name: "数字+分隔符+标题",
    pattern: /^[ 　\t]{0,4}\d{1,5}[:：,.， 、_—\-]?.{1,30}?$/gm,
  },
  {
    name: "大写数字+分隔符+标题",
    pattern: /^[ 　\t]{0,4}(?:序章|楔子|正文(?!\S)|终章|后记|尾声|番外|[零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]{1,8}章?)[ 、_—\-].{1,30}?$/gm,
  },
  {
    name: "Chapter/Episode 编号",
    pattern: /^[ 　\t]{0,4}(?:[Cc]hapter|[Ss]ection|[Pp]art|ＰＡＲＴ|[Nn][oO][.、]|[Ee]pisode|(?:内容|文章)?简介|文案|前言|序章|楔子|正文(?!\S)|终章|后记|尾声|番外)\s{0,4}\d{1,4}.{0,30}?$/gm,
  },
  {
    name: "特殊符号章节",
    pattern: /(?<=[\s　])[【〔〖「『〈［\[](?:第|[Cc]hapter)[\d零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]{1,10}[章节].{0,20}?$/gm,
  },
  {
    name: "字数分割标记",
    pattern: /(?<=[ 　\t]{0,4})(?:.{0,15}分[页节章段]阅读[-_ ]|第\s{0,4}[\d零一二两三四五六七八九十百千万]{1,6}\s{0,4}[页节]).{0,30}?$/gm,
  },
  {
    name: "通用兜底",
    pattern: /(?:^|\n).{0,6}(?:[引楔]子|正文(?!\S)|[引序前]言|[序终]章|扉页|[上中下][部篇卷]|卷首语|后记|尾声|番外|={2,4}|第\s{0,4}[\d〇零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]+?\s{0,4}(?:章|节(?!课)|卷|页[、 　]|集(?![合和])|部(?![分是门落])|篇(?!张))).{0,40}?$|^(?:.|\n){0,6}[\d〇零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟a-z]{1,8}[、. 　].{0,20}?$/gm,
  },
];

/** Bounded full-line check for attachment headings; never accept a prose prefix alone. */
export function isStandardChapterHeading(line: string, includeVolumes = true): boolean {
  const title = line.trim();
  if (!includeVolumes && /^第\s*[\d〇零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]+\s*[卷集部篇]/u.test(title)) return false;
  return /^(?:第\s{0,4}[\d〇零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]+\s{0,4}(?:章|回|节(?!课)|卷|集(?![合和])|部(?![分赛游])|篇(?!张))|chapter\s+\d+\b).{0,40}$/iu.test(title);
}

/** 卷标题（第N卷/集）——与章节区分。 */
const VOLUME_PATTERN = /第\s{0,4}[\d〇零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]+?\s{0,4}(?:卷|集(?![合和]))/;

/** 选举试算只看文件头部（Legado 同款 512KB）。 */
const ELECTION_HEAD_CHARS = 512_000;
/** 有效章的命中间隔下限：小于此间隔的密集命中视为目录块，不计数。 */
const QUALIFYING_GAP_CHARS = 1000;
/** 超过此字数的章触发换行边界兜底切分（正常章 2000~6000 字，3~4 倍极限约 1.5 万）。 */
const OVERSIZE_CHARS = 15_000;
/** 兜底切分的单块目标字数。 */
const FALLBACK_CHUNK_CHARS = 8_000;

/** 数某规则在样本内的"有效章"数：命中间隔超过 QUALIFYING_GAP_CHARS 才计数。 */
function qualifyingMatches(pattern: RegExp, sample: string): number {
  let count = 0;
  let lastEnd = -1;
  for (const m of sample.matchAll(pattern)) {
    if (lastEnd < 0 || m.index - lastEnd > QUALIFYING_GAP_CHARS) {
      count += 1;
      lastEnd = (m.index ?? 0) + m[0].length;
    }
  }
  return count;
}

/** 规则选举：在文件头部试算所有规则，有效章数最多者胜出（同数先到先得）。 */
function electRule(sample: string): ChapterRule {
  let best: ChapterRule | null = null;
  let bestCount = 0;
  for (const rule of RULES) {
    const n = qualifyingMatches(rule.pattern, sample);
    if (n > bestCount) {
      best = rule;
      bestCount = n;
    }
  }
  return best ?? RULES[0]!;
}

/** 超长章兜底：按换行边界把巨章等分成 ≤FALLBACK_CHUNK_CHARS 的若干段。 */
function splitOversize(title: string, content: string): RecognizedChapter[] {
  const pieces: string[] = [];
  // 无换行的巨型段落：按句末标点（。！？；…）就近断开，绝不切在句子中间。
  for (const para of content.split("\n")) {
    if (para.length <= FALLBACK_CHUNK_CHARS) {
      pieces.push(para);
      continue;
    }
    let cursor = 0;
    while (cursor < para.length) {
      let end = Math.min(cursor + FALLBACK_CHUNK_CHARS, para.length);
      if (end < para.length) {
        const window = para.slice(end - 200, end + 200);
        const sentenceEnd = Math.max(
          window.lastIndexOf("。"), window.lastIndexOf("！"),
          window.lastIndexOf("？"), window.lastIndexOf("；"), window.lastIndexOf("…"),
        );
        if (sentenceEnd !== -1) end = end - 200 + sentenceEnd + 1;
      }
      pieces.push(para.slice(cursor, end));
      cursor = end;
    }
  }
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const piece of pieces) {
    current.push(piece);
    size += piece.length + 1;
    if (size >= FALLBACK_CHUNK_CHARS) {
      chunks.push(current.join("\n"));
      current = [];
      size = 0;
    }
  }
  if (current.length > 0) chunks.push(current.join("\n"));
  if (chunks.length <= 1) return [{ title, content, isVolume: false }];
  return chunks.map((chunk, i) => ({
    title: `${title}(${i + 1})`,
    content: chunk,
    isVolume: false,
  }));
}

/** 一条识别出来的章节标题，带它在**原文**里的起始偏移。 */
export interface ChapterHeading {
  readonly title: string;
  /** 相对传入文本的字符偏移（不是内部归一文本的偏移）。 */
  readonly startOffset: number;
}

export interface ChapterHeadingResult {
  readonly ruleName: string;
  readonly headings: ReadonlyArray<ChapterHeading>;
}

/**
 * 只做「规则选举 + 标题扫描」，返回标题在原文里的偏移。
 *
 * 给拆书母本入库用。那条链路不能只拿到章节**内容字符串**——它的溯源链
 * （evidence 的 startOffset / endOffset / contentSha256）建立在原文偏移上，
 * 拿字符串回头再去 indexOf 定位既慢又会在重复段落上认错位置。
 *
 * 所以把识别器最值钱的那一半（九条规则的选举 + 目录块过滤）单独开出来，
 * 切分与落盘仍由调用方按自己的偏移逻辑做。超长兜底不在这里——
 * 那一步同样要在偏移层面做才不会打断溯源链。
 */
export function recognizeChapterHeadings(text: string, pattern?: string): ChapterHeadingResult {
  // 与 recognizeChapters 同样在首部补一个换行，让「标题前必须有空白」类规则
  // 能命中第一行；返回偏移时再减回去。
  const normalized = "\n" + text.replace(/\r\n?/g, "\n");
  const rule: ChapterRule = pattern
    ? { name: "用户指定规则", pattern: new RegExp(pattern, "gm") }
    : electRule(normalized.slice(0, ELECTION_HEAD_CHARS));
  const headings: ChapterHeading[] = [];
  for (const m of normalized.matchAll(rule.pattern)) {
    const title = m[0].trim();
    if (!title) continue;
    headings.push({ title, startOffset: Math.max(0, (m.index ?? 0) - 1) });
  }
  return { ruleName: rule.name, headings };
}

/**
 * 识别章节：规则选举 → 全文扫描 → 前言归拢 → 超长兜底 → 诊断报告。
 *
 * 显式传入 `pattern` 时跳过选举（用户手动指定格式的场景），其余流程一致。
 */
export function recognizeChapters(
  text: string,
  pattern?: string,
): RecognizeResult {
  // 首部补一个换行：让「标题前必须有空白」类规则能命中文件第一行。
  const normalized = "\n" + text.replace(/\r\n?/g, "\n");
  const rule: ChapterRule = pattern
    ? { name: "用户指定规则", pattern: new RegExp(pattern, "gm") }
    : electRule(normalized.slice(0, ELECTION_HEAD_CHARS));

  const titles: Array<{ title: string; start: number }> = [];
  for (const m of normalized.matchAll(rule.pattern)) {
    titles.push({ title: m[0].trim(), start: m.index ?? 0 });
  }

  // 一条标题都没认出来：退回按字数无标题切分（Legado 无目录模式同款思路）。
  if (titles.length === 0) {
    const chunks: string[] = [];
    let cursor = 0;
    while (cursor < normalized.length) {
      let end = Math.min(cursor + FALLBACK_CHUNK_CHARS, normalized.length);
      if (end < normalized.length) {
        const newline = normalized.indexOf("\n", end);
        if (newline !== -1) end = newline;
      }
      const chunk = normalized.slice(cursor, end).trim();
      if (chunk) chunks.push(chunk);
      cursor = end;
    }
    const chapters = chunks.map((content, i) => ({
      title: `第${i + 1}部分`,
      content,
      isVolume: false,
    }));
    return {
      chapters,
      report: {
        ruleName: "无标题字数切分",
        chapterCount: chapters.length,
        maxChapterChars: Math.max(...chunks.map((c) => c.length), 0),
        oversizeSplits: 0,
        preface: false,
      },
    };
  }

  let oversizeSplits = 0;
  const chapters: RecognizedChapter[] = [];

  // 首章之前的无标题内容 → 前言（Legado 同款：简介进 book.intro 的思路）。
  const firstStart = titles[0]!.start;
  const preContent = normalized.slice(0, firstStart).trim();
  const hasPreface = preContent.length > 0;
  if (hasPreface) {
    chapters.push({ title: "前言", content: preContent, isVolume: false });
  }

  for (let i = 0; i < titles.length; i += 1) {
    const start = titles[i]!.start + titles[i]!.title.length;
    const end = i + 1 < titles.length ? titles[i + 1]!.start : normalized.length;
    const title = titles[i]!.title;
    const isVolume = VOLUME_PATTERN.test(title);
    const content = normalized.slice(start, end).trim();

    if (content.length > OVERSIZE_CHARS && !isVolume) {
      const parts = splitOversize(title, content);
      oversizeSplits += parts.length - 1;
      chapters.push(...parts);
    } else {
      chapters.push({ title, content, isVolume });
    }
  }

  console.error(`[recognizer-debug] rule=${rule.name} titles=${titles.length} chapters=${chapters.length} empty=${chapters.filter((c) => c.content.trim() === "").length}`);
  const collapsed = collapseTocRuns(chapters);
  console.error(`[recognizer-debug] collapsed=${collapsed.length}`);

  const maxChapterChars = collapsed.reduce((max, c) => Math.max(max, c.content.length), 0);
  return {
    chapters: collapsed,
    report: {
      ruleName: rule.name,
      chapterCount: collapsed.length,
      maxChapterChars,
      oversizeSplits,
      preface: hasPreface,
    },
  };
}

/**
 * 目录收口：文件头的目录块会命中同一条标题规则，产生一串"只有标题没有正文"
 * 的碎章。连续 ≥5 个这样的碎章合并为一个「目录」章（Legado 用命中间隔规则
 * 在选举阶段规避，这里是全量扫描后的最后一道保险）。
 */
function collapseTocRuns(
  chapters: RecognizedChapter[],
): RecognizedChapter[] {
  // 只有"正文为空"的碎章才算目录条目（标题行紧挨着下一标题行）；
  // 有正文的短章是真实的短章节，绝不能收。
  const isTocEntry = (c: RecognizedChapter) => !c.isVolume && c.content.trim() === "";
  const out: RecognizedChapter[] = [];
  let run: RecognizedChapter[] = [];
  const flush = () => {
    if (run.length >= 5) {
      out.push({
        title: "目录",
        content: run.map((c) => c.title).join("\n"),
        isVolume: false,
      });
    } else {
      out.push(...run);
    }
    run = [];
  };
  for (const chapter of chapters) {
    if (isTocEntry(chapter)) run.push(chapter);
    else {
      flush();
      out.push(chapter);
    }
  }
  flush();
  return out;
}
