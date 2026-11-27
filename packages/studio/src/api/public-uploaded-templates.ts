import { deconstructionCompletedSql, queryStrict } from "@skoob/core/db";

interface PublicBook {
  id: string; slug: string; title: string; author: string | null;
  summary: string; tags: string[]; cover_url: string | null;
}

interface BookTemplate extends PublicBook {
  graph_id: string | null; source_revision: string | null; cover_key: string | null;
  visibility: string; creator_user_id: string | null; unlock_price_yuan: string;
  deconstruction_status: "ready" | "not_started";
  /** 平台一级维度（qidian/fanqie…，用户上传为空）与系列/榜单二级标签（165）。 */
  platform: string; series: string[];
}

/** Expert-team registration is not publication or whole-book completion. */
export async function listPublicBookTemplates(options: { directory?: boolean } = {}): Promise<BookTemplate[]> {
  // Cards show stored progress; publication and use retain the full completion receipt check.
  const completed = options.directory
    ? "COALESCE(bc.deconstructed_at IS NOT NULL AND bc.book_chapters>0 AND bc.scope_chapters=bc.book_chapters,FALSE)"
    : deconstructionCompletedSql("bc");
  const rows = await queryStrict<BookTemplate & { completed: boolean; preset_matched: boolean }>(
    `SELECT a.id::text,a.slug,a.graph_id,a.title,a.summary,a.author,a.tags,a.source_revision,
      a.cover_key,a.cover_url,a.visibility,a.creator_user_id,a.unlock_price_yuan::text,
      (EXISTS(SELECT 1 FROM book_catalog bc WHERE (bc.slug=a.slug OR bc.asset_id=a.id)
        AND ${completed})
       OR EXISTS(SELECT 1 FROM book b WHERE b.slug=a.slug AND b.status='completed')) AS completed,
      -- 平台预制判定走库（book_catalog status='preset' 且三字段一致），不再依赖
      -- 编译期常量 TIANWANG_CATALOG——库里加书即上架，无需改代码发版。
      EXISTS(SELECT 1 FROM book_catalog bc WHERE bc.slug=a.slug
        AND bc.deconstruction_status='preset' AND bc.title=a.title AND bc.author=a.author) AS preset_matched,
      COALESCE((SELECT bc.platform FROM book_catalog bc WHERE bc.slug=a.slug LIMIT 1),'') AS platform,
      COALESCE((SELECT bc.series FROM book_catalog bc WHERE bc.slug=a.slug LIMIT 1),'{}'::text[]) AS series
     FROM asset a WHERE a.type='book' AND a.visibility='public' AND a.lifecycle='ready'
       AND NOT EXISTS(SELECT 1 FROM predefined_book_bounty b WHERE b.asset_id=a.id AND b.winner_source_id IS NOT NULL)
     ORDER BY a.id`, []);
  return rows.filter(row => {
    return row.completed || ((row.creator_user_id === null || row.creator_user_id === "system")
      && row.preset_matched);
  }).map(({ completed, preset_matched, ...row }) => ({ ...row, deconstruction_status: completed ? "ready" : "not_started" }));
}

/** Public uploads without a preset author must still appear in the template catalog. */
export async function publicUploadedTemplateGroup(books: readonly PublicBook[], authors: readonly { title: string }[], statesBySlug?: ReadonlyMap<string, string>) {
  const names = new Set(authors.map(author => author.title));
  const extra = books.filter(book => !names.has(book.author ?? "未知作者"));
  if (!extra.length) return [];
  const bySlug = statesBySlug ?? new Map((await queryStrict<{ slug: string; deconstruction_status: string }>(
    "SELECT slug,deconstruction_status FROM book_catalog WHERE slug=ANY($1::text[])", [extra.map(book => book.slug)]))
    .map(state => [state.slug, state.deconstruction_status]));
  return [{ name: "拆书模板", slug: "_community", category: "user", label: "拆书资产",
    shortBio: "已完成并公开的作品与拆书成果", bookCount: extra.length,
    books: extra.map(book => ({
      title: book.title, slug: book.slug, year: "", category: "user", tags: book.tags ?? [],
      shortDescription: book.summary ?? "", assetId: String(book.id), coverUrl: book.cover_url,
      deconstructionStatus: bySlug.get(book.slug) ?? "not_started",
    })),
  }];
}
