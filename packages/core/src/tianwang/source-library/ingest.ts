import { createHash } from "node:crypto";
import { chapterFileName } from "../../utils/chapter-file.js";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { ChapterMetaSchema } from "../../models/chapter.js";
import { recognizeChapterHeadings } from "../../utils/chapter-recognizer.js";
import { decodeTextFile } from "../../utils/text-encoding.js";
import { publicationBody } from "../../utils/publication-body.js";
import {
  TianwangSourceRecordSchema,
  type TianwangCanonicalChapter,
  type TianwangIngestedSource,
} from "./model.js";

/**
 * 母本落盘的**端口**。
 *
 * 这里原来直接往 `.skoob/tianwang/sources/<id>/` 写：原件、归一正文、
 * 按章切开的 md、source.json，同一份文本三份。而只有「按章切开」那份进过
 * 对象存储 —— 存和查因此是两个真相源，换台机器母本就没了。
 *
 * 现在写哪由调用方决定（生产 = PG 登记 + 对象存储）。这一层只留**纯逻辑**：
 * 编码识别、文本归一、章节/卷边界识别。那部分与存储无关，也最值得单测。
 */
export interface TianwangSourceWriter {
  /** 原件（不可变：同一 sourceId 只写一次）。 */
  readonly putOriginal: (fileName: string, bytes: Uint8Array) => Promise<void>;
  /** 编码归一后的全文。 */
  readonly putCanonical: (text: string) => Promise<void>;
  /** 拆书工作副本里的一个文件（章节 md / index.json / volume_map.md…）。 */
  readonly putAnalysisFile: (relPath: string, content: string) => Promise<void>;
  /** 登记（生产 = PG 的 tianwang_source）。 */
  readonly register: (row: {
    readonly sourceId: string;
    readonly title: string;
    readonly author: string;
    readonly sourceEncoding: string;
    readonly normalizedEncoding: string;
    readonly originalSha256: string;
    readonly canonicalSha256: string;
    readonly originalFileName: string;
    readonly chapterCount: number;
  }) => Promise<void>;
}

export interface IngestTianwangSourceInput {
  readonly sourceId: string;
  readonly title: string;
  readonly author: string;
  /**
   * 原件位置。**只有本机文件**时才会当路径去读；母本上传后原件在对象存储里，
   * 那时候这里是 `s3://bucket/key`，读法由 `readOriginal` 提供。
   * 文件名从这里取（`basename`），两种情况都用得上。
   */
  readonly originalPath: string;
  /**
   * 自己去取原件字节。给的话就不碰文件系统 —— 母本迁到对象存储之后，
   * 「storagePath 一定是本机路径」这个假设不再成立。
   */
  readonly readOriginal?: () => Promise<Uint8Array>;
  /** 往哪写。见 {@link TianwangSourceWriter}。 */
  readonly writer: TianwangSourceWriter;
}

export async function ingestTianwangSource(input: IngestTianwangSourceInput): Promise<TianwangIngestedSource> {
  assertSourceId(input.sourceId);
  if (!input.title.trim() || !input.author.trim()) throw new Error("title and author are required.");
  const originalBytes = input.readOriginal
    ? Buffer.from(await input.readOriginal())
    : await readFile(resolve(input.originalPath));
  if (originalBytes.length === 0) throw new Error("Tianwang source is empty.");
  // `s3://bucket/a/b/x.txt` 的 basename 也是 `x.txt`，两种来源同一套取名。
  const fileName = safeOriginalFileName(basename(input.originalPath));
  await input.writer.putOriginal(fileName, originalBytes);

  // 统一编码探测：严格 UTF-8 → 严格 GB18030（GBK 存量母本从这里进来）。
  const decoded = decodeTextFile(originalBytes);
  if (!decoded) throw new Error("Tianwang source encoding is neither strict UTF-8 nor GB18030.");
  const sourceEncoding = decoded.encoding;
  const canonical = publicationBody(decoded.text);
  if (!canonical.trim()) throw new Error("Tianwang source has no textual content after normalization.");
  await input.writer.putCanonical(canonical);

  const chapters = await publishChapters({
    writer: input.writer,
    sourceId: input.sourceId,
    title: input.title.trim(),
    canonical,
  });

  await input.writer.register({
    sourceId: input.sourceId,
    title: input.title.trim(),
    author: input.author.trim(),
    sourceEncoding,
    normalizedEncoding: "utf-8",
    originalSha256: digest(originalBytes),
    canonicalSha256: digest(Buffer.from(canonical, "utf-8")),
    originalFileName: fileName,
    chapterCount: chapters.length,
  });

  return {
    sourceId: input.sourceId,
    sourceEncoding,
    normalizedEncoding: "utf-8",
    originalSha256: digest(originalBytes),
    canonicalSha256: digest(Buffer.from(canonical, "utf-8")),
    originalFileName: fileName,
    chapters,
  };
}


