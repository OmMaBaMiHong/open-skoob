/**
 * 书的索引目录跟着书的记录走；存量 skill 迁成只存链接的 v3。
 *
 * 真库（隔离 schema，跑全套迁移，含 103）；对象存储用替身——这里测的是
 * 「链接登记在哪、skill 里还剩什么」，不是 S3 客户端。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSourceLocator } from "@skoob/core";
import { queryStrict, readNovelLocator, saveNovelLocator } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { migrateNovelSkillsToLocators } from "./novel-source-migration.js";

const objects = vi.hoisted(() => new Map<string, string>());
vi.mock("@skoob/core/db", async (original) => ({
  ...await original<typeof import("@skoob/core/db")>(),
  readLocatedObject: async (key: string) => objects.get(key) ?? null,
}));
vi.mock("./skill-archive.js", () => ({ backupSkill: async () => ({ ok: true, uploaded: 0, skipped: true }) }));

const SOURCE = "mogate-src";
const REVISION = "b".repeat(64);
const SKILL_ID = `novel-source-${SOURCE}-${REVISION.slice(0, 12)}`;
const INDEX_KEY = `tianwang/sources/${SOURCE}/analysis-book/story/index/tianwang-index.v2.json`;

function v2Skill(): Record<string, unknown> {
  return {
    id: SKILL_ID, name: "魔门 Skill", description: "可查询的小说全书索引", whenToUse: "二创", source: "project",
    triggers: [], sessionKinds: [], promptPacks: [], toolHints: [], contextNeeds: [],
    body: [
      "查询走图谱：",
      `- 本书图谱 graphId=${SOURCE}，实体/章节/卷/设定都在图谱里，用图谱查询工具按需取。`,
      `- 全书索引 bookPath=books/${SOURCE}，章节目录/原文证据走索引。`,
    ].join("\n"),
    kind: "novel-source", version: 2, sourceBookId: SOURCE, bookPath: `books/${SOURCE}`, graphId: SOURCE,
    license: "licensed", genre: "仙侠", sourceRevision: REVISION, indexRevision: REVISION,
    capabilities: ["query-index"], queryScope: { maxEvidenceCharactersPerCall: 4000, maxResultsPerCall: 8 },
    summary: {
      style: {}, worldview: { era: "", setting: "魔门", socialOrder: "", powerSystem: "", coreConflict: "", hardRules: [] },
      volumes: [], cycles: [], agents: new Array(50).fill(null).map((_, i) => ({ name: `角色${i}` })), settings: [], outlines: [], relations: [],
    },
  };
}

let pg: PgCatalogSchema;

beforeAll(async () => {
  pg = await createPgCatalogSchema("novel_locator");
  await queryStrict(
    `INSERT INTO tianwang_source (source_id, title, author, source_encoding, original_sha256, canonical_sha256, original_file_name, chapter_count)
     VALUES ($1, '魔门', '作者', 'utf-8', $2, $2, '魔门.txt', 3)`, [SOURCE, REVISION]);
}, 60_000);

afterAll(async () => { if (pg) await pg.cleanup(); });

beforeEach(async () => {
  objects.clear();
  objects.set(INDEX_KEY, JSON.stringify({ bookId: SOURCE, sourceRevision: REVISION }));
  await queryStrict(`UPDATE tianwang_source SET locator = NULL, state = 'undeconstructed' WHERE source_id = $1`, [SOURCE]);
  await queryStrict(`DELETE FROM asset WHERE type = 'skill' AND slug = $1`, [SKILL_ID]);
  const [asset] = await queryStrict<{ id: string }>(
    `INSERT INTO asset (type, slug, title, visibility, review_status) VALUES ('skill', $1, '魔门 Skill', 'public', 'approved') RETURNING id::text`, [SKILL_ID]);
  await queryStrict(`INSERT INTO asset_content (asset_id, path, content) VALUES ($1, 'SKILL.md', $2), ($1, 'novel-skill.json', $3)`,
    [asset!.id, `---\nid: ${SKILL_ID}\nbookPath: books/${SOURCE}\n---\n旧正文`, JSON.stringify(v2Skill())]);
});

async function skillFiles(): Promise<Record<string, string>> {
  const [asset] = await queryStrict<{ id: string }>(`SELECT id::text FROM asset WHERE type = 'skill' AND slug = $1`, [SKILL_ID]);
  const rows = await queryStrict<{ path: string; content: string }>(`SELECT path, content FROM asset_content WHERE asset_id = $1`, [asset!.id]);
  return Object.fromEntries(rows.map((row) => [row.path, row.content]));
}

describe("书的索引目录", () => {
  it("登记在母本记录上，同时把母本标成已拆完", async () => {
    const locator = buildSourceLocator({ sourceId: SOURCE, indexRevision: REVISION, graphId: SOURCE, originalFileName: "魔门.txt", skill: SKILL_ID });
    await saveNovelLocator(locator);
    expect(await readNovelLocator("source", SOURCE)).toEqual(locator);
    const [row] = await queryStrict<{ state: string }>(`SELECT state FROM tianwang_source WHERE source_id = $1`, [SOURCE]);
    expect(row!.state).toBe("deconstructed");
  });

  it("记录不存在就报错，不静默丢掉链接", async () => {
    await expect(saveNovelLocator(buildSourceLocator({ sourceId: "no-such-src", indexRevision: REVISION, graphId: "x" })))
      .rejects.toThrow(/记录不存在/u);
  });
});

describe("存量 skill 迁移", () => {
  it("v2 → v3：skill 只剩链接，书记录上登记目录", async () => {
    const result = await migrateNovelSkillsToLocators("/tmp");
    expect(result).toMatchObject({ skills: 1, rewritten: 1, located: 1, failures: [] });

    const files = await skillFiles();
    const skill = JSON.parse(files["novel-skill.json"]!) as Record<string, unknown>;
    expect(skill.version).toBe(3);
    expect(skill.locator).toEqual({ kind: "source", id: SOURCE });
    expect(skill).not.toHaveProperty("summary");
    expect(skill).not.toHaveProperty("bookPath");
    expect(String(skill.body)).not.toContain("bookPath");
    expect(String(skill.body)).toContain("read_novel_evidence");
    expect(files["SKILL.md"]).not.toContain("bookPath");
    expect(files["novel-skill.json"]!.length).toBeLessThan(4_000);

    expect(await readNovelLocator("source", SOURCE)).toMatchObject({
      skill: SKILL_ID, graphId: SOURCE, indexRevision: REVISION, rag: { chapters: `book:${SOURCE}:chapters` },
      chapterIndex: INDEX_KEY, original: `tianwang/sources/${SOURCE}/original/魔门.txt`,
    });
  });

  it("幂等：再跑一遍什么都不改", async () => {
    await migrateNovelSkillsToLocators("/tmp");
    expect(await migrateNovelSkillsToLocators("/tmp")).toMatchObject({ rewritten: 0, located: 0, failures: [] });
  });

  it("章节索引与 skill 修订号对不上：记失败，不登记错的链接，也不改 skill", async () => {
    objects.set(INDEX_KEY, JSON.stringify({ bookId: SOURCE, sourceRevision: "c".repeat(64) }));
    const result = await migrateNovelSkillsToLocators("/tmp");
    expect(result.failures).toEqual([expect.stringMatching(/修订号/u)]);
    expect(await readNovelLocator("source", SOURCE)).toBeNull();
    expect(JSON.parse((await skillFiles())["novel-skill.json"]!).version).toBe(2);
  });
});
