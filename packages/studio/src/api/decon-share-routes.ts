import { createWorkShareRoutes } from "./work-share-routes.js";
/**
 * 拆书分享——免登录只读视图（拆解师体系 2026-09-26）。
 *
 * 拆书分享只提供公开模板入口，分享 token 不授予收费内容访问权。
 * 免费模板匿名可读，付费内容使用同一份书籍购买授权；不改变公开状态。
 *
 * v1 边界：分享页给「书卡 + 资产目录 + 各类条目列表」（只读、分页、不落原图谱）；
 * 实体档案深读与导出不开放——那是登录后的完整体验，分享页末尾给转化入口。
 */
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { queryStrict, reuseCountForAsset, tokensForSlug, coverUrl } from "@skoob/core/db";
import { assetAccessGate } from "./resource-access.js";
import { identityOf } from "./auth-context.js";
import type { StudioTianwangRuntime } from "./tianwang-runtime.js";

/** token 只能是我们生成的那种形状——挡掉 `../` 之类的注入（同剧场分享）。 */
export function isSafeShareToken(token: unknown): token is string {
  return typeof token === "string" && /^[0-9a-f]{32}$/.test(token);
}

interface ShareTokenRow {
  token: string;
  asset_id: string;
  slug: string;
  created_by: string | null;
  source?: string;
}

