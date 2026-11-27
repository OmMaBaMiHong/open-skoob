/**
 * 大纲文件的读取口。
 *
 * 书的目录结构：
 *   story/outline/story_frame.md   世界观骨架
 *   story/outline/volume_map.md    卷图
 *   story/roles/主要角色/*.md       角色卡（次要角色同理）
 *
 * 这里曾经还有一套「扁平旧布局」的回退（story_bible.md / volume_outline.md /
 * character_matrix.md）。两套布局并存意味着每个读取点都要判一次「这本书是哪种」，
 * 而写入侧还要同时产出两份 —— 已经删掉，只剩上面这一种。
 */

import { readFile, readdir, access } from "../state/book-fs.js";
import { join, basename } from "node:path";
import { getBookPersistence } from "../state/book-persistence.js";
// 书内文件走门面：底下是 PG + 对象存储，不落本机盘。
import { bookFs } from "../state/book-fs.js";

/**
 * Whether a book's architect foundation is fully written on disk. A long
 * architect run (especially on a stronger model) can outlive the in-memory
 * create-status tracking — or the server can restart mid-run — leaving the
 * status endpoint with no entry. Checking disk lets create-status answer
 * "ready" truthfully instead of an ambiguous 404 that reads as "failed".
 *
 * "Complete" mirrors the five sections the architect must emit
 * (story_frame / volume_map / book_rules / pending_hooks / roles); a half-built
 * book that is missing any of these is NOT ready.
 */
export async function isBookFoundationComplete(bookDir: string): Promise<boolean> {
    // 书配置在 PG book 表，单独判存在；其余仍是门面键。
    if (!(await getBookPersistence().loadBook(basename(bookDir)).catch(() => null))) return false;
    const required = [
      join(bookDir, "story", "outline", "story_frame.md"),
    join(bookDir, "story", "outline", "volume_map.md"),
    join(bookDir, "story", "book_rules.md"),
    join(bookDir, "story", "pending_hooks.md"),
  ];
  for (const path of required) {
    try {
      await bookFs.access(path);
    } catch {
      return false;
    }
  }
  // Roles must exist via EITHER source the runtime actually reads: a character
  // sheet under the new roles/<tier>/ dir, OR the legacy character_matrix.md
  // (readCharacterContext falls back to it). The architect routinely persists
  // roles to character_matrix.md, so requiring the roles/ dir alone falsely
  // reported a complete book as "missing".
  for (const tier of ["主要角色", "major", "次要角色", "minor"]) {
    try {
      const entries = await bookFs.readdir(join(bookDir, "story", "roles", tier));
      if (entries.some((file) => file.endsWith(".md"))) return true;
    } catch {
      // Try the next locale/tier directory.
    }
  }
  try {
    const matrix = await bookFs.readFile(join(bookDir, "story", "character_matrix.md"), "utf-8");
    if (hasLegacyCharacterMatrixRoles(matrix)) return true;
  } catch {
    // No legacy matrix either.
  }
  return false;
}

