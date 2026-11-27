/**
 * 二创书 → 母本模板的关系读写（表 `book_source_template`，迁移 091）。
 *
 * ── 这个模块要解决的事 ──
 *
 * 母本模板的真实 id 是 `novel-source-<slug>-<rev12>`，带内容修订号，
 * **从书名猜不出来**。但在此之前，这个 id 只存在两个不可靠的地方：
 *
 *   ① 意图卡的 templateIds —— 模型填的。模型看见「母本：《某某某》」
 *      就编一个 `novel-source-<书名>` 出来，长得像、永远解析不到。
 *   ② 工作流 plan 里的副本 —— plan 是不可变事件。坏 id 烧进去之后，
 *      「重新生成」每次都从同一份 plan 重新取，点多少次都是同一个错。
 *
 * 真实事故（2026-09-20，《我在魔门当人材》）：母本其实拆完了、模板也在库里，
 * 只因 plan 里存的是书名，第 2 步世界观生成连挂两次，用户无法自救。
 *
 * 所以这里定两条规矩：
 *
 *   **写**：建书时用用户实际选中的 id 解析成真实资产再落库；
 *           解析不出来就**当场失败**——在建书那一刻报错，用户还能重选；
 *           等烧进 plan 再报，就只能改库了。
 *   **读**：`resolveBookTemplateIds` 以库里的关系为准，plan 只作兜底。
 *           这样历史上被污染的 plan，补一行关系就能自愈。
 *
 * ── 边界：对外收发 slug，对内一律数字 id ──
 *
 * 创作链路上到处传的是 bookId（书的 slug）和模板 slug，而库里的关联按仓库
 * 规矩必须是 int（asset.id）。翻译只在这个模块里做，不外泄：调用方照旧给
 * slug，表里存的是 bigint。
 *
 * ── 不建外键，所以级联由这里负责 ──
 *
 * 全库单表查询、无外键、无 JOIN。关系列是普通 bigint，数据库不会替我们
 * 级联，下面两件事必须由代码保证：
 *   · 删二创书   → `deleteBookSourceTemplates`
 *   · 删母本模板 → `countBooksUsingTemplate` 先查，还有书在用就不许删
 */
import { query, queryStrict, requirePool, ensureBookExpertTeamAsset } from "@skoob/core/db";
import { ApiError } from "./errors.js";
import { pinSelectedNovelSources } from "@skoob/core";
import { readNovelSourceSelections } from "./novel-source-service.js";
import { assertGraphAccessForUser } from "./resource-access.js";

/** 二创模式 id：和模板同一次选择产生，不是资产，不参与解析。 */
export const TEMPLATE_MODE_IDS = ["sequel-policy", "remold-policy", "mixed-policy", "fresh-policy", "fanfic-policy"] as const;

const MODES = new Set<string>(TEMPLATE_MODE_IDS);

/** 是否是拆书母本模板的 id（相对于模式 id、内置技能 id）。 */
export function isSourceTemplateId(id: string): boolean {
  return id.startsWith("novel-source-");
}

export interface BookSourceTemplate {
  readonly templateSlug: string;
  readonly templateAssetId: string;
  readonly sourceBookAssetId: string | null;
  /** 0 = 主母本，依次递增。多母本冲突时按它定优先级。 */
  readonly position: number;
  readonly mode: string;
}

/** 按 slug 取资产数字 id。 */
async function assetIdBySlug(type: "book" | "skill", slug: string): Promise<string | null> {
  const rows = await queryStrict<{ id: string }>(
    "SELECT id::text FROM asset WHERE type = $1 AND slug = $2 LIMIT 1", [type, slug]);
  return rows[0]?.id ?? null;
}

/**
 * 取二创书本体的资产 id。
 *
 * 每本书都会有 type='book' 的作品专家团资产（启动还有补登），但建书当下
 * 可能还没登记到。这里补一次——`ensureBookExpertTeamAsset` 本身幂等，
 * 不是新增副作用，只是把既有的登记提前到需要它的时候。
 */
