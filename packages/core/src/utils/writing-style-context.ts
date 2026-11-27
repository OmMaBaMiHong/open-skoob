import { join } from "node:path";
import { createHash } from "node:crypto";
import { bookFs } from "../state/book-fs.js";
import type { ContextSource } from "../models/input-governance.js";
import type { prepareWritingPreflight, WritingHistoryChapter } from "./writing-preflight.js";

/** Read only prior chapters of the caller's book, including when regenerating an old chapter. */
export async function loadWritingHistory(bookDir: string, currentChapter: number, count = 3): Promise<WritingHistoryChapter[]> {
  const dir = join(bookDir, "chapters");
  const files = await bookFs.readdir(dir).catch(() => [] as string[]);
  const selected = files.map(file => ({ file, chapter: Number(/^(\d+)(?:[-_.]|$)/.exec(file)?.[1]) }))
    .filter(item => item.file.endsWith(".md") && Number.isInteger(item.chapter) && item.chapter > 0 && item.chapter < currentChapter)
    .sort((a, b) => b.chapter - a.chapter || a.file.localeCompare(b.file))
    .slice(0, count).reverse();
  // 前文只是写作参考。某一章读不出来（对象存储抖动、文件刚被删）时跳过它，
  // 不能让「读参考资料」把当前章的生成整个打掉——被替换掉的 loadRecentChapters
  // 是整体 try/catch 返回空串的，这条容错不能在重构里丢。
  const chapters = await Promise.all(selected.map(async item => ({
    chapter: item.chapter,
    content: await bookFs.readFile(join(dir, item.file), "utf-8").catch(() => ""),
  })));
  return chapters.filter(item => item.content.trim());
}

export async function collectWritingStyleSources(bookDir: string, language: "zh" | "en"): Promise<ContextSource[]> {
  const styleGuide = await bookFs.readFile(join(bookDir, "story", "style_guide.md"), "utf-8").catch(() => "");
  const sources: ContextSource[] = [];
  if (styleGuide.trim() && styleGuide.trim() !== "(文件尚未创建)") sources.push({
    source: "story/style_guide.md",
    reason: language === "en" ? "The book's existing style guide and expression examples." : "本书已有文风指南与表达示例。",
    excerpt: styleGuide,
  });
  // 二创二级挂载件：母本表达例证 / 续作终局状态卡。都在挂载上限内的小文件，有就跟着
  // 指南一起进上下文，没有就什么都不发生——纯原创书零开销。
  const examples = await bookFs.readFile(join(bookDir, "story", "style_guide.examples.md"), "utf-8").catch(() => "");
  if (examples.trim()) sources.push({
    source: "story/style_guide.examples.md",
    reason: language === "en"
      ? "Mother-book prose samples: dialogue, pacing, end-of-chapter hooks. Learn the expression only — never copy characters, plot or sentences."
      : "母本表达例证：对话/叙事/章尾钩子怎么写。只学表达，不搬人物、情节与原句。",
    excerpt: examples,
  });
  const finale = await bookFs.readFile(join(bookDir, "story", "source_finale.md"), "utf-8").catch(() => "");
  if (finale.trim()) sources.push({
    source: "story/source_finale.md",
    reason: language === "en"
      ? "Mother-book finale facts: canon before the divergence point. Settle them before planning; branch lines must not pose as canon."
      : "母本终局状态卡：分歧点之前的正史事实。立新主线前先结算；支线不得冒充正史。",
    excerpt: finale,
  });
  return sources;
}

/** Persist proof of the prepared input, without copying prompts/manuscripts into logs. */
export async function saveWritingPreflightTrace(bookDir: string, preflight: ReturnType<typeof prepareWritingPreflight>, systemPrompt: string, userPrompt: string): Promise<void> {
  const dir = join(bookDir, "story", "runtime");
  await bookFs.mkdir(dir, { recursive: true });
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  await bookFs.writeFile(join(dir, `chapter-${String(preflight.trace.chapter).padStart(4, "0")}.writing-preflight.json`), JSON.stringify({
    ...preflight.trace,
    systemPromptSha256: digest(systemPrompt),
    userPromptSha256: digest(userPrompt),
    systemPromptCharacters: systemPrompt.length,
    userPromptCharacters: userPrompt.length,
  }, null, 2), "utf-8");
}