export function createDeconShareRoutes(options: {
  tianwangRuntime?: StudioTianwangRuntime;
}): Hono {
  const app = new Hono();
  app.use("/api/v1/share/decon/*", async (c, next) => {
    const token = c.req.path.split("/")[5];
    if (!isSafeShareToken(token)) return c.json({ error: { code: "NOT_FOUND", message: "分享链接无效。" } }, 404);
    const [share] = await queryStrict<{ asset_id: string }>("SELECT asset_id::text FROM decon_share_token WHERE token=$1 AND source='deconstruction'", [token]);
    const [asset] = share ? await queryStrict<{ graph_id: string | null; slug: string; visibility: string }>(
      "SELECT graph_id,slug,visibility FROM asset WHERE id=$1", [share.asset_id]) : [];
    if (!asset || asset.visibility !== "public") return c.json({ error: { code: "NOT_FOUND", message: "分享链接无效。" } }, 404);
    const denied = await assetAccessGate(c, "book", share!.asset_id, false, c.req.path === `/api/v1/share/decon/${token}`);
    if (denied) return denied;
    return next();
  });


  /** 开分享：只有资产属主能开。已有 token 就复用（链接稳定，海报不用重做）。 */
  app.post("/api/v1/decon-share", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const body = await c.req.json().catch(() => ({})) as { slug?: string };
    const slug = (body.slug ?? "").trim();
    if (!slug) return c.json({ error: { code: "INVALID_INPUT", message: "缺少 slug。" } }, 400);
    const rows = await queryStrict<{ id: string; creator_user_id: string | null; visibility: string }>(
      `SELECT id::text AS id, creator_user_id,visibility FROM asset
       WHERE type='book' AND origin='deconstructed' AND lifecycle='ready'
       AND (slug=$1 OR graph_id=$1) AND (visibility='public' OR creator_user_id=$2) LIMIT 1`,
      [slug, userId],
    );
    const asset = rows[0];
    if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "拆书资产不存在。" } }, 404);
    if (asset.creator_user_id !== userId) {
      return c.json({ error: { code: "FORBIDDEN", message: "只有资产主人能开分享。" } }, 403);
    }
    if (asset.visibility !== "public") return c.json({ error: { code: "PUBLICATION_REQUIRED", message: "公开模板后才能分享。" } }, 409);
    // 同来源同 slug 复用稳定 token；两个来源可用同一个 slug 各自分享。
    const tokens = await queryStrict<{ token: string }>(
      `INSERT INTO decon_share_token (token, asset_id, slug, created_by, source) VALUES ($1,$2,$3,$4,'deconstruction')
       ON CONFLICT (source, slug) DO UPDATE SET slug=decon_share_token.slug
       RETURNING token`,
      [randomBytes(16).toString("hex"), asset.id, slug, userId],
    );
    const token = tokens[0]?.token;
    if (!token) return c.json({ error: { code: "SHARE_TOKEN_CREATE_FAILED", message: "暂时无法创建分享链接。" } }, 500);
    return c.json({ ok: true, token, path: `/share/decon/${token}` });
  });

  /**
   * 海报数据（属主）：模板库出图要的全部真实字段一次给齐。
   * 数字只来自资产记录与成本台账，不造数；缺的槽位返回空，模板侧自行降级。
   */
  app.get("/api/v1/decon-share/poster-data", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const slug = (c.req.query("slug") ?? "").trim();
    if (!slug) return c.json({ error: { code: "INVALID_INPUT", message: "缺少 slug。" } }, 400);
    const rows = await queryStrict<{ id: string; slug: string; graph_id: string | null; title: string; author: string | null; creator_name: string | null; summary: string; tags: string[]; creator_user_id: string | null }>(
      `SELECT id::text AS id, slug, graph_id, title, author, creator_name, summary, tags, creator_user_id
       FROM asset WHERE type='book' AND origin='deconstructed' AND lifecycle='ready'
       AND (slug=$1 OR graph_id=$1) AND (visibility='public' OR creator_user_id=$2) LIMIT 1`,
      [slug, userId],
    );
    const asset = rows[0];
    if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "拆书资产不存在。" } }, 404);
    if (asset.creator_user_id !== userId) {
      return c.json({ error: { code: "FORBIDDEN", message: "只有资产主人能出海报。" } }, 403);
    }
    const runtime = options.tianwangRuntime;
    const recordSlug = asset.graph_id && asset.graph_id.trim() ? asset.graph_id : asset.slug;
    const categories = runtime
      ? await runtime.listAssetCategories(recordSlug).catch(() => [])
      : [];
    const countOf = (keyword: string): number =>
      categories.find((cat) => cat.label.includes(keyword) && cat.count > 0)?.count ?? 0;
    const smartAgents = countOf("智能体");
    const craftCounts = [
      { keyword: "逆向大纲", label: "条 · 逆向大纲" },
      { keyword: "循环", label: "组 · 循环骨架" },
      { keyword: "认知", label: "条 · 认知档案" },
    ].map((item) => ({ value: countOf(item.keyword), label: item.label })).filter((stat) => stat.value > 0)
      .map((stat) => ({ value: String(stat.value), label: stat.label }));
    const tokens = await tokensForSlug(recordSlug).catch(() => 0);
    const stats: Array<{ value: string; label: string }> = [];
    if (smartAgents > 0) stats.push({ value: String(smartAgents), label: "张 · 智能体卡" });
    stats.push(...craftCounts);
    if (tokens > 0) stats.push({ value: tokens.toLocaleString("en-US"), label: "tokens · 全本深读" });

    // 主角候选：角色类里按「权重」字段挑前三（fields 直接就是档案键值）。
    let characters: Array<{ id: string; entityId: string | null; name: string; badge: string; summary: string; fields: Array<{ label: string; value: string }> }> = [];
    const characterKind = categories.find((cat) => cat.label.includes("角色") && cat.count > 0)?.kind;
    if (runtime && characterKind) {
      const page = await runtime.readAssetPage(recordSlug, characterKind, 0).catch(() => ({ items: [], total: 0 }));
      const weightOf = (item: { fields?: ReadonlyArray<{ label: string; value: string }> }): number => {
        const raw = item.fields?.find((field) => field.label === "权重")?.value ?? "0";
        const parsed = Number(String(raw).replace(/[^0-9.]/g, ""));
        return Number.isFinite(parsed) ? parsed : 0;
      };
      characters = [...page.items]
        .sort((a, b) => (b.fields?.length ?? 0) - (a.fields?.length ?? 0) || weightOf(b) - weightOf(a))
        .slice(0, 3)
        .map((item) => ({
          id: item.id,
          entityId: item.entityId ?? null,
          name: item.name,
          badge: item.displayKind?.zh ?? item.kind ?? "角色",
          summary: item.summary ?? "",
          fields: (item.fields ?? []).slice(0, 8),
        }));
    }

    // 领衔档案的全字段与关系（T3b 档案全吐模板的数据源）。
    let lead: {
      name: string; metaLine: string;
      fields: Array<{ label: string; value: string }>;
      relations: Array<{ name: string; category: string }>;
    } | null = null;
    const leadEntityId = characters[0]?.entityId;
    if (runtime && leadEntityId) {
      const dossier = await runtime.readEntityDossier(recordSlug, leadEntityId).catch(() => null);
      if (dossier) {
        lead = {
          name: dossier.name,
          metaLine: [dossier.kind, ...dossier.highlights.slice(0, 1)].filter(Boolean).join(" · "),
          fields: dossier.sections
            .flatMap((section) => section.fields)
            .filter((field) => field.value && field.value.length > 8)
            .slice(0, 7),
          relations: dossier.relations.slice(0, 6).map((relation) => ({
            name: relation.name, category: relation.category,
          })),
        };
      }
    }

    return c.json({
      title: asset.title,
      author: asset.author,
      creatorName: asset.creator_name,
      summary: asset.summary,
      tags: asset.tags,
      reuseCount: await reuseCountForAsset(Number(asset.id)).catch(() => 0),
      totalEntities: smartAgents,
      stats,
      characters,
      lead,
    });
  });

  /* ── 作品分享：写书作品复用同一张令牌表（source='book'，slug=book.id）── */

  /** 开作品分享：书主把作品挂上免登录只读页，拿到（或复用）稳定 token。 */
  app.post("/api/v1/decon-share/book", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const body = await c.req.json().catch(() => ({})) as { bookId?: string };
    // bookId 即 book.slug（对外唯一键；章节表、智能体归属全按 slug 挂）。
    const bookId = (body.bookId ?? "").trim();
    if (!bookId) return c.json({ error: { code: "INVALID_INPUT", message: "缺少 bookId。" } }, 400);
    // 对外的 bookId 就是 book.slug（章节表与智能体归属都按 slug 挂）。
    const books = await queryStrict<{ slug: string; title: string; owner_user_id: string | null }>(
      `SELECT slug, title, owner_user_id FROM book WHERE slug=$1 LIMIT 1`,
      [bookId],
    );
    const book = books[0];
    if (!book) return c.json({ error: { code: "NOT_FOUND", message: "作品不存在。" } }, 404);
    if (book.owner_user_id !== userId) {
      return c.json({ error: { code: "FORBIDDEN", message: "只有作品主人能开分享。" } }, 403);
    }
    const tokens = await queryStrict<{ token: string }>(
      `INSERT INTO decon_share_token (token, asset_id, slug, created_by, source) VALUES ($1,0,$2,$3,'book')
       ON CONFLICT (source, slug) DO UPDATE SET slug=decon_share_token.slug
       RETURNING token`,
      [randomBytes(16).toString("hex"), bookId, userId],
    );
    const token = tokens[0]?.token;
    if (!token) return c.json({ error: { code: "SHARE_TOKEN_CREATE_FAILED", message: "暂时无法创建分享链接。" } }, 500);
    return c.json({ ok: true, token, path: `/share/book/${token}` });
  });

  /** 作品海报数据（属主）：全部来自 book / book_chapter / agent 三张表的真数。 */
  app.get("/api/v1/decon-share/book-poster-data", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const bookId = (c.req.query("bookId") ?? "").trim();
    if (!bookId) return c.json({ error: { code: "INVALID_INPUT", message: "缺少 bookId。" } }, 400);
    const books = await queryStrict<{ slug: string; title: string; genre: string; target_chapters: number; owner_user_id: string | null }>(
      `SELECT slug, title, genre, target_chapters, owner_user_id FROM book WHERE slug=$1 LIMIT 1`,
      [bookId],
    );
    const book = books[0];
    if (!book) return c.json({ error: { code: "NOT_FOUND", message: "作品不存在。" } }, 404);
    if (book.owner_user_id !== userId) {
      return c.json({ error: { code: "FORBIDDEN", message: "只有作品主人能出海报。" } }, 403);
    }
    const chapterRows = await queryStrict<{ written: string; words: string | null }>(
      `SELECT count(*) FILTER (WHERE word_count > 0) AS written, sum(word_count) AS words
       FROM book_chapter WHERE book_id=$1`,
      [bookId],
    );
    const agentRows = await queryStrict<{ n: string }>(
      `SELECT count(*) AS n FROM agent WHERE origin=$1`,
      [`book:${bookId}`],
    );
    const ownerRows = await queryStrict<{ username: string; email: string }>(
      `SELECT username, email FROM app_user WHERE id::text=$1`,
      [userId],
    );
    const owner = ownerRows[0];
    return c.json({
      title: book.title,
      genre: book.genre,
      chaptersWritten: Number(chapterRows[0]?.written ?? 0),
      targetChapters: book.target_chapters,
      totalWords: Number(chapterRows[0]?.words ?? 0),
      agentCount: Number(agentRows[0]?.n ?? 0),
      creatorName: owner?.username || owner?.email?.split("@")[0] || "",
    });
  });

  /** 作品分享视图（匿名，token 即授权）：分享页与海报落地面。 */
  app.get("/api/v1/share/book/:token", async (c) => {
    const token = c.req.param("token");
    if (!isSafeShareToken(token)) return c.json({ error: { code: "NOT_FOUND", message: "分享链接无效。" } }, 404);
    const tokens = await queryStrict<ShareTokenRow>(
      `SELECT token, asset_id::text AS asset_id, slug, created_by, source FROM decon_share_token WHERE token=$1 AND source='book'`,
      [token],
    );
    const row = tokens[0];
    if (!row) return c.json({ error: { code: "NOT_FOUND", message: "分享链接已失效。" } }, 404);
    const books = await queryStrict<{ slug: string; title: string; genre: string; target_chapters: number; owner_user_id: string | null; cover_key: string | null }>(
      `SELECT slug, title, genre, target_chapters, owner_user_id, cover_key FROM book WHERE slug=$1 LIMIT 1`,
      [row.slug],
    );
    const book = books[0];
    if (!book) return c.json({ error: { code: "NOT_FOUND", message: "作品不存在。" } }, 404);
    const chapterRows = await queryStrict<{ written: string; words: string | null }>(
      `SELECT count(*) FILTER (WHERE word_count > 0) AS written, sum(word_count) AS words
       FROM book_chapter WHERE book_id=$1`,
      [book.slug],
    );
    const agentRows = await queryStrict<{ n: string }>(
      `SELECT count(*) AS n FROM agent WHERE origin=$1`,
      [`book:${book.slug}`],
    );
    const ownerRows = await queryStrict<{ username: string; email: string }>(
      `SELECT username, email FROM app_user WHERE id::text=$1`,
      [book.owner_user_id ?? ""],
    );
    const owner = ownerRows[0];
    return c.json({
      title: book.title,
      genre: book.genre,
      chaptersWritten: Number(chapterRows[0]?.written ?? 0),
      targetChapters: book.target_chapters,
      totalWords: Number(chapterRows[0]?.words ?? 0),
      agentCount: Number(agentRows[0]?.n ?? 0),
      creatorName: owner?.username || owner?.email?.split("@")[0] || "",
      coverUrl: await coverUrl(book.cover_key ?? "").catch(() => null),
    });
  });

  /* ── 以下两条匿名可读：token 即授权 ───────────────────────────────── */

  app.get("/api/v1/share/decon/:token", async (c) => {
    const token = c.req.param("token");
    if (!isSafeShareToken(token)) return c.json({ error: { code: "NOT_FOUND", message: "分享链接无效。" } }, 404);
    const tokens = await queryStrict<ShareTokenRow>(
      `SELECT token, asset_id::text AS asset_id, slug, created_by FROM decon_share_token WHERE token=$1 AND source='deconstruction'`,
      [token],
    );
    const row = tokens[0];
    if (!row) return c.json({ error: { code: "NOT_FOUND", message: "分享链接已失效。" } }, 404);
    const assets = await queryStrict<{
      slug: string; title: string; author: string | null; creator_name: string | null;
      summary: string; tags: string[]; unlock_price_yuan: string; graph_id: string | null;
    }>(
      `SELECT slug,title,author,creator_name,summary,tags,unlock_price_yuan::text,graph_id FROM asset WHERE id=$1`,
      [row.asset_id],
    );
    const asset = assets[0];
    if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "拆书资产不存在。" } }, 404);
    const runtime = options.tianwangRuntime;
    const contentAccess = await assetAccessGate(c, "book", row.asset_id);
    const categories = runtime && !contentAccess
      ? await runtime.listAssetCategories(row.slug).catch(() => [])
      : [];
    return c.json({
      slug: row.slug,
      title: asset.title,
      author: asset.author,
      creatorName: asset.creator_name,
      summary: asset.summary,
      tags: asset.tags,
      priceYuan: Number(asset.unlock_price_yuan), unlocked: !contentAccess,
      reuseCount: await reuseCountForAsset(Number(row.asset_id)).catch(() => 0),
      categories,
    });
  });

  /** 实体全档案（匿名）：分享页点开一张实体卡后展开的完整信息。 */
  app.get("/api/v1/share/decon/:token/dossier", async (c) => {
    const token = c.req.param("token");
    if (!isSafeShareToken(token)) return c.json({ error: { code: "NOT_FOUND", message: "分享链接无效。" } }, 404);
    const entityId = (c.req.query("entityId") ?? "").trim();
    if (!entityId) return c.json({ error: { code: "INVALID_INPUT", message: "缺少 entityId。" } }, 400);
    const tokens = await queryStrict<ShareTokenRow>(
      `SELECT token, asset_id::text AS asset_id, slug, created_by FROM decon_share_token WHERE token=$1 AND source='deconstruction'`,
      [token],
    );
    const row = tokens[0];
    if (!row) return c.json({ error: { code: "NOT_FOUND", message: "分享链接已失效。" } }, 404);
    const runtime = options.tianwangRuntime;
    if (!runtime) return c.json({ error: { code: "UNAVAILABLE", message: "档案视图暂不可用。" } }, 503);
    const dossier = await runtime.readEntityDossier(row.slug, entityId).catch(() => null);
    if (!dossier) return c.json({ error: { code: "NOT_FOUND", message: "档案不存在。" } }, 404);
    return c.json({
      id: dossier.id, name: dossier.name, kind: dossier.kind, category: dossier.category,
      summary: dossier.summary, highlights: dossier.highlights,
      sections: dossier.sections.map((section) => ({
        title: section.title,
        fields: section.fields.map((field) => ({ label: field.label, value: field.value })),
      })),
      relations: dossier.relations.slice(0, 8).map((relation) => ({
        name: relation.name, kind: relation.kind, category: relation.category, polarity: relation.polarity,
      })),
    });
  });

  /** 翻一整类资产（只读、分页——同详情页的口径）。 */
  app.get("/api/v1/share/decon/:token/assets/:kind", async (c) => {
    const token = c.req.param("token");
    if (!isSafeShareToken(token)) return c.json({ error: { code: "NOT_FOUND", message: "分享链接无效。" } }, 404);
    const tokens = await queryStrict<ShareTokenRow>(
      `SELECT token, asset_id::text AS asset_id, slug, created_by FROM decon_share_token WHERE token=$1 AND source='deconstruction'`,
      [token],
    );
    const row = tokens[0];
    if (!row) return c.json({ error: { code: "NOT_FOUND", message: "分享链接已失效。" } }, 404);
    const runtime = options.tianwangRuntime;
    if (!runtime) return c.json({ error: { code: "UNAVAILABLE", message: "资产视图暂不可用。" } }, 503);
    const offset = Number(c.req.query("offset") ?? 0);
    return c.json(await runtime.readAssetPage(
      row.slug, c.req.param("kind"), Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0,
    ));
  });

  app.route("/", createWorkShareRoutes(options));
  return app;
}