async function ensureBookAssetId(bookId: string): Promise<string> {
  const existing = await assetIdBySlug("book", bookId);
  if (existing) return existing;
  await ensureBookExpertTeamAsset({ bookId, title: bookId }).catch(() => undefined);
  const created = await assetIdBySlug("book", bookId);
  if (!created) {
    throw new ApiError(500, "BOOK_ASSET_MISSING", `书《${bookId}》尚未登记为资产，无法记录母本模板关系。`);
  }
  return created;
}

/**
 * 把选中的模板 id 解析成真实资产。解析不到返回 null——由调用方决定拦还是降级。
 *
 * 权限与 `loadCreationTemplateSkills` 一致：按母本书的真实图谱检查属主、
 * 公开范围和购买授权。Skill 是书的发布索引，两边口径必须一样，否则会出现
 * 「建书时说能用、跑到一半说无权访问」这种最难查的错。
 */
export async function resolveSourceTemplate(
  templateId: string,
  userId: string | null,
): Promise<{ templateAssetId: string; sourceBookAssetId: string | null } | null> {
  const rows = await queryStrict<{ id: string; creator_user_id: string | null; visibility: string; review_status: string }>(
    `SELECT id::text, creator_user_id, visibility, review_status
       FROM asset WHERE type = 'skill' AND slug = $1`,
    [templateId],
  );
  const asset = rows.length === 1 ? rows[0] : undefined;
  if (!asset) return null;
  // 全库禁 JOIN（用户裁决 2026-09-09）：内容另查一次，按 id 拼。
  const files = await queryStrict<{ content: string }>(
    `SELECT content FROM asset_content WHERE asset_id = $1 AND path = 'novel-skill.json'`,
    [asset.id],
  );
  let sourceBookId: string;
  let graphId: string | undefined;
  try {
    const source = JSON.parse(files[0]?.content ?? "{}") as { id?: string; kind?: string; sourceBookId?: string; graphId?: string };
    if (source.id !== templateId || source.kind !== "novel-source" || !source.sourceBookId) throw new Error("invalid source");
    sourceBookId = source.sourceBookId;
    graphId = source.graphId;
  } catch {
    throw new ApiError(400, "SOURCE_TEMPLATE_INVALID", "母本模板发布内容无效，无法建立真实书籍关联。");
  }
  const motherBooks = await queryStrict<{ id: string }>(
    "SELECT id::text FROM asset WHERE type='book' AND slug=$1 AND ($2::text IS NULL OR coalesce(graph_id,slug)=$2)", [sourceBookId, graphId ?? null]);
  const sourceBookAssetId = motherBooks.length === 1 ? motherBooks[0]!.id : null;
  if (!sourceBookAssetId) throw new ApiError(400, "SOURCE_BOOK_ASSET_MISSING", "母本书资产缺失，无法建立数字主键关联。");
  await assertGraphAccessForUser(graphId ?? sourceBookId, userId, true);
  return { templateAssetId: asset.id, sourceBookAssetId };
}

/** Canonicalize only aliases of resolved mothers, never infer a mother from a title. */
export async function normalizeCreationSourceTemplateIds(ids: readonly string[]): Promise<string[]> {
  const sources = await readNovelSourceSelections(ids);
  return pinSelectedNovelSources(ids, sources);
}

/**
 * 建书时登记母本模板。**解析不到就抛**，绝不静默落一行坏数据。
 *
 * 一本书可以有多个母本（mixed-policy 融合本来就是多母本），所以：
 *   · 按 `templateIds` 里的**原始次序**写 position，0 = 主母本；
 *   · 这次没选中的旧行会被删掉——换选择就是换选择，
 *     留着上一版的母本会让后面的步骤悄悄多吃一本书的设定。
 *
 * 返回登记下来的模板 id（保持次序、不含模式 id），调用方可以直接拿去跑
 * 创作循环，保证跑的和存的是同一批、同一个顺序。
 */
