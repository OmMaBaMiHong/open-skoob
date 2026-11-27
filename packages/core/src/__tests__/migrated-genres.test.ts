import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readGenreProfile } from "../agents/rules-reader.js";

/* 相对本文件定位，不用 `process.cwd()` —— 从仓库根跑 vitest 时 cwd 是根目录，
   而 genres/ 在 packages/core 下，整个文件会在收集阶段就 ENOENT。 */
const GENRES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "genres");

// 流派清单从 genres/ 目录动态派生:新增流派文件即自动纳入解析回归,
// 避免硬编码清单与目录漂移。
function listGenreIds(): string[] {
  return readdirSync(GENRES_DIR)
    .filter((file) => file.endsWith(".md"))
    .map((file) => file.replace(/\.md$/, ""))
    .sort();
}

// 尚未携带机器可读 frontmatter(id:/chapterTypes: 等)的草稿文件:
// 不参与解析断言,但在此显式登记防止悄悄腐烂。
// 2026-09-02：无限流已补齐 frontmatter（id/chapterTypes/category），
// 此清单回到空——再有流派缺 frontmatter 时这里会红。
const KNOWN_DRAFTS: string[] = [];

function hasMachineReadableFrontmatter(id: string): boolean {
  const head = readFileSync(join(GENRES_DIR, `${id}.md`), "utf-8").split("\n", 20).join("\n");
  return /^id:\s*\S/m.test(head);
}

describe("Niubix genre migration", () => {
  const allIds = listGenreIds();
  const parseableIds = allIds.filter((id) => !KNOWN_DRAFTS.includes(id) && hasMachineReadableFrontmatter(id));

  it("loads every migrated genre through the Skoob profile parser", async () => {
    expect(parseableIds.length).toBeGreaterThan(0);

    const profiles = await Promise.all(
      parseableIds.map((id) => readGenreProfile(process.cwd(), id)),
    );

    expect(profiles).toHaveLength(parseableIds.length);
    expect(profiles.map(({ profile }) => profile.id)).toEqual(parseableIds);
    expect(profiles.every(({ body }) => body.length > 0)).toBe(true);
  });

  it("keeps the known-draft registry accurate", () => {
    const actualDrafts = allIds.filter((id) => !hasMachineReadableFrontmatter(id));
    expect(actualDrafts).toEqual(KNOWN_DRAFTS.filter((draft) => allIds.includes(draft)));
  });
});