async function publishChapters(input: {
  readonly writer: TianwangSourceWriter;
  readonly sourceId: string;
  readonly title: string;
  readonly canonical: string;
}): Promise<ReadonlyArray<TianwangCanonicalChapter>> {
  const detected = chapterBoundaries(input.canonical);
  /*
   * 认不出章节标题**不再拒收整本书**，改走章节识别器。
   *
   * 上面那条 `chapterBoundaries` 只有一条正则，只认「第N章」和「Chapter N」。
   * 标题写法稍有变化就全盘漏认——`1、开端`、`序章`、`楔子`、纯数字行、
   * 【第一章 …】、英文 Section——然后 `boundaries.length === 0` 直接抛
   * 「no reliable chapter boundaries」，用户上传的书整本进不来。
   *
   * 而项目里已经有为这件事专门做的 `chapter-recognizer`：九条规则族、
   * 按有效章数选举、目录块密集命中自动失效。拆书母本这条路当时没接上它。
   * 接上之后「认不出格式」不再是一个失败——识别器最差也会退化成按字数切分，
   * 总能给出可用的章节。
   */
  let boundaries = detected.chapters;
  let volumes = detected.volumes;
  if (boundaries.length === 0) {
    const { ruleName, headings } = recognizeChapterHeadings(input.canonical);
    console.warn(
      `[拆书·入库] ${input.sourceId}：标准章节正则未识别到边界，改用章节识别器`
      + `（规则「${ruleName}」，识别 ${headings.length} 章）`,
    );
    boundaries = headings.map((heading, index) => ({
      number: index + 1,
      title: heading.title,
      startOffset: heading.startOffset,
      lineEndOffset: heading.startOffset + heading.title.length,
    }));
    volumes = [];
  }
  /*
   * 仍然一章都认不出来（没有任何标题结构的整本 txt）：按字数切。
   *
   * 「切得不完美」和「整本书用不了」之间，前者是**可以继续往下走**的，
   * 而且用户能在目录里一眼看出来。后者只给一句英文报错。
   */
  if (boundaries.length === 0) {
    boundaries = splitByLength(input.canonical);
    volumes = [];
    console.warn(
      `[拆书·入库] ${input.sourceId}：全文没有任何章节标题结构，按字数切成 ${boundaries.length} 段`,
    );
  }
  /*
   * 超长章在**偏移层面**切开，不重组字符串——溯源链靠的就是这组偏移。
   *
   * 这一步是开卷师那四层递归回退的根因：母本里真的会出现几万字的「一章」
   * （连续漏认标题会把上百章并成一个），原样喂给模型必然撞上下文上限，
   * 于是下游层层加回退去扛。在这里切干净，下游就不必扛。
   */
  boundaries = splitOversizedBoundaries(boundaries, input.canonical);
  const now = new Date().toISOString();
  const chapters: TianwangCanonicalChapter[] = [];
  const indexRows: unknown[] = [];
  for (const [index, boundary] of boundaries.entries()) {
    const endOffset = boundaries[index + 1]?.startOffset ?? input.canonical.length;
    const content = input.canonical.slice(boundary.startOffset, endOffset).trimEnd().concat("\n");
    const fileName = chapterFileName(boundary.number, boundary.title);
    const sourcePath = `chapters/${fileName}`;
    await input.writer.putAnalysisFile(sourcePath, content);
    const contentSha256 = digest(Buffer.from(content, "utf-8"));
    chapters.push({ number: boundary.number, title: boundary.title, sourcePath, startOffset: boundary.startOffset, endOffset, contentSha256 });
    indexRows.push(ChapterMetaSchema.parse({
      number: boundary.number,
      title: boundary.title,
      fileName,
      status: "imported",
      wordCount: content.length,
      createdAt: now,
      updatedAt: now,
      auditIssues: [],
      lengthWarnings: [],
    }));
  }
  await input.writer.putAnalysisFile("chapters/index.json", `${JSON.stringify(indexRows, null, 2)}\n`);
  if (volumes.length > 0) {
    await input.writer.putAnalysisFile(
      "volumes.json",
      `${JSON.stringify(volumes.map((volume) => ({ ...volume, summary: "" })), null, 2)}\n`,
    );
  }
  await input.writer.putAnalysisFile("book.json", `${JSON.stringify({
    id: input.sourceId,
    title: input.title,
    platform: "other",
    genre: "拆书母本",
    status: "completed",
    targetChapters: Math.max(chapters.length, 1),
    chapterWordCount: 3_000,
    language: "zh",
    createdAt: now,
    updatedAt: now,
  }, null, 2)}\n`);
  const volumeMap = volumes.length > 0
    ? `# 卷纲\n\n${volumes.map((volume) => `- ${volume.title}:第 ${volume.chapterStart}-${volume.chapterEnd} 章`).join("\n")}\n`
    : `# 卷纲\n\n第 1-${chapters.length} 章:导入全文,按真实章节边界建立章节索引。\n`;
  await input.writer.putAnalysisFile("story/outline/volume_map.md", volumeMap);
  return chapters;
}

