import { mkdir, writeFile, writeFileBinary } from "../state/book-fs.js";
import { basename, dirname, join } from "node:path";
import { chapterProse, countChapterLength, resolveLengthCountingMode } from "../utils/length-metrics.js";
import { EPub } from "epub-gen-memory";
// 书内文件走门面：底下是 PG + 对象存储，不落本机盘。
import { bookFs } from "../state/book-fs.js";

export interface ExportStateLike {
  readonly bookDir: (bookId: string) => string;
  readonly loadBookConfig: (bookId: string) => Promise<{ readonly title: string; readonly language?: string }>;
  readonly loadChapterIndex: (bookId: string) => Promise<ReadonlyArray<{
    readonly number: number;
    readonly status: string;
    readonly wordCount: number;
    readonly fileName?: string;
  }>>;
}

export class EmptyNovelExportError extends Error {
  constructor(readonly missingChapters: readonly number[]) {
    super(missingChapters.length ? `没有可导出的正文。缺少正文的章节：${missingChapters.join("、")}。` : "没有可导出的章节。");
  }
}

export interface ExportArtifact {
  readonly outputPath: string;
  readonly fileName: string;
  readonly chaptersExported: number;
  readonly missingChapters: readonly number[];
  readonly totalWords: number;
  readonly format: "txt" | "md" | "epub";
  readonly contentType: string;
  readonly payload: string | Buffer;
}

