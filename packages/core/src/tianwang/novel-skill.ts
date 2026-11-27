import { NovelKnowledge, type NovelSourcePort } from "@skoob/memory/novel-knowledge";
import { UnifiedBookSkillSchema, novelSourceRefOf, type UnifiedBookSkill } from "./template.js";
import { chapterObjectKey } from "./source-locator.js";
export type { NovelGraphPort, NovelNameMatch, NovelGraphLookup, NovelGraphAsset, NovelGraphNeighborhood,
  NovelSourcePort, NovelRagHit } from "@skoob/memory/novel-knowledge";

/** Core owns template parsing and catalog access; memory owns RAG/graph/source retrieval. */
export class TianwangNovelSkillTools extends NovelKnowledge<UnifiedBookSkill> {
  constructor(options: { readonly port: NovelSourcePort }) {
    super(options, { parseSkill: raw => UnifiedBookSkillSchema.parse(raw), sourceRef: novelSourceRefOf, chapterObjectKey });
  }
  async listNovelSkills(ownerId: string | null = null): Promise<ReadonlyArray<{ readonly skillId: string; readonly name: string; readonly sourceBookId: string }>> {
    // 列表只读登记的标题和指针。按授权书目 + C 排序范围索引直查，避免正则全表扫与相关子查询。
    const { queryStrict } = await import("../db/pool.js");
    const books = await queryStrict<{ slug: string; graph_id: string | null }>(
      ownerId
        ? "SELECT slug, graph_id FROM asset WHERE type = 'book' AND (visibility = 'public' OR creator_user_id = $1)"
        : "SELECT slug, graph_id FROM asset WHERE type = 'book' AND visibility = 'public'",
      ownerId ? [ownerId] : [],
    );
    if (!books.length) return [];

    const prefixes = [...new Set(books.flatMap((book) => {
      const key = book.graph_id ?? book.slug;
      const normalized = key.replace(/[._]+/gu, "-");
      return normalized === key ? [key] : [key, normalized];
    }).filter(Boolean))];
    if (!prefixes.length) return [];

    const prefixSet = new Set(prefixes);
    const skillRows: Array<{ id: string; slug: string; title: string }> = [];
    const seenIds = new Set<string>();
    const BATCH = 50;
    for (let i = 0; i < prefixes.length; i += BATCH) {
      const slice = prefixes.slice(i, i + BATCH);
      const clauses: string[] = [];
      const params: string[] = [];
      for (const prefix of slice) {
        const lower = `novel-source-${prefix}-`;
        const upper = `novel-source-${prefix}.`;
        clauses.push(`(slug COLLATE "C" >= $${params.length + 1} AND slug COLLATE "C" < $${params.length + 2})`);
        params.push(lower, upper);
      }
      const rows = await queryStrict<{ id: string; slug: string; title: string }>(
        `SELECT id::text, slug, title FROM asset
         WHERE type = 'skill' AND slug LIKE 'novel-source-%' AND (${clauses.join(" OR ")})
         ORDER BY id`,
        params,
      );
      for (const row of rows) {
        if (seenIds.has(row.id)) continue;
        const match = /^novel-source-(.+)-[0-9a-f]{12}$/u.exec(row.slug);
        if (!match || !prefixSet.has(match[1]!)) continue;
        seenIds.add(row.id);
        skillRows.push(row);
      }
    }
    if (!skillRows.length) return [];

    skillRows.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
    const [contents, bookLinks] = await Promise.all([
      queryStrict<{ asset_id: string }>(
        "SELECT asset_id::text FROM asset_content WHERE asset_id = ANY($1::bigint[]) AND path = 'novel-skill.json'",
        [skillRows.map((row) => row.id)],
      ),
      queryStrict<{ slug: string; skill: string }>(
        "SELECT slug, locator->>'skill' AS skill FROM book WHERE locator->>'skill' = ANY($1::text[])",
        [skillRows.map((row) => row.slug)],
      ),
    ]);
    const validAssets = new Set(contents.map((row) => row.asset_id));
    const bookBySkill = new Map(bookLinks.map((row) => [row.skill, row.slug]));
    return skillRows
      .filter((row) => validAssets.has(row.id))
      .map((row) => ({
        skillId: row.slug,
        name: row.title,
        sourceBookId: bookBySkill.get(row.slug) ?? /^novel-source-(.+)-[0-9a-f]{12}$/u.exec(row.slug)?.[1] ?? row.slug,
      }));
  }

}