interface ChapterBoundary {
  readonly number: number;
  readonly title: string;
  readonly startOffset: number;
  readonly lineEndOffset: number;
}

interface VolumeBoundary {
  readonly number: number;
  readonly title: string;
  readonly chapterStart: number;
  readonly chapterEnd: number;
}

interface ChapterBoundaryResult {
  readonly chapters: ChapterBoundary[];
  readonly volumes: VolumeBoundary[];
}

/**
 * 一章的字符上限。
 *
 * 正常网文一章 2000~6000 字；识别器把 15000 字当作「这多半是漏认了标题」的
 * 阈值。这里取同一量级：超过就切，切到 8000 一块——既装得进任何一个模型的
 * 单次窗口，也不会把正常长章切碎。
 */
const OVERSIZE_CHAPTER_CHARS = 15_000;
const OVERSIZE_CHUNK_CHARS = 8_000;
/** 没有任何标题结构时的按字数切分粒度。 */
const NO_HEADING_CHUNK_CHARS = 8_000;

/**
 * 在 [from, to) 区间里找一个**不破句**的切点，尽量靠近 target。
 *
 * 优先换行，其次句末标点。找不到就返回 target——宁可切在句中，
 * 也不要因为找不到理想切点而放弃切分、把一个几万字的块丢给模型。
 */
function sentenceBoundary(text: string, target: number, from: number, to: number): number {
  const window = text.slice(Math.max(from, target - 400), Math.min(to, target + 400));
  const base = Math.max(from, target - 400);
  const newline = window.lastIndexOf("\n");
  if (newline > 0) return base + newline + 1;
  let best = -1;
  for (const mark of ["。", "！", "？", "；", "…", "”"]) {
    best = Math.max(best, window.lastIndexOf(mark));
  }
  return best > 0 ? base + best + 1 : target;
}

/** 整本没有标题结构时的兜底：按字数切，切点避开句中。 */
function splitByLength(content: string): ChapterBoundary[] {
  const out: ChapterBoundary[] = [];
  let cursor = 0;
  while (cursor < content.length) {
    const target = Math.min(cursor + NO_HEADING_CHUNK_CHARS, content.length);
    const end = target >= content.length ? content.length
      : sentenceBoundary(content, target, cursor + 1, content.length);
    out.push({
      number: out.length + 1,
      title: `第${out.length + 1}部分`,
      startOffset: cursor,
      lineEndOffset: cursor,
    });
    cursor = Math.max(end, cursor + 1);
  }
  return out;
}

