/**
 * 天王书目 —— 211 本待拆书单的平台事实源。
 *
 * 与 {@link registerAsset} 的分工：
 *   book_catalog  书目（大多数永远只是一个名字，等着谁去拆）
 *   asset         实体资产（拆完/写完才有：图谱、智能体、母本）
 * 用 slug 关联，`asset_id` 指过去。
 *
 * 搬进数据库解决的是「拆书状态只反映本机」——此前状态靠扫本地 skills 目录算出来，
 * 别的用户拆过这本书，你这台永远显示未拆。
 */
import { query, getPool } from "./pool.js";
import { deconstructionCompletedSql } from "./deconstruction-state.js";
import { authorsConflict, normalizeBookTitle } from "../tianwang/book-title-normalizer.js";

export type DeconstructionStatus = "not_started" | "in_progress" | "ready" | "failed";

export interface CatalogBook {
  readonly slug: string;
  readonly title: string;
  readonly author: string | null;
  readonly category: string | null;
  readonly year: string | null;
  readonly tags: ReadonlyArray<string>;
  readonly shortDescription: string;
  readonly deconstructionStatus: DeconstructionStatus;
  readonly deconstructedBy: string | null;
  readonly assetId: string | null;
  /** 图谱命名空间 —— 查这本书的专家团、资产、卷都靠它。 */
  readonly graphId: string | null;
  /** 母本在对象存储的位置；没上传母本时为空。 */
  readonly sourceBlobKey: string | null;
  /** 专家团规模（成员在图谱里，这里只存计数供列表展示）。 */
  readonly agentCount: number;
  readonly uploadedBy: string | null;
  /** 悬赏：鼓励用户去拆热门但没人拆的书。 */
  readonly bountyAmount: number;
  readonly popularity: number;
}

interface CatalogRow {
  slug: string; title: string; author: string | null;
  category: string | null; year: string | null; tags: string[];
  short_description: string; deconstruction_status: DeconstructionStatus;
  deconstructed_by: string | null; asset_id: string | null;
  graph_id: string | null; source_blob_key: string | null;
  agent_count: number; uploaded_by: string | null;
  bounty_amount: string | number; popularity: number;
}

const toBook = (r: CatalogRow): CatalogBook => ({
  slug: r.slug, title: r.title, author: r.author,
  category: r.category, year: r.year, tags: r.tags ?? [],
  shortDescription: r.short_description,
  deconstructionStatus: r.deconstruction_status,
  deconstructedBy: r.deconstructed_by,
  assetId: r.asset_id !== null ? String(r.asset_id) : null,
  graphId: r.graph_id, sourceBlobKey: r.source_blob_key,
  agentCount: r.agent_count ?? 0, uploadedBy: r.uploaded_by,
  bountyAmount: Number(r.bounty_amount ?? 0),
  popularity: r.popularity ?? 0,
});

export function isCatalogEnabled(): boolean {
  return getPool() !== null;
}

/**
 * 批量导入书目（幂等）。
 *
 * 已存在的**只补空缺**，不覆盖：拆书状态、悬赏、谁拆的这些是平台运行时产生的，
 * 重新导入书单不该把它们抹掉。
 */
export async function seedCatalog(
  books: ReadonlyArray<{
    slug: string; title: string; author?: string; category?: string;
    year?: string; tags?: ReadonlyArray<string>; shortDescription?: string;
  }>,
): Promise<number> {
  if (books.length === 0 || !isCatalogEnabled()) return 0;
  /**
   * 用 jsonb 传参而不是 UNNEST 多个平行数组。
   *
   * tags 是 `text[]` 的数组（每行一个数组），UNNEST 处理不了这种嵌套——
   * Postgres 会把多维数组展平，结果 tags 被当成单个 text 报类型错。
   * jsonb_to_recordset 能按行还原结构。
   */
  const rows = await query<{ slug: string }>(
    `INSERT INTO book_catalog (slug, title, author, category, year, tags, short_description)
     SELECT b.slug, b.title, b.author, b.category, b.year,
            COALESCE(b.tags, '{}')::text[], COALESCE(b.short_description, '')
       FROM jsonb_to_recordset($1::jsonb) AS b(
         slug text, title text, author text, category text, year text,
         tags text[], short_description text
       )
     ON CONFLICT (slug) DO UPDATE SET
       title = EXCLUDED.title,
       author = COALESCE(book_catalog.author, EXCLUDED.author),
       category = COALESCE(book_catalog.category, EXCLUDED.category),
       year = COALESCE(book_catalog.year, EXCLUDED.year),
       tags = CASE WHEN book_catalog.tags = '{}' THEN EXCLUDED.tags ELSE book_catalog.tags END,
       short_description = CASE
         WHEN book_catalog.short_description = '' THEN EXCLUDED.short_description
         ELSE book_catalog.short_description END
     RETURNING slug`,
    [JSON.stringify(books.map((b) => ({
      slug: b.slug, title: b.title, author: b.author ?? null,
      category: b.category ?? null, year: b.year ?? null,
      tags: [...(b.tags ?? [])], short_description: b.shortDescription ?? "",
    })))],
  );
  return rows.length;
}