function hasLegacyCharacterMatrixRoles(content: string): boolean {
  const normalized = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.includes("兼容提示"))
    .filter((line) => !line.includes("story/roles/"))
    .filter((line) => !/^\(?(?:none|无|暂无)\)?$/i.test(line));

  return normalized.some((line) => {
    const match = /^#{2,}\s+(.+)$/.exec(line);
    if (!match) return false;
    const title = match[1].trim().replace(/[*`#]/g, "");
    return !/^(主要角色|次要角色|major roles?|minor roles?|characters?|角色矩阵)$/i.test(title);
  });
}

async function readOr(path: string, fallback: string): Promise<string> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return fallback;
  }
}

/** Read story_frame.md, falling back to legacy story_bible.md. */
export async function readStoryFrame(
  bookDir: string,
  fallbackPlaceholder: string = "",
): Promise<string> {
  return readOr(join(bookDir, "story", "outline", "story_frame.md"), fallbackPlaceholder);
}

export async function readVolumeMap(
  bookDir: string,
  fallbackPlaceholder: string = "",
): Promise<string> {
  return readOr(join(bookDir, "story", "outline", "volume_map.md"), fallbackPlaceholder);
}

/** Read the rhythm principles file (zh or en variant). */
export async function readRhythmPrinciples(bookDir: string): Promise<string> {
  const zhPath = join(bookDir, "story", "outline", "节奏原则.md");
  const enPath = join(bookDir, "story", "outline", "rhythm_principles.md");

  const zh = await readOr(zhPath, "");
  if (zh.trim()) return zh;
  return readOr(enPath, "");
}

export interface RoleCard {
  readonly tier: "major" | "minor";
  readonly name: string;
  readonly content: string;
}

/**
 * Read the roles/ directory. Returns [] when no roles are present (e.g. old
 * books still on character_matrix.md).
 */
export async function readRoleCards(bookDir: string): Promise<ReadonlyArray<RoleCard>> {
  const rolesRoot = join(bookDir, "story", "roles");
  const majorDirZh = join(rolesRoot, "主要角色");
  const minorDirZh = join(rolesRoot, "次要角色");
  const majorDirEn = join(rolesRoot, "major");
  const minorDirEn = join(rolesRoot, "minor");

  const cards: RoleCard[] = [];
  await Promise.all([
    collectRoleDir(majorDirZh, "major", cards),
    collectRoleDir(minorDirZh, "minor", cards),
    collectRoleDir(majorDirEn, "major", cards),
    collectRoleDir(minorDirEn, "minor", cards),
  ]);
  return cards;
}

async function collectRoleDir(
  dir: string,
  tier: "major" | "minor",
  out: RoleCard[],
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  const reads = entries
    .filter((entry) => entry.endsWith(".md"))
    .map(async (entry) => {
      const content = await readOr(join(dir, entry), "");
      if (!content.trim()) return;
      out.push({
        tier,
        name: entry.replace(/\.md$/, ""),
        content,
      });
    });
  await Promise.all(reads);
}

/**
 * Render role cards in a format compatible with downstream consumers that
 * previously expected character_matrix.md prose. When no role cards exist,
 * returns the legacy character_matrix.md content or the placeholder.
 */
export async function readCharacterContext(
  bookDir: string,
  fallbackPlaceholder: string = "",
): Promise<string> {
  const cards = await readRoleCards(bookDir);
  if (cards.length > 0) {
    const groups: Record<"major" | "minor", RoleCard[]> = { major: [], minor: [] };
    for (const card of cards) groups[card.tier].push(card);

    const render = (tierCards: RoleCard[], heading: string): string => {
      if (tierCards.length === 0) return "";
      const sections = tierCards.map((card) => `### ${card.name}\n\n${card.content.trim()}`);
      return `## ${heading}\n\n${sections.join("\n\n")}`;
    };

    const blocks = [
      render(groups.major, "主要角色 / Major characters"),
      render(groups.minor, "次要角色 / Minor characters"),
    ].filter(Boolean);

    return blocks.join("\n\n");
  }

  // roles/ 是空的（还没建过角色卡）。
  return fallbackPlaceholder;
}

// ---------------------------------------------------------------------------
// Phase 5 consolidation: current_state.md initial fallback
//
// After architect consolidation (7→5 sections), current_state.md is seeded
// with a tiny placeholder at book creation. Real content only arrives once
// the consolidator has appended output from chapter 1 onward. Readers that
// previously relied on architect-provided initial state (writer phase-1
// creative prompt, continuity, chapter-analyzer, reviser, composer) should
// substitute a derived initial-state block when the seed placeholder is all
// that's on disk — otherwise the "## 当前状态卡" block in prompts degenerates
// into a meta note about runtime append behaviour.
// ---------------------------------------------------------------------------

/**
 * Marker substring emitted by architect.writeFoundationFiles when seeding
 * current_state.md. Its presence is how readers detect "nothing real yet".
 */
const CURRENT_STATE_SEED_MARKERS = [
  "建书时占位",
  "Seeded at book creation",
];

export function isCurrentStateSeedPlaceholder(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  // Heuristic: short file AND contains one of the seed markers.
  if (trimmed.length > 600) return false;
  return CURRENT_STATE_SEED_MARKERS.some((marker) => trimmed.includes(marker));
}

function extractCurrentStateFromRole(content: string): string | null {
  // Accept both zh (`## 当前现状`) and en (`## Current_State` / `## Current State`).
  const pattern = /^##\s*(?:当前现状|Current[_\s]?State)[^\n]*$/im;
  const match = content.match(pattern);
  if (!match || match.index === undefined) return null;
  const after = content.slice(match.index + match[0].length);
  // Cut at next `## ` heading (same or higher level).
  const nextHeading = after.search(/^##\s/m);
  const raw = nextHeading >= 0 ? after.slice(0, nextHeading) : after;
  const text = raw.trim();
  return text.length > 0 ? text : null;
}

function extractSeedHooksFromPendingHooks(raw: string): string[] {
  if (!raw.trim()) return [];
  const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);
  const seedRows: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("|")) continue;
    if (/^\|\s*-/.test(line)) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 2) continue;
    if (cells[0]?.toLowerCase() === "hook_id" || cells[0] === "hookId") continue;
    const startCh = Number.parseInt(cells[1] ?? "", 10);
    if (!Number.isFinite(startCh) || startCh !== 0) continue;
    // cells[2] type, cells[5] expected payoff, last cell notes
    const notes = cells[cells.length - 1] ?? "";
    const summary = [cells[0], cells[2], notes].filter(Boolean).join(" · ");
    if (summary) seedRows.push(summary);
  }
  return seedRows;
}

/**
 * Read current_state.md; when the file is only a seed placeholder (chapter 0,
 * before consolidator has appended anything), derive an initial-state block
 * from roles/*.Current_State + pending_hooks startChapter=0 rows so callers
 * still have substantive content to feed into writer / analyzer prompts.
 */
export async function readCurrentStateWithFallback(
  bookDir: string,
  fallbackPlaceholder: string = "",
): Promise<string> {
  const storyDir = join(bookDir, "story");
  const currentStatePath = join(storyDir, "current_state.md");
  const raw = await readOr(currentStatePath, "");

  if (!isCurrentStateSeedPlaceholder(raw)) {
    return raw;
  }

  const [cards, pendingHooks] = await Promise.all([
    readRoleCards(bookDir),
    readOr(join(storyDir, "pending_hooks.md"), ""),
  ]);

  const roleLines = cards
    .map((card) => {
      const state = extractCurrentStateFromRole(card.content);
      if (!state) return null;
      const tierLabel = card.tier === "major" ? "主要" : "次要";
      return `- ${card.name}（${tierLabel}）：${state.replace(/\s+/g, " ")}`;
    })
    .filter((line): line is string => line !== null);

  const hookLines = extractSeedHooksFromPendingHooks(pendingHooks);

  if (roleLines.length === 0 && hookLines.length === 0) {
    return raw.trim() ? raw : fallbackPlaceholder;
  }

  const parts: string[] = ["# 初始状态（第 0 章，由 roles + 种子伏笔派生）"];
  if (roleLines.length > 0) {
    parts.push("\n## 角色初始位置 / 处境");
    parts.push(...roleLines);
  }
  if (hookLines.length > 0) {
    parts.push("\n## 种子伏笔（startChapter = 0）");
    parts.push(...hookLines.map((line) => `- ${line}`));
  }
  return parts.join("\n");
}
