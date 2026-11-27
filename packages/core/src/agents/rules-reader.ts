import { readFile as readFileManaged, readdir } from "../state/book-fs.js";
import { getBookPersistence } from "../state/book-persistence.js";
import { readdir as readdirReal } from "node:fs/promises";
import { readFile as readFileReal } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseGenreProfile, type ParsedGenreProfile } from "../models/genre-profile.js";
import { parseBookRules, tryParseBookRulesFrontmatter, type ParsedBookRules } from "../models/book-rules.js";
import { BookConfigSchema } from "../models/book.js";
import { currentChapterStageMaterials } from "./chapter-stage-materials.js";

const BUILTIN_GENRES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../genres");

async function tryReadFile(read: (path: string) => Promise<string>, path: string): Promise<string | null> {
  try {
    return await read(path);
  } catch {
    return null;
  }
}

async function tryReadText(path: string): Promise<string | null> {
  try {
    return await readFileReal(path, "utf-8");
  } catch {
    return null;
  }
}

/**
 * Load genre profile. Lookup order:
 * 1. Project-level: {projectRoot}/genres/{genreId}.md
 * 2. Built-in:     packages/core/genres/{genreId}.md
 * 3. Fallback:     built-in other.md
 */
export async function readGenreProfile(
  projectRoot: string,
  genreId: string,
): Promise<ParsedGenreProfile> {
  const snapshot = currentChapterStageMaterials();
  if (snapshot?.projectRoot === projectRoot && snapshot.genreId === genreId) return snapshot.genre;
  const projectPath = join(projectRoot, "genres", `${genreId}.md`);
  const builtinPath = join(BUILTIN_GENRES_DIR, `${genreId}.md`);
  const fallbackPath = join(BUILTIN_GENRES_DIR, "other.md");

  /*
   * 内置流派随代码发布，必须读真实文件：包内路径里恰好有 `genres` 段，
   * 走门面会被路由进对象存储（生产配了 S3 时读到的永远是空）。
   * 项目级流派才是受管内容，继续走门面。
   */
  const raw =
    (await tryReadFile(readFileManaged, projectPath)) ??
    (await tryReadText(builtinPath)) ??
    (await tryReadText(fallbackPath));

  if (!raw) {
    throw new Error(`Genre profile not found for "${genreId}" and fallback "other.md" is missing`);
  }

  return parseGenreProfile(raw);
}

/**
 * List all available genre profiles (project-level + built-in, deduped).
 * Returns array of { id, name, source, category?, badge?, summary? }.
 * category/badge/summary 来自正文 Niubix 参数块（真实数据），没有的流派留空。
 */
export async function listAvailableGenres(
  projectRoot: string,
): Promise<ReadonlyArray<{
  readonly id: string; readonly name: string; readonly source: "project" | "builtin";
  readonly category?: string; readonly badge?: string; readonly summary?: string;
}>> {
  const results = new Map<string, {
    id: string; name: string; source: "project" | "builtin";
    category?: string; badge?: string; summary?: string;
  }>();

  const collect = async (dir: string, source: "project" | "builtin") => {
    // 内置目录随代码发布，整条链路（列举+读取）走真实文件系统；项目级走门面。
    const list = source === "builtin" ? readdirReal : readdir;
    const readOne = source === "builtin" ? tryReadText : (path: string) => tryReadFile(readFileManaged, path);
    const files = await list(dir);
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const id = file.replace(/\.md$/, "");
      const raw = await readOne(join(dir, file));
      if (!raw) continue;
      try {
        const { profile } = parseGenreProfile(raw);
        results.set(id, {
          id, name: profile.name, source,
          ...(profile.category ? { category: profile.category } : {}),
          ...(profile.badge ? { badge: profile.badge } : {}),
          ...(profile.summary ? { summary: profile.summary } : {}),
        });
      } catch (error) {
        // 单个流派文件损坏不能拖垮整个流派库——跳过一次只是少一个，
        // 中止循环是剩下几十个全消失（无限流.md 缺 id 时就真出过这事）。
        console.warn(
          `[genres] 跳过无法解析的流派文件 ${file}：`
          + `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  // Built-in genres first
  try {
    await collect(BUILTIN_GENRES_DIR, "builtin");
  } catch { /* no builtin dir */ }

  // Project-level genres override
  try {
    await collect(join(projectRoot, "genres"), "project");
  } catch { /* no project genres dir */ }

  return [...results.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Return the path to the built-in genres directory. */
export function getBuiltinGenresDir(): string {
  return BUILTIN_GENRES_DIR;
}

/**
 * Load structured book rules.
 *
 * New books keep the authoritative rules in story/book_rules.md as ordinary
 * Markdown; parseBookRules() extracts the small structured surface the runtime
 * needs and preserves the Markdown as body. Older Phase 5 books may still have
 * YAML frontmatter on outline/story_frame.md with book_rules.md as a shim; that
 * path is legacy fallback only.
 */
export async function readBookRules(bookDir: string): Promise<ParsedBookRules | null> {
  const rulesRaw = await tryReadFile(readFileManaged, join(bookDir, "story/book_rules.md"));
  if (rulesRaw) {
    const parsed = parseBookRules(rulesRaw);
    if (parsed) return parsed;
  }

  const storyFrameRaw = await tryReadFile(readFileManaged, join(bookDir, "story/outline/story_frame.md"));
  if (storyFrameRaw) {
    // Extract just the leading `---\n...\n---` block. Anything after it is
    // outline prose and must NOT leak into ParsedBookRules.body.
    const frontmatterMatch = storyFrameRaw.match(/^\s*(---\s*\n[\s\S]*?\n---\s*)(?:\n|$)/);
    if (frontmatterMatch) {
      // Phase 5 hotfix 3: use the strict parser so a broken YAML block does
      // NOT silently zero out protagonist / prohibitions / genreLock. If the
      // frontmatter is malformed we log and fall through to legacy.
      const parsed = tryParseBookRulesFrontmatter(frontmatterMatch[1], (err) => {
        // eslint-disable-next-line no-console
        console.warn(
          `[rules-reader] story_frame.md frontmatter is malformed at ${bookDir}/story/outline/story_frame.md — falling back to legacy book_rules.md. Error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      if (parsed) return parsed;
      // fall through to legacy fallback below
    }
  }

  if (rulesRaw) {
    // eslint-disable-next-line no-console
    console.warn(
      `[rules-reader] book_rules.md at ${bookDir}/story/book_rules.md is a compat shim and no legacy story_frame frontmatter was parseable — returning null instead of silently zeroing out rules.`,
    );
  }
  return null;
}

export async function readBookLanguage(bookDir: string): Promise<"zh" | "en" | undefined> {
  const snapshot = currentChapterStageMaterials();
  if (snapshot?.book?.dir === bookDir) return snapshot.book.language;
  // 书配置的真相在 PG book 表（book.json 只是历史键名）。
  const stored = (await getBookPersistence().loadBook(basename(bookDir)).catch(() => null)) as
    | { language?: unknown }
    | null;
  if (!stored) return undefined;

  try {
    const parsed = BookConfigSchema.pick({ language: true }).safeParse(stored);
    return parsed.success ? parsed.data.language : undefined;
  } catch {
    return undefined;
  }
}
