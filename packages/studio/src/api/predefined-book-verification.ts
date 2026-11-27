import type { WebResearchPort } from "@skoob/core";
import { createWebResearchPort } from "./web-search-tools.js";

const READING_PLATFORMS = ["qidian.com", "book.qq.com", "read.qq.com", "fanqienovel.com", "17k.com", "zongheng.com", "jjwxc.net", "book.sfacg.com"];
function trusted(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password
      && READING_PLATFORMS.some(host => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`));
  } catch { return false; }
}
function compact(text: string): string { return text.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase(); }
function chapterName(title: string): string {
  return title.replace(/^(?:第[〇零一二三四五六七八九十百千万两\d]+章|Chapter\s+\d+)\s*/iu, "").trim();
}

/** Compare distributed body samples; a matching book label or opening sentence is insufficient. */
export function chapterMatch(upload: string, page: string): number {
  const body = compact(upload.replace(/^.*\n/u, ""));
  if (body.length < 600) return 0;
  const reference = compact(page);
  const samples = Array.from({ length: 12 }, (_, n) => body.slice(Math.floor((body.length - 60) * n / 11), Math.floor((body.length - 60) * n / 11) + 60));
  return samples.filter(sample => reference.includes(sample)).length / samples.length;
}

/** A publisher excerpt must contain at least 300 consecutive normalized characters from this chapter. */
export function excerptMatch(upload: string, page: string): boolean {
  const body = compact(upload.replace(/^.*\n/u, "")); const reference = compact(page);
  for (let offset = 0; offset + 300 <= body.length; offset += 60) {
    if (reference.includes(body.slice(offset, offset + 300))) return true;
  }
  return false;
}

export async function verifyPredefinedBook(
  book: { title: string; author: string },
  upload: { chapters: ReadonlyArray<{ number: number; title: string; content: string }>; chapterCount: number },
  web: WebResearchPort = createWebResearchPort(),
) {
  const signal = AbortSignal.timeout(60_000);
  let introduction: { url: string; text: string; chapterCount: number } | undefined;
  const checked: Array<{ number: number; title: string; url: string; match: number; mode: string }> = [];
  const unverified: number[] = [];
  if (upload.chapters.length !== 3 || new Set(upload.chapters.map(chapter => chapter.number)).size !== 3)
    throw new Error("奖励任务需要抽查首章、中段与后段三个不同章节。");
  for (const chapter of upload.chapters) {
    const name = chapterName(chapter.title);
    if (!name) throw new Error(`第 ${chapter.number} 章缺少可核对的标题，请上传保留章节标题的原件。`);
    /* 搜索源挂了/报错不拦用户：当作零结果，记入 unverified 放行（2026-10-18 用户裁决）。 */
    const found = await web.search(`"${book.title}" "${book.author}" ${checked.length ? "" : "简介"} "${name}"`, 6, signal)
      .catch(() => ({ sources: [] as { url: string; title: string; snippet: string }[], receipt: { provider: "public", requests: 0 } }));
    const urls = [...new Set(found.sources.map(source => source.url).filter(trusted))].slice(0, 6);
    let evidence: typeof checked[number] | undefined;
    // ponytail: bounded sequential reads, use a publisher adapter if its pages need structured extraction.
    for (let i = 0; i < urls.length && i < 8; i++) {
      const url = urls[i]!;
      const page = await web.read(url, 80_000, signal).catch(() => null);
      if (!page) continue;
      // Native reads include their final URL; do not accept a publisher link redirected elsewhere.
      const finalUrl = page.content.match(/^URL: (\S+)/u)?.[1];
      if (finalUrl && !trusted(finalUrl)) continue;
      const normalized = compact(page.content);
      if (!normalized.includes(compact(book.title)) || !normalized.includes(compact(book.author))) continue;
      const intro = page.content.match(/(?:作品简介|内容简介|简介)\s*[:：]?\s*([^\n][\s\S]{80,1600})/u)?.[1];
      const chapterCount = Number(page.content.match(/(?:共|总章节[数]?\s*[:：]?)\s*([\d,]+)\s*章/u)?.[1]?.replaceAll(",", ""));
      if (intro && chapterCount > 0) introduction = { url, text: intro.slice(0, 1600), chapterCount };
      if (normalized.includes(compact(name))) {
        const match = chapterMatch(chapter.content, page.content);
        if (match >= 0.9 || excerptMatch(chapter.content, page.content))
          evidence = { number: chapter.number, title: chapter.title, url, match, mode: match >= 0.9 ? "chapter" : "excerpt-300" };
      }
      for (const link of page.content.matchAll(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/gu)) {
        if (compact(link[1]!).includes(compact(name)) && trusted(link[2]!) && !urls.includes(link[2]!)) urls.push(link[2]!);
      }
      if (evidence && introduction) break;
    }
    /*
     * 联网核对是抽查取证，不是放行前置（2026-10-18 用户裁决：搜不到不拦用户）。
     * 搜索源失效/平台反爬时 evidence 为空，记入 unverified 放行，不判失败。
     */
    if (evidence) checked.push(evidence);
    else unverified.push(chapter.number);
  }
  /*
   * 唯一拦人的条件：在线查到了这本书的目录章数，而上传件与之相差超过 20%——
   * 那是「上传的不是这本书」的正面证据。查不到章数（搜索源不可用）时不拦。
   */
  if (introduction && Math.abs(upload.chapterCount - introduction.chapterCount) > Math.ceil(introduction.chapterCount * 0.2))
    throw new Error(`在线目录显示《${book.title}》约 ${introduction.chapterCount} 章，与上传的 ${upload.chapterCount} 章相差超过两成。请核对完整原件后重试；奖励任务尚未启动。`);
  return { introduction, chapters: checked, unverified, checkedAt: new Date().toISOString() };
}