/**
 * 把超长章按偏移切成若干段，标题加 (1)(2) 序号。
 *
 * **只算偏移，不碰内容字符串**：下游 `contentSha256` 与 evidence 的
 * startOffset/endOffset 都建立在同一份 canonical 上，一旦这里用
 * split/join 重组过文本，溯源链就对不上了（而且对不上是静默的）。
 */
function splitOversizedBoundaries(
  boundaries: ReadonlyArray<ChapterBoundary>,
  content: string,
): ChapterBoundary[] {
  const out: ChapterBoundary[] = [];
  let oversize = 0;
  for (const [index, boundary] of boundaries.entries()) {
    const end = boundaries[index + 1]?.startOffset ?? content.length;
    if (end - boundary.startOffset <= OVERSIZE_CHAPTER_CHARS) {
      out.push({ ...boundary, number: out.length + 1 });
      continue;
    }
    oversize += 1;
    let cursor = boundary.startOffset;
    let part = 0;
    while (cursor < end) {
      const target = Math.min(cursor + OVERSIZE_CHUNK_CHARS, end);
      const stop = target >= end ? end : sentenceBoundary(content, target, cursor + 1, end);
      part += 1;
      out.push({
        number: out.length + 1,
        title: part === 1 ? boundary.title : `${boundary.title}(${part})`,
        startOffset: cursor,
        lineEndOffset: part === 1 ? boundary.lineEndOffset : cursor,
      });
      cursor = Math.max(stop, cursor + 1);
    }
  }
  if (oversize > 0) {
    console.warn(
      `[拆书·入库] ${oversize} 章超过 ${OVERSIZE_CHAPTER_CHARS} 字（多半是标题漏认），`
      + `已按句末边界切成 ${out.length} 章——下游不必再为超长输入加回退`,
    );
  }
  return out;
}