/**
 * 登记一本书目并置状态（用户自己上传的母本走这条）。
 *
 * 与 {@link seedCatalog} 的区别：那是批量导入预置书单，这是**单本即时登记**。
 * 用户上传的母本不在预置的 211 本里，不登记的话拆书全程它在任何列表都看不见，
 * 拆完才突然冒出来——用户会以为什么都没发生。
 *
 * 幂等：同 slug 重复调用只更新状态，不重复插入。
 */
/**
 * `deconstruction_status` 与 `stage` 必须成对（book_catalog_stage_consistent）。
 *
 * 只写其中一列就会踩约束，而 query() 把错误吞掉——表现是「日志说登记成功，
 * 数据一行没进」。所以这里**由 status 推出 stage**，让两列不可能各说各的。
 *
 * in_progress 落在 'stored'：它是「已入库、还没开始拆」，是拆书流程真正的
 * 第一档；后续每一关由 markDeconstruction 往前推。
 */
/**
 * 登记书目**只能**落在这两个状态。
 *
 * `ready` / `failed` 是终态，各自还有硬约束：ready 要求图谱、母本、资产都在
 * 且专家数 > 0（book_catalog_ready_complete）；failed 要求写明失败在哪一关
 * （book_catalog_failure_located）。「登记一本书」手上没有这些东西，也不该有
 * ——它们由拆书流程推进到那一步时置位（markDeconstruction）。
 *
 * 写进类型而不是运行时判断：这样调用方连提都提不出来。
 */
export type CatalogEntryStatus = "not_started" | "in_progress";

function stageForStatus(status: CatalogEntryStatus): string {
  return status === "not_started" ? "pending" : "stored";
}

export async function upsertCatalogBook(input: {
  readonly slug: string;
  readonly title: string;
  readonly author?: string;
  /**
   * 不传就是 `not_started`。
   *
   * 原来默认 `in_progress`，而新行的 stage 默认 'pending'——这对组合违反
   * book_catalog_stage_consistent，于是**不传 status 调用它必定静默失败**：
   * 约束报错被 query() 吞掉，返回空数组，书目一行没进。
   *
   * 「刚登记、还没动手」本来就该是 not_started。
   */
  readonly status?: CatalogEntryStatus;
  readonly tags?: ReadonlyArray<string>;
  readonly shortDescription?: string;
  readonly uploadedBy?: string;
}): Promise<boolean> {
  /**
   * `$7` 显式转 text：同一个参数既进列又进 CASE 时，Postgres 推不出它的类型
   * （实测报 "could not determine data type of parameter $7"，而错误被
   * query() 吞掉——日志打了「书目登记」，数据其实一行没进）。
   */
  const status = input.status ?? "not_started";
  const rows = await query<{ slug: string }>(
    `INSERT INTO book_catalog
       (slug, title, author, tags, short_description, deconstruction_status, stage, uploaded_by, uploaded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$8,$7::text,
             CASE WHEN $7::text IS NOT NULL THEN now() ELSE NULL END)
     ON CONFLICT (slug) DO UPDATE SET
       title = EXCLUDED.title,
       author = COALESCE(book_catalog.author, EXCLUDED.author),
       deconstruction_status = EXCLUDED.deconstruction_status,
       -- 两列一起改：只改一个就会踩 book_catalog_stage_consistent。
       stage = EXCLUDED.stage,
       uploaded_by = COALESCE(book_catalog.uploaded_by, EXCLUDED.uploaded_by)
     RETURNING slug`,
    [
      input.slug, input.title, input.author ?? null,
      [...(input.tags ?? [])], input.shortDescription ?? "",
      status, input.uploadedBy ?? null, stageForStatus(status),
    ],
  );
  // 返回是否真的写进去了：query() 失败时返回空数组（降级不抛），
  // 调用方必须据此打日志，否则会出现「日志说登记成功、数据一行没进」。
  return rows.length > 0;
}

