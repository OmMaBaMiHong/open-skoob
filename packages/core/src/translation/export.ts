import { mkdir, writeFile, writeFileBinary } from "../state/book-fs.js";
import { dirname, join } from "node:path";
import { EPub } from "epub-gen-memory";
import { loadTranslationChapter, loadTranslationManifest, translationProjectDir } from "./run-store.js";
import type { TranslationExportFormat, TranslationExportResult } from "./types.js";

export async function writeTranslationExport(
  projectRoot: string,
  projectId: string,
  options: {
    readonly format?: TranslationExportFormat;
  } = {},
): Promise<TranslationExportResult> {
  /*
   * 输出位置由服务端定死在项目自己的 exports/ 下——原来接受调用方传
   * outputPath，等于一个 HTTP 接口能在服务器任意路径写文件。
   * 回给调用方的也改成项目内相对键，不再泄漏本机绝对路径。
   */
  const format = options.format ?? "md";
  const manifest = await loadTranslationManifest(projectRoot, projectId);
  const outputPath = join(translationProjectDir(projectRoot, projectId), "exports", `${safeFilename(manifest.title)}.${format}`);
  await mkdir(dirname(outputPath), { recursive: true });

  if (format === "epub") {
    const chapters: Array<{ title: string; content: string }> = [];
    for (const chapterInfo of manifest.chapters) {
      const chapter = await loadTranslationChapter(projectRoot, chapterInfo.translatedPath);
      chapters.push({
        title: chapter.title,
        content: chapter.segments
          .map((segment) => segment.target?.trim())
          .filter(Boolean)
          .map((text) => `<p>${escapeHtml(text!)}</p>`)
          .join("\n"),
      });
    }
    const epub = new EPub({ title: manifest.title, lang: manifest.targetLanguage }, chapters);
    // EPUB 是字节流，必须走二进制通道——过一遍 utf-8 字符串就毁了。
    await writeFileBinary(outputPath, await epub.genEpub());
  } else {
    await writeFile(outputPath, await renderTextExport(projectRoot, projectId, format), "utf-8");
  }

  return {
    outputPath: join("translations", projectId, "exports", `${safeFilename(manifest.title)}.${format}`),
    format,
    chaptersExported: manifest.chapters.length,
  };
}

async function renderTextExport(
  projectRoot: string,
  projectId: string,
  format: "txt" | "md",
): Promise<string> {
  const manifest = await loadTranslationManifest(projectRoot, projectId);
  const lines: string[] = [];
  if (format === "md") {
    lines.push(`# ${manifest.title}`, "", `> ${manifest.sourceLanguage} -> ${manifest.targetLanguage}`, "");
  } else {
    lines.push(manifest.title, `${manifest.sourceLanguage} -> ${manifest.targetLanguage}`, "");
  }
  for (const chapterInfo of manifest.chapters) {
    const chapter = await loadTranslationChapter(projectRoot, chapterInfo.translatedPath);
    lines.push(format === "md" ? `## ${chapter.title}` : chapter.title, "");
    for (const segment of chapter.segments) {
      const target = segment.target?.trim();
      if (target) lines.push(target, "");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function safeFilename(value: string): string {
  return value
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .slice(0, 80) || "translation";
}
