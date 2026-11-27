/**
 * 资产分类回填：把分类写进 asset.category_slug，图谱命名空间写进 asset.graph_id。
 *
 * ① 流派（45）：category 在 packages/core/genres/<slug>.md 的 frontmatter 里
 *    （Niubix 参数块，44/45 有；other.md 没有 → 留空，如实不造）。
 *    graph_id = slug：与 Neo4j SourceBook 同一套命名空间约定，后续图实体从 PG 对齐。
 * ② 智能体模板（10）：md 里没有分类，按语义映射到智能体九类。
 * ③ 模板书（211）：graph_id = slug（与 SourceBook/拆书图谱命名空间一致）。
 *
 * 用法（幂等）：
 *   cd packages/core && npx tsx --env-file=../../.env scripts/backfill-asset-category.mts
 */
import { readdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const GENRES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../genres");

/** 智能体模板 → 智能体九类（asset_category kind='agent' 的 slug）。 */
const AGENT_CATEGORY: Readonly<Record<string, string>> = {
  "agent-protagonist": "protagonist",
  "agent-dark": "protagonist",
  "agent-mentor": "ally_mentor",
  "agent-love": "ally_mentor",
  "agent-rival": "antagonist",
  "agent-villain": "antagonist",
  "agent-leader": "faction_leader",
  "agent-trickster": "specialist",
  "agent-comic": "supporting",
  "agent-mascot": "supporting",
};

/** md frontmatter 里的 `category: xxx`。 */
async function mdCategory(slug: string): Promise<string | null> {
  try {
    const raw = await readFile(join(GENRES_DIR, `${slug}.md`), "utf-8");
    return raw.match(/^category:\s*(\S+)\s*$/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const pg = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });

  // ── 流派 ──
  const genres = (await pg.query<{ slug: string }>(
    `SELECT slug FROM asset WHERE type = 'genre' ORDER BY id`,
  )).rows;
  let genreHit = 0;
  for (const g of genres) {
    const category = await mdCategory(g.slug);
    await pg.query(
      `UPDATE asset SET category_slug = $2, graph_id = $3, updated_at = now() WHERE slug = $1`,
      [g.slug, category, g.slug],
    );
    if (category) genreHit += 1;
    else console.log(`  · 流派 ${g.slug}：md 无 category，category_slug 留空`);
  }
  console.log(`流派：${genreHit}/${genres.length} 已回填 category，graph_id=slug`);

  // ── 智能体模板 ──
  for (const [slug, category] of Object.entries(AGENT_CATEGORY)) {
    const r = await pg.query(
      `UPDATE asset SET category_slug = $2, updated_at = now()
       WHERE slug = $1 AND type = 'agent'`,
      [slug, category],
    );
    if (r.rowCount === 0) console.log(`  · 智能体 ${slug}：库里没有，跳过`);
  }
  console.log(`智能体模板：${Object.keys(AGENT_CATEGORY).length} 条映射已应用`);

  // ── 模板书：graph_id = slug（SourceBook 命名空间）──
  const books = await pg.query(
    `UPDATE asset SET graph_id = slug, updated_at = now()
     WHERE type = 'book' AND graph_id IS NULL`,
  );
  console.log(`模板书：${books.rowCount} 本 graph_id 已补`);

  await pg.end();
}

main().then(
  () => process.exit(0),
  (e) => { console.error(e); process.exit(1); },
);