/**
 * 列书目。
 *
 * 排序先看拆书状态，再看热度。原来只按 `popularity DESC` 排，而静态导入的
 * 两百多本书热度全是 0——于是刚上传、正在拆的那本被压在第 60 名开外，
 * 用户在天王模板里**根本看不到自己传的书**，只看到一屏有名无实的条目。
 *
 * 有实体数据的书才是这个列表的价值所在：已拆的能直接用，在拆的让用户知道
 * 「它在跑」，失败的让用户知道要重试。只有名字的排最后。
 */
/**
 * 拆书目录：**只列这个人自己传上来拆的书**。
 *
 * 从前不带用户条件，A 拆的书 B 登录后全看得到——连拆到哪一关、失败原因、
 * 花了多少 token 都看得到。uploaded_by 这一列早就在记了，只是查的时候没用。
 *
 * 注意与「天王模板」的分工：拆书目录是**过程**（我在拆什么、拆到哪儿），
 * 按人；拆完上传生成的模板是**成果**（asset，visibility=public），公开共享。
 * 两者本来就不是一回事，不要因为都叫"拆书"就一起隔离或一起公开。
 *
 * 不传 uploadedBy 返回空：宁可列表空着让人去登录，也不要在拿不到身份时
 * 把所有人的拆书过程倒出来。
 */