export function buildChapterFileLookup(files: ReadonlyArray<string>): ReadonlyMap<number, string> {
  const lookup = new Map<number, string>();
  for (const file of files) {
    const match = /^(\d+)[^/]*\.md$/u.exec(file);
    if (!match) {
      continue;
    }
    const chapterNumber = Number(match[1]);
    if (!lookup.has(chapterNumber)) {
      lookup.set(chapterNumber, file);
    }
  }
  return lookup;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function markdownToSimpleHtml(markdown: string): { title: string; html: string } {
  const title = markdown.match(/^#\s+(.+)/m)?.[1]?.trim() ?? "Untitled Chapter";
  const html = markdown
    .split("\n")
    .filter((line) => !line.startsWith("#"))
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("\n");
  return { title, html };
}

export async function buildExportArtifact(
  state: ExportStateLike,
  bookId: string,
  options: {
    readonly format?: "txt" | "md" | "epub";
    readonly approvedOnly?: boolean;
    readonly outputPath?: string;
  },
): Promise<ExportArtifact> {
  const format = options.format ?? "txt";
  const [index, book] = await Promise.all([
    state.loadChapterIndex(bookId),
    state.loadBookConfig(bookId),
  ]);
  const chapters = options.approvedOnly
    ? index.filter((chapter) => chapter.status === "approved")
    : index;

  if (chapters.length === 0) {
    throw new EmptyNovelExportError([]);
  }

  const bookDir = state.bookDir(bookId);
  const chaptersDir = join(bookDir, "chapters");
  const projectRoot = dirname(dirname(bookDir));
  const outputPath = options.outputPath ?? join(projectRoot, `${bookId}_export.${format}`);
  const files = await bookFs.readdir(chaptersDir).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const chapterFiles = buildChapterFileLookup(files);
  const missingChapters: number[] = [];
  const countingMode = resolveLengthCountingMode(book.language === "en" ? "en" : "zh");
  let totalWords = 0;
  let chaptersExported = 0;
  const epubChapters: Array<{ title: string; content: string }> = [];
  const parts = [format === "md" ? `# ${book.title}\n` : book.title];
  const readBatchSize = 8;
  for (let offset = 0; offset < chapters.length; offset += readBatchSize) {
    const batch = chapters.slice(offset, offset + readBatchSize);
    const manuscripts = await Promise.all(batch.map(async chapter => {
      for (const file of new Set([chapter.fileName, chapterFiles.get(chapter.number)])) {
        if (!file || basename(file) !== file) continue;
        try {
          return await bookFs.readFile(join(chaptersDir, file), "utf-8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      return null;
    }));
    for (const [index, markdown] of manuscripts.entries()) {
      if (!markdown || !chapterProse(markdown).trim()) {
        missingChapters.push(batch[index]!.number);
        continue;
      }
      chaptersExported++;
      totalWords += countChapterLength(markdown, countingMode);
      if (format === "epub") {
        const { title, html } = markdownToSimpleHtml(markdown);
        epubChapters.push({ title, content: html });
      } else parts.push(markdown);
    }
  }
  if (missingChapters.length) {
    const notice = `已导出 ${chaptersExported} 章。缺少正文的章节：${missingChapters.join("、")}。`;
    if (!chaptersExported) throw new EmptyNovelExportError(missingChapters);
    if (format === "epub") epubChapters.push({ title: "导出清单", content: `<p>${notice}</p>` });
    else parts.push(notice);
  }
  const fileName = `${book.title.trim() || bookId}.${format}`;
  if (format === "epub") {
    const epubInstance = new EPub(
      { title: book.title, lang: book.language === "en" ? "en" : "zh-CN" },
      epubChapters,
    );
    return {
      outputPath,
      fileName,
      chaptersExported,
      missingChapters,
      totalWords,
      format,
      contentType: "application/epub+zip",
      payload: await epubInstance.genEpub(),
    };
  }

  return {
    outputPath,
    fileName,
    chaptersExported,
    missingChapters,
    totalWords,
    format,
    contentType: format === "md" ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
    payload: parts.join(format === "md" ? "\n\n---\n\n" : "\n\n"),
  };
}

export async function writeExportArtifact(
  state: ExportStateLike,
  bookId: string,
  options: {
    readonly format?: "txt" | "md" | "epub";
    readonly approvedOnly?: boolean;
    readonly outputPath?: string;
  },
): Promise<Omit<ExportArtifact, "payload" | "contentType" | "fileName">> {
  const artifact = await buildExportArtifact(state, bookId, options);
  await mkdir(dirname(artifact.outputPath), { recursive: true });
  // EPUB 的 payload 是 Buffer：走二进制通道；文本格式走普通写。
  if (typeof artifact.payload === "string") {
    await writeFile(artifact.outputPath, artifact.payload);
  } else {
    await writeFileBinary(artifact.outputPath, artifact.payload);
  }
  return {
    outputPath: artifact.outputPath,
    chaptersExported: artifact.chaptersExported,
    missingChapters: artifact.missingChapters,
    totalWords: artifact.totalWords,
    format: artifact.format,
  };
}

/** 短篇正文在 short-story.json 里，没有章节目录与磁盘文件，单独按内存章节导出。 */
export async function buildShortStoryExport(
  input: {
    readonly title: string;
    readonly language?: string;
    readonly chapters: ReadonlyArray<{ readonly number: number; readonly title: string; readonly content: string }>;
  },
  format: "txt" | "md" | "epub",
): Promise<{ readonly contentType: string; readonly payload: string | Buffer; readonly chaptersExported: number; readonly totalWords: number }> {
  if (input.chapters.length === 0) throw new Error("No chapters to export.");
  const chapters = [...input.chapters].sort((a, b) => a.number - b.number);
  const totalWords = chapters.reduce((sum, chapter) => sum + chapter.content.length, 0);
  if (format === "epub") {
    const epubInstance = new EPub(
      { title: input.title, lang: input.language === "en" ? "en" : "zh-CN" },
      chapters.map((chapter) => ({ title: chapter.title, content: markdownToSimpleHtml(chapter.content).html })),
    );
    return { contentType: "application/epub+zip", payload: await epubInstance.genEpub(), chaptersExported: chapters.length, totalWords };
  }
  const parts: string[] = [format === "md" ? `# ${input.title}\n` : `${input.title}\n`];
  for (const chapter of chapters) {
    parts.push(format === "md" ? `## ${chapter.title}\n\n${chapter.content}` : `${chapter.title}\n\n${chapter.content}`);
  }
  return {
    contentType: format === "md" ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
    payload: parts.join("\n\n"),
    chaptersExported: chapters.length,
    totalWords,
  };
}
