/**
 * 存量迁移：已发布的小说 Skill → 只存链接的 v3，索引目录登记到书的记录上。
 *
 * v2 的 skill 内嵌了整份 summary 快照（最大 7.7MB，发布后与图谱漂移）和一个
 * 磁盘路径 bookPath（线上按它读 /data/books/… 必然 ENOENT）。迁移后：
 *   - 书记录（tianwang_source / book）上有 locator：原文、章节索引、图谱、检索块的链接；
 *   - skill 只剩身份、版本与指向书记录的 locator: {kind, id}。
 *
 * 幂等：已是 v3 且目录一致的跳过。修订号对不上的不写——宁可留着报错，不登记错的链接。
 */
import {
  UnifiedBookSkillSchema,
  buildBookLocator,
  buildSourceLocator,
  renderUnifiedBookSkillFiles,
  type NovelSourceLocator,
  type NovelSourceRef,
  type UnifiedBookSkill,
} from "@skoob/core";
import {
  queryStrict, readLocatedObject, readNovelLocator, readSourceRow, saveNovelLocator, upsertCapability,
} from "@skoob/core/db";
import { backupSkill } from "./skill-archive.js";

export interface NovelSkillMigrationResult {
  readonly skills: number;
  readonly rewritten: number;
  readonly located: number;
  readonly failures: ReadonlyArray<string>;
}

async function inferRef(skill: UnifiedBookSkill): Promise<NovelSourceRef> {
  if (skill.locator) return skill.locator;
  if (await readSourceRow(skill.sourceBookId)) return { kind: "source", id: skill.sourceBookId };
  const books = await queryStrict<{ slug: string }>(`SELECT slug FROM book WHERE slug = $1`, [skill.sourceBookId]);
  if (books[0]) return { kind: "book", id: skill.sourceBookId };
  throw new Error(`找不到 ${skill.sourceBookId} 的书记录（母本与书库都没有）`);
}

async function locatorFor(skill: UnifiedBookSkill, ref: NovelSourceRef): Promise<NovelSourceLocator> {
  const originalFileName = ref.kind === "source" ? (await readSourceRow(ref.id))?.originalFileName : undefined;
  const locator = ref.kind === "source"
    ? buildSourceLocator({ sourceId: ref.id, indexRevision: skill.indexRevision, graphId: skill.graphId, skill: skill.id, ...(originalFileName ? { originalFileName } : {}) })
    : buildBookLocator({ bookId: ref.id, indexRevision: skill.indexRevision, graphId: skill.graphId, skill: skill.id });
  // 链接要真能打开：章节索引在、修订号对得上，才登记。
  const raw = await readLocatedObject(locator.chapterIndex);
  if (raw === null) throw new Error(`章节索引不在对象存储里：${locator.chapterIndex}`);
  const index = JSON.parse(raw) as { sourceRevision?: string };
  if (index.sourceRevision !== skill.indexRevision) {
    throw new Error(`章节索引修订号 ${String(index.sourceRevision).slice(0, 12)} 与 skill ${skill.indexRevision.slice(0, 12)} 不一致`);
  }
  return locator;
}

/** v2 正文里那行磁盘路径换成按工具取数的说明。 */
function rewriteBody(body: string): string {
  return body
    .replace(/^- 本书图谱 graphId=(\S+)，.*$/mu, "- 本书图谱 graphId=$1，人物/设定/循环/大纲/章节都在图谱里，用 read_novel_asset / explore_novel_graph 按需取。")
    .replace(/^- 全书索引 bookPath=.*$/mu, "- 章节原文走 query_novel_index 检索、read_novel_evidence 取证据。");
}

export async function migrateNovelSkillsToLocators(projectRoot: string): Promise<NovelSkillMigrationResult> {
  const assets = await queryStrict<{ id: string; slug: string; title: string; summary: string | null; creator_user_id: string | null; visibility: string }>(
    `SELECT id::text, slug, title, summary, creator_user_id, visibility FROM asset
     WHERE type = 'skill' AND slug LIKE 'novel-source-%' ORDER BY id`, []);
  let rewritten = 0;
  let located = 0;
  const failures: string[] = [];
  for (const asset of assets) {
    try {
      const files = await queryStrict<{ path: string; content: string }>(
        `SELECT path, content FROM asset_content WHERE asset_id = $1 AND path = 'novel-skill.json'`, [asset.id]);
      const raw = files[0]?.content;
      if (!raw) throw new Error("没有 novel-skill.json");
      const skill = UnifiedBookSkillSchema.parse(JSON.parse(raw));
      const ref = await inferRef(skill);

      // 旧形状的目录读不出来就当没登记，按现行格式重登。
      const current = await readNovelLocator(ref.kind, ref.id).catch(() => null);
      if (!current || current.skill !== skill.id || current.indexRevision !== skill.indexRevision || current.graphId !== skill.graphId) {
        await saveNovelLocator(await locatorFor(skill, ref));
        located += 1;
      }

      if (skill.version !== 3 || skill.summary !== undefined || skill.bookPath !== undefined || !skill.locator) {
        const { summary: _summary, bookPath: _bookPath, ...rest } = skill;
        const next = UnifiedBookSkillSchema.parse({ ...rest, version: 3, locator: ref, body: rewriteBody(rest.body) });
        await upsertCapability({
          type: "skill",
          id: asset.slug,
          title: asset.title,
          summary: asset.summary ?? "",
          creatorUserId: asset.creator_user_id,
          visibility: asset.visibility as "private" | "unlisted" | "public",
          files: renderUnifiedBookSkillFiles(next).map((file) => ({ path: file.name, content: file.content })),
        });
        await backupSkill(projectRoot, asset.slug).catch(() => undefined);
        rewritten += 1;
        console.log(`[novel-source] ${asset.slug}：已迁移为只存链接的 v3（${(raw.length / 1024).toFixed(0)}KB → 入口）`);
      }
    } catch (error) {
      failures.push(`${asset.slug}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { skills: assets.length, rewritten, located, failures };
}