function chapterBoundaries(content: string): ChapterBoundaryResult {
  const chapterHeading = /^[\t \u3000]*(第([〇零一二三四五六七八九十百千万两\d]+)[章回][^\n]*|Chapter\s+(\d+)[^\n]*)$/gimu;
  const volumeHeading = /^[\t \u3000]*(第([〇零一二三四五六七八九十百千万两\d]+)[集卷部篇][^\n]*)$/gimu;
  interface HeadingEvent {
    readonly kind: "chapter" | "volume";
    readonly number: number;
    readonly title: string;
    readonly startOffset: number;
    readonly lineEndOffset: number;
  }
  const events: HeadingEvent[] = [];
  for (const match of content.matchAll(chapterHeading)) {
    const rawNumber = match[2] ?? match[3];
    const number = rawNumber ? parseChapterNumber(rawNumber) : null;
    if (!number || match.index === undefined) continue;
    events.push({
      kind: "chapter",
      number,
      title: match[1]!.trim(),
      startOffset: match.index,
      lineEndOffset: match.index + match[0].length,
    });
  }
  for (const match of content.matchAll(volumeHeading)) {
    const number = parseChapterNumber(match[2]!);
    if (!number || match.index === undefined) continue;
    events.push({
      kind: "volume",
      number,
      title: match[1]!.trim(),
      startOffset: match.index,
      lineEndOffset: match.index + match[0].length,
    });
  }
  events.sort((left, right) => left.startOffset - right.startOffset || left.kind.localeCompare(right.kind));
  const firstChapterOffset = events.find((event) => event.kind === "chapter" && event.number === 1)?.startOffset;
  if (firstChapterOffset === undefined) return { chapters: [], volumes: [] };

  interface AcceptedChapter extends ChapterBoundary {
    readonly originalNumber: number;
    readonly volumeKey: number | null;
  }
  const accepted: AcceptedChapter[] = [];
  const volumeOccurrences: Array<{ readonly key: number; readonly title: string; chapterStart: number; chapterEnd: number }> = [];
  let currentVolumeKey: number | null = null;
  let currentVolumeTitle: string | null = null;
  let nextVolumeKey = 0;
  let chapterSequence = 0;
  /** 原书编号的断点，只用于如实上报，不影响落库编号。 */
  const numberGaps: string[] = [];

  for (const event of events) {
    if (event.kind === "volume") {
      nextVolumeKey += 1;
      currentVolumeKey = nextVolumeKey;
      currentVolumeTitle = event.title;
      continue;
    }
    if (event.startOffset < firstChapterOffset) continue;
    const previous = accepted.at(-1);
    const sameVolume = previous ? previous.volumeKey === currentVolumeKey : true;
    if (previous?.originalNumber === event.number && sameVolume) {
      // 相邻同号标题(如“第2章旧标题 / 第2章修订标题”或“第一章（上/下）”)合并。
      continue;
    }
    if (previous && event.number < previous.originalNumber && sameVolume) {
      // 同卷内回退(正文引用等)不是可靠边界,跳过。
      continue;
    }
    /*
     * 章号跳号**不再拒收整本书**。
     *
     * 原来这里直接抛「chapter sequence jumps from 3 to 5」，整本母本入不了库。
     * 但跳号在真实作品里太常见了：作者漏发过一章、中途删过章、放过防盗章、
     * 编号从 0 或从 001 开始、上架后重排过……这些都不代表文本不可用。
     * 而我们落库用的 `number` 本来就是**重新顺序编号**的 `chapterSequence`，
     * 原书编号只影响标题显示，跳不跳号对下游没有任何影响。
     *
     * 拿一个不影响结果的条件去拒收用户的书，是把校验当成了目的。
     * 如实记下来，继续。
     */
    if (previous && sameVolume && event.number > previous.originalNumber + 1) {
      numberGaps.push(`${previous.originalNumber}→${event.number}`);
    }
    chapterSequence += 1;
    accepted.push({
      number: chapterSequence,
      title: event.title,
      startOffset: event.startOffset,
      lineEndOffset: event.lineEndOffset,
      originalNumber: event.number,
      volumeKey: currentVolumeKey,
    });
    if (currentVolumeKey !== null) {
      const lastVolume = volumeOccurrences.at(-1);
      if (!lastVolume || lastVolume.key !== currentVolumeKey) {
        volumeOccurrences.push({
          key: currentVolumeKey,
          title: currentVolumeTitle ?? event.title,
          chapterStart: chapterSequence,
          chapterEnd: chapterSequence,
        });
      } else {
        volumeOccurrences[volumeOccurrences.length - 1] = {
          ...lastVolume,
          chapterEnd: chapterSequence,
        };
      }
    }
  }
  if (numberGaps.length > 0) {
    console.warn(
      `[拆书·入库] 原书章号有 ${numberGaps.length} 处断点（${numberGaps.slice(0, 5).join("、")}`
      + `${numberGaps.length > 5 ? " 等" : ""}）——按实际出现顺序重新编号，不影响拆解`,
    );
  }
  return {
    chapters: accepted.map(({ originalNumber: _originalNumber, volumeKey: _volumeKey, ...chapter }) => chapter),
    volumes: volumeOccurrences.map((volume, index) => ({
      number: index + 1,
      title: volume.title,
      chapterStart: volume.chapterStart,
      chapterEnd: volume.chapterEnd,
    })),
  };
}

function parseChapterNumber(value: string): number | null {
  if (/^\d+$/u.test(value)) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }
  const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1_000, 万: 10_000 };
  let total = 0;
  let current = 0;
  for (const char of value) {
    if (char in digits) {
      current = digits[char]!;
      continue;
    }
    const unit = units[char];
    if (!unit) return null;
    total += (current || 1) * unit;
    current = 0;
  }
  const result = total + current;
  return Number.isInteger(result) && result > 0 ? result : null;
}

function safeOriginalFileName(value: string): string {
  if (!value || value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    throw new Error("Tianwang source original filename is invalid.");
  }
  return value;
}

function assertSourceId(value: string): void {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(value)) throw new Error(`sourceId is invalid: ${value}`);
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