export async function recordBookSourceTemplates(
  bookId: string,
  templateIds: ReadonlyArray<string>,
  userId: string | null,
): Promise<string[]> {
  if (templateIds.includes("fresh-policy") && templateIds.some(id => isSourceTemplateId(id) || id.startsWith("cloud:"))) {
    throw new ApiError(400, "REMIX_MODE_REQUIRED", "已选择母本，不能使用原创弱参考。请选择续作、同人、魔改或融合，并明确保留和改造的范围。");
  }
  const mode = templateIds.find((id) => MODES.has(id)) ?? "";
  // 去重但保序：用户选择的先后就是主次。
  const sources = [...new Set(templateIds.filter(isSourceTemplateId))];

  const bookAssetId = await ensureBookAssetId(bookId);

  const resolved: Array<{ slug: string; templateAssetId: string; sourceBookAssetId: string | null }> = [];
  for (const slug of sources) {
    const hit = await resolveSourceTemplate(slug, userId);
    if (!hit) {
      // 在建书这一刻失败，用户还在选择界面上，能重选；
      // 放过去就会烧进不可变的 plan，之后只能改库。
      throw new ApiError(400, "TEMPLATE_UNAVAILABLE",
        `母本模板「${slug}」不存在或无权访问，请重新选择已拆完的书。`);
    }
    resolved.push({ slug, ...hit });
  }

  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT id FROM asset WHERE id=$1 FOR UPDATE", [bookAssetId]);
    // 先清掉这次没选的，再写本次的。
    await db.query(
      "DELETE FROM book_source_template WHERE book_asset_id = $1 AND template_asset_id <> ALL($2::bigint[])",
      [bookAssetId, resolved.map((row) => row.templateAssetId)],
    );
    // 就地改 position 会和尚未更新的兄弟行撞唯一索引，
    // 所以先把留存行挪到不可能冲突的负数区，再逐行落位。
    await db.query(
      "UPDATE book_source_template SET position = -1 - position WHERE book_asset_id = $1 AND position >= 0",
      [bookAssetId],
    );
    for (const [index, row] of resolved.entries()) {
      await db.query(
        `INSERT INTO book_source_template
                (book_asset_id, template_asset_id, source_book_asset_id, position, mode)
              VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (book_asset_id, template_asset_id)
         DO UPDATE SET source_book_asset_id = EXCLUDED.source_book_asset_id,
                       position = EXCLUDED.position,
                       mode = EXCLUDED.mode`,
        [bookAssetId, row.templateAssetId, row.sourceBookAssetId, index, mode],
      );
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally { db.release(); }
  return resolved.map((row) => row.slug);
}

/** 读这本书登记的母本模板，**按 position 排序**，第一条就是主母本。 */
export async function readBookSourceTemplates(bookId: string): Promise<BookSourceTemplate[]> {
  const bookAssetId = await assetIdBySlug("book", bookId);
  if (!bookAssetId) return [];
  const rows = await queryStrict<{
    template_asset_id: string; source_book_asset_id: string | null; position: number; mode: string;
  }>(
    `SELECT template_asset_id::text, source_book_asset_id::text, position, mode
       FROM book_source_template WHERE book_asset_id = $1 ORDER BY position`,
    [bookAssetId],
  );
  if (rows.length === 0) return [];
  // 全库禁 JOIN：slug 另查一次，按 id 内存拼装。
  const slugs = await queryStrict<{ id: string; slug: string }>(
    "SELECT id::text, slug FROM asset WHERE id = ANY($1::bigint[])",
    [rows.map((r) => r.template_asset_id)],
  );
  const slugById = new Map(slugs.map((s) => [s.id, s.slug]));
  return rows.map((r) => ({
    templateSlug: slugById.get(r.template_asset_id) ?? "",
    templateAssetId: r.template_asset_id,
    sourceBookAssetId: r.source_book_asset_id,
    position: Number(r.position),
    mode: r.mode,
  })).map(r => {
    if (!r.templateSlug) throw new ApiError(503, "SOURCE_TEMPLATE_MISSING", "作品绑定的母本模板已缺失，请恢复母本后重试。");
    return r;
  });
}

/**
 * 创作各步骤要用的 templateIds：**库里的关系优先**，plan 里的只作兜底。
 *
 * 这个优先级就是自愈的来源：历史上 plan 被写进了按书名编的坏 id，
 * 只要这本书有关系行，下一次重试就会走对——不必改事件日志。
 * 模式 id 不是资产，原样从 plan 带过来。
 */
export async function resolveBookTemplateIds(
  bookId: string,
  planTemplateIds: ReadonlyArray<string>,
): Promise<string[]> {
  const modes = planTemplateIds.filter((id) => MODES.has(id));
  const recorded = await readBookSourceTemplates(bookId);
  const [book] = await queryStrict<{ config: { templateIds?: unknown } }>("SELECT config FROM book WHERE slug=$1", [bookId]);
  const saved = Array.isArray(book?.config?.templateIds) ? book.config.templateIds.filter((id): id is string => typeof id === "string") : [];
  if (recorded.length === 0) {
    const savedSources = saved.filter(id => isSourceTemplateId(id) || id.startsWith("cloud:"));
    return normalizeCreationSourceTemplateIds(savedSources.length ? [...new Set([...savedSources, ...saved.filter(id => MODES.has(id)), ...planTemplateIds.filter(id => !isSourceTemplateId(id) && !id.startsWith("cloud:") && !MODES.has(id))])] : [...planTemplateIds]);
  }
  const recordedMode = recorded.find((r) => r.mode)?.mode;
  const sourceAssets = await queryStrict<{ id: string; slug: string; graph_id: string | null }>(
    "SELECT id::text,slug,graph_id FROM asset WHERE id=ANY($1::bigint[])",
    [recorded.map(r => r.sourceBookAssetId).filter((id): id is string => Boolean(id))]);
  const aliases = new Set([...recorded.map(r => r.templateAssetId), ...sourceAssets.flatMap(a => [a.id, a.slug, a.graph_id].filter((id): id is string => Boolean(id)))]);
  const passthrough = planTemplateIds.filter(id => !MODES.has(id) && !isSourceTemplateId(id) && !aliases.has(id));
  return [
    ...recorded.map((r) => r.templateSlug),
    ...(recordedMode ? [recordedMode] : modes),
    ...new Set([...saved.filter(id => id.startsWith("cloud:")), ...passthrough]),
  ];
}

/** 每轮聊天恢复作品级必用母本；临时选项和禁用技能不能取消作品绑定。 */
export async function resolveBookChatSources(bookId: string | null | undefined, requestedSkills: readonly string[], disabledSkills: readonly string[]) {
  const saved = bookId ? await resolveBookTemplateIds(bookId, []) : [];
  const required = saved.filter(id => isSourceTemplateId(id) || id.startsWith("cloud:") || MODES.has(id));
  return {
    requestedSkills: [...new Set([...required, ...requestedSkills.filter(id => !MODES.has(id) || !required.some(r => MODES.has(r)))])],
    disabledSkills: disabledSkills.filter(id => !required.includes(id)),
    requiredSources: required.filter(id => isSourceTemplateId(id) || id.startsWith("cloud:")),
  };
}

/**
 * 删二创书时清掉它的母本关系。
 *
 * 没有外键就没有 ON DELETE CASCADE，不清就会留下一堆指向已删书的孤儿行，
 * 下次有书复用同一个 book_asset_id 还会撞 UNIQUE。
 */
export async function deleteBookSourceTemplates(bookId: string): Promise<number> {
  const bookAssetId = await assetIdBySlug("book", bookId);
  if (!bookAssetId) return 0;
  const rows = await query<{ id: string }>(
    "DELETE FROM book_source_template WHERE book_asset_id = $1 RETURNING id::text",
    [bookAssetId],
  );
  return rows.length;
}

/**
 * 还有几本书在用这个母本模板。
 *
 * 删模板前必须先问这一句：这张表存在的全部意义就是「母本永远不丢」，
 * 悄悄删掉正在被引用的母本，等于允许它丢回去。原本这条是外键 RESTRICT
 * 兜的，现在不建外键，改由调用方在删除前自己查。
 */
export async function countBooksUsingTemplate(templateSlug: string): Promise<number> {
  const templateAssetId = await assetIdBySlug("skill", templateSlug);
  if (!templateAssetId) return 0;
  const rows = await query<{ count: string }>(
    "SELECT count(*) AS count FROM book_source_template WHERE template_asset_id = $1",
    [templateAssetId],
  );
  return Number(rows[0]?.count ?? 0);
}