export async function listCatalog(opts: {
  readonly uploadedBy?: string | null;
  readonly status?: DeconstructionStatus;
  readonly keyword?: string;
  readonly limit?: number;
  readonly offset?: number;
} = {}): Promise<ReadonlyArray<CatalogBook>> {
  if (!opts.uploadedBy) return [];
  const limit = Math.min(Math.max(opts.limit ?? 60, 1), 300);
  const offset = Math.max(opts.offset ?? 0, 0);
  const params: unknown[] = [opts.uploadedBy];
  const where: string[] = ["uploaded_by = $1"];
  if (opts.status) {
    params.push(opts.status);
    where.push(`deconstruction_status = $${params.length}`);
  }
  if (opts.keyword?.trim()) {
    params.push(`%${opts.keyword.trim()}%`);
    where.push(`(title ILIKE $${params.length} OR author ILIKE $${params.length})`);
  }
  const rows = await query<CatalogRow>(
    `SELECT slug,title,author,category,year,tags,short_description,deconstruction_status,
       deconstructed_by,asset_id,graph_id,source_blob_key,agent_count,uploaded_by,bounty_amount,popularity
     FROM book_catalog
      WHERE ${where.join(" AND ")}
      ORDER BY CASE deconstruction_status
                 WHEN 'ready'       THEN 0
                 WHEN 'in_progress' THEN 1
                 WHEN 'failed'      THEN 2
                 ELSE 3
               END,
               popularity DESC, bounty_amount DESC, title
      LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  return rows.map(toBook);
}

/** 计数与列表同口径：只数这个人自己的。 */
export async function catalogCounts(
  uploadedBy?: string | null,
): Promise<Readonly<Record<DeconstructionStatus | "total", number>>> {
  const rows = uploadedBy
    ? await query<{ deconstruction_status: DeconstructionStatus; n: string }>(
        `SELECT deconstruction_status, count(*) AS n FROM book_catalog
          WHERE uploaded_by = $1 GROUP BY 1`,
        [uploadedBy],
      )
    : [];
  const out = { not_started: 0, in_progress: 0, ready: 0, failed: 0, total: 0 };
  for (const r of rows) {
    out[r.deconstruction_status] = Number(r.n);
    out.total += Number(r.n);
  }
  return out;
}

/**
 * 标记拆书状态。
 *
 * 这里只更新进行中的资产关联；全书完成只能由 completeDeconstruction 签发。
 */
export async function markDeconstruction(input: {
  readonly slug: string;
  readonly status: Exclude<DeconstructionStatus, "ready">;
  readonly assetId?: string;
  readonly userId?: string;
  /** 图谱命名空间 —— 有了它才能从书目直接查到专家团与资产。 */
  readonly graphId?: string;
  readonly sourceBlobKey?: string;
  readonly agentCount?: number;
  readonly uploadedBy?: string;
}): Promise<void> {
  await query(
    `UPDATE book_catalog SET
       deconstruction_status = $2,
       asset_id = COALESCE($3::bigint, asset_id),
       deconstructed_by = COALESCE($4, deconstructed_by),
       graph_id = COALESCE($5, graph_id),
       source_blob_key = COALESCE($6, source_blob_key),
       agent_count = GREATEST(COALESCE($7, 0), agent_count),
       uploaded_by = COALESCE($8, uploaded_by),
       uploaded_at = CASE WHEN $8 IS NOT NULL THEN now() ELSE uploaded_at END
     WHERE slug = $1 AND NOT (${deconstructionCompletedSql()})`,
    [
      input.slug, input.status, input.assetId ?? null, input.userId ?? null,
      input.graphId ?? null, input.sourceBlobKey ?? null,
      input.agentCount ?? null, input.uploadedBy ?? null,
    ],
  );
}

/**
 * 已拆书的完整信息 —— 「使用」这本书时要拿的东西。
 *
 * 返回 graphId（查专家团与资产）、blobKey（读母本片段）、skillId（挂进会话）。
 * 少任何一个，「使用」就是假的。
 */
export async function getReadyBook(slug: string): Promise<CatalogBook | null> {
  const rows = await query<CatalogRow>(
    `SELECT * FROM book_catalog WHERE slug = $1 LIMIT 1`, [slug],
  );
  return rows[0] ? toBook(rows[0]) : null;
}

/** 设悬赏（运营动作：把热门空白书推上去）。 */
export async function setBounty(slug: string, amount: number): Promise<void> {
  await query(`UPDATE book_catalog SET bounty_amount = $2 WHERE slug = $1`, [slug, Math.max(0, amount)]);
}

/**
 * 拆书前的预匹配（2026-09-29 用户裁决：第二个人拆同一本书前先查已存在的
 * 拆解，命中就不重复发起——同一本书全库只拆一次，一分钱不重复烧）。
 *
 * 三级信号，从严到宽，命中即返回（ready 优先于 in_progress）：
 * 1. 内容指纹：canonical_sha256 相同 = 同一来源文件，最强；
 * 2. 书名归一适配器的规范键相同 + 作者不冲突
 *    （覆盖《恐怖复苏修订版》《恐怖復甦（惊叫版）》这类同书异名；
 *    作者两边都真实且不同则不判定，可能真是两本书）；
 * 3. 正文向量比对为后续增强（P2），此处不依赖。
 *
 * 全库禁 JOIN（用户硬规则）：指纹先查 tianwang_source 的 source_id 集合，
 * 再按 ID 查 book_catalog。
 */
export type ExistingDeconstruction = {
  readonly slug: string;
  readonly title: string;
  readonly status: "ready" | "in_progress";
};

export async function findExistingDeconstruction(input: {
  readonly title: string;
  readonly author?: string | null;
  readonly canonicalSha256?: string | null;
}): Promise<ExistingDeconstruction | null> {
  const pick = (rows: ReadonlyArray<{ slug: string; title: string; deconstruction_status: string }>): ExistingDeconstruction | null => {
    const ready = rows.find((row) => row.deconstruction_status === "ready");
    const row = ready ?? rows[0];
    if (!row) return null;
    return { slug: row.slug, title: row.title, status: row.deconstruction_status === "ready" ? "ready" : "in_progress" };
  };

  // 1) 内容指纹：同一 canonical 文本。
  if (input.canonicalSha256) {
    const sources = await query<{ source_id: string }>(
      "SELECT source_id FROM tianwang_source WHERE canonical_sha256=$1", [input.canonicalSha256]);
    if (sources.length > 0) {
      const rows = await query<{ slug: string; title: string; deconstruction_status: string }>(
        `SELECT slug,title,deconstruction_status FROM book_catalog
         WHERE slug = ANY($1::text[]) AND deconstruction_status IN ('ready','in_progress')
         ORDER BY CASE deconstruction_status WHEN 'ready' THEN 0 ELSE 1 END`,
        [sources.map((row) => row.source_id)],
      );
      const hit = pick(rows);
      if (hit) return hit;
    }
  }

  // 2) 书名规范键 + 作者规则（book_catalog 量级几百，内存归一化比对，零迁移）。
  const titleKey = normalizeBookTitle(input.title);
  if (!titleKey) return null;
  const candidates = await query<{ slug: string; title: string; author: string | null; deconstruction_status: string }>(
    `SELECT slug,title,author,deconstruction_status FROM book_catalog
     WHERE deconstruction_status IN ('ready','in_progress')
     ORDER BY CASE deconstruction_status WHEN 'ready' THEN 0 ELSE 1 END, updated_at DESC`,
    [],
  );
  for (const row of candidates) {
    if (normalizeBookTitle(row.title) !== titleKey) continue;
    if (authorsConflict(row.author, input.author)) continue;
    return { slug: row.slug, title: row.title, status: row.deconstruction_status === "ready" ? "ready" : "in_progress" };
  }
  return null;
}
