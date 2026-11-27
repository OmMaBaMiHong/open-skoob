import { assetAccessGate } from "./resource-access.js";
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { getAgent, listAgents, queryStrict } from "@skoob/core/db";
import type { StudioTianwangRuntime } from "./tianwang-runtime.js";
import { buildDossierLayout } from "./entity-dossier-layout.js";
import { identityOf } from "./auth-context.js";

const works = {
  short: { table: "short_story", fields: "COALESCE(NULLIF(title,''),'未命名短篇') AS title, synopsis AS description", label: "短篇小说" },
  screenplay: { table: "screenplay_project", fields: "title, concat(CASE form WHEN 'motion_comic' THEN '漫剧' ELSE '短剧' END, ' · ', CASE mode WHEN 'adapt' THEN '改编剧本' ELSE '原创剧本' END) AS description", label: "剧本", recoverable: true },
  production: { table: "production_project", fields: "title, concat(CASE form WHEN 'motion_comic' THEN '漫剧' ELSE '短剧' END, ' · ', COALESCE(directory_summary->>'episodeCount','0'), ' 集 · ',COALESCE(directory_summary->>'shotCount','0'),' 镜') AS description", label: "短剧制作", recoverable: true },
} as const;

function shareWork(kind: string) {
  return Object.hasOwn(works, kind) ? works[kind as keyof typeof works] : null;
}

function numericId(id: string) {
  return /^[1-9]\d{0,18}$/u.test(id) && BigInt(id) <= 9223372036854775807n;
}

function activeProject(work: NonNullable<ReturnType<typeof shareWork>>) {
  return "recoverable" in work ? " AND library_deleted_at IS NULL" : "";
}

/** Additional read-only projections for the three work landing templates. */
export function createWorkShareRoutes(options: { tianwangRuntime?: StudioTianwangRuntime }) {
  const app = new Hono();
  const setDeleted = async (kind: string, id: string, userId: string, deleted: boolean) => {
    const work = shareWork(kind);
    if (!work || !("recoverable" in work) || !numericId(id)) return false;
    const [row] = await queryStrict<{ id: string }>(`UPDATE ${work.table}
      SET library_deleted_at=CASE WHEN $3 THEN COALESCE(library_deleted_at,now()) ELSE NULL END
      WHERE id=$1 AND owner_user_id=$2 RETURNING id`, [id, userId, deleted]);
    return Boolean(row);
  };
  app.on(["DELETE", "POST"], ["/api/v1/library/works/:kind/:id/deleted"], async c => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { message: "请先登录。" } }, 401);
    const { kind, id } = c.req.param();
    if (!await setDeleted(kind, id, userId, c.req.method === "DELETE")) {
      return c.json({ error: { message: "作品不存在或你没有管理权限。" } }, 404);
    }
    return c.json({ ok: true });
  });
  app.post("/api/v1/library/works/:kind/:id/share", async c => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { message: "请先登录。" } }, 401);
    const { kind, id } = c.req.param();
    const work = shareWork(kind);
    if (!work || !numericId(id)) {
      return c.json({ error: { message: "作品不存在。" } }, 404);
    }
    const [grant] = await queryStrict<{ token: string }>(
      `INSERT INTO decon_share_token (token, asset_id, slug, created_by, source)
       SELECT $1, id, id::text, $2, $3 FROM ${work.table} WHERE id=$4 AND owner_user_id=$2${activeProject(work)}
       ON CONFLICT (source, slug) DO UPDATE SET slug=EXCLUDED.slug
         WHERE decon_share_token.created_by=EXCLUDED.created_by
       RETURNING token`, [randomBytes(16).toString("hex"), userId, kind, id]);
    if (!grant) return c.json({ error: { message: "作品不存在或你没有分享权限。" } }, 404);
    return c.json({ path: `/share/work/${kind}/${grant.token}` });
  });
  app.get("/api/v1/share/work/:kind/:token", async c => {
    const { kind, token } = c.req.param();
    const work = shareWork(kind);
    const notFound = () => c.json({ error: { message: "分享链接已失效。" } }, 404);
    if (!work || !/^[0-9a-f]{32}$/u.test(token)) return notFound();
    const [grant] = await queryStrict<{ asset_id: string; created_by: string }>(
      "SELECT asset_id, created_by FROM decon_share_token WHERE token=$1 AND source=$2", [token, kind]);
    if (!grant) return notFound();
    const [preview] = await queryStrict<{ title: string; description: string | null }>(
      `SELECT ${work.fields} FROM ${work.table} WHERE id=$1 AND owner_user_id=$2${activeProject(work)}`, [grant.asset_id, grant.created_by]);
    if (!preview) return notFound();
    c.header("Cache-Control", "no-store");
    return c.json({ ...preview, typeLabel: work.label });
  });
  app.get("/api/v1/share/:source/:token/presentation/:view", async (c) => {
    const { source, token, view } = c.req.param();
    if (!/^[0-9a-f]{32}$/.test(token) || !["decon", "book"].includes(source)) {
      return c.json({ error: { message: "分享链接无效。" } }, 404);
    }
    const [share] = await queryStrict<{ slug: string; asset_id: string }>(
      `SELECT slug,asset_id::text FROM decon_share_token WHERE token=$1 AND source=$2`,
      [token, source === "book" ? "book" : "deconstruction"],
    );
    if (!share) return c.json({ error: { message: "分享链接已失效。" } }, 404);
    // Revoked/deleted source objects cannot be read using a surviving token.
    const [book] = source === "book"
      ? await queryStrict<{ config: Record<string, unknown> }>("SELECT config FROM book WHERE slug=$1", [share.slug])
      : await queryStrict<{ config: Record<string, unknown> }>("SELECT '{}'::jsonb AS config FROM asset WHERE id=$1", [share.asset_id]);
    if (!book) return c.json({ error: { message: "作品不存在。" } }, 404);
    if (source === "decon") {
      const [asset] = await queryStrict<{ visibility: string; graph_id: string | null; slug: string }>(
        "SELECT visibility,graph_id,slug FROM asset WHERE id=$1", [share.asset_id]);
      if (!asset || asset.visibility !== "public") return c.json({ error: { code: "NOT_FOUND", message: "分享链接无效。" } }, 404);
      const denied = await assetAccessGate(c, "book", share.asset_id);
      if (denied) return denied;
    }
    const runtime = options.tianwangRuntime;
    try {
      if (view === "graph") {
        const graphId = source === "book" ? book.config.tianyanGraphId : share.slug;
        if (!graphId) return c.json({ nodes: [], edges: [], capturedAt: new Date().toISOString() });
        if (!runtime?.readShareGraph) return c.json({ error: { message: "图谱暂不可用，请稍后重试。" } }, 503);
        const graph = await runtime.readShareGraph(String(graphId), source as "book" | "decon");
        if (!graph) return c.json({ error: { message: "图谱暂不可用，请稍后重试。" } }, 503);
        return c.json(graph);
      }
      if (view === "characters" && source === "book") {
        const offset = Math.max(0, Math.floor(Number(c.req.query("offset")) || 0));
        const agents = await listAgents({ origin: `book:${share.slug}`, limit: 50, offset });
        const [count] = await queryStrict<{ n: string }>("SELECT count(*) AS n FROM agent WHERE origin=$1", [`book:${share.slug}`]);
        return c.json({ total: Number(count.n), items: agents.map(a => ({ id: a.uid, entityId: a.uid, name: a.name, summary: a.bio || a.persona, fields: [] })) });
      }
      if (view === "dossier") {
        const id = c.req.query("entityId")?.trim();
        if (!id) return c.json({ error: { message: "缺少档案编号。" } }, 400);
        if (source === "decon") {
          if (!runtime) return c.json({ error: { message: "档案暂不可用，请稍后重试。" } }, 503);
          const dossier = await runtime.readEntityDossier(share.slug, id);
          if (!dossier) return c.json({ error: { message: "本书中没有这份档案。" } }, 404);
          return c.json(dossier);
        }
        const agent = await getAgent(id);
        if (!agent || agent.origin !== `book:${share.slug}`) return c.json({ error: { message: "本书中没有这份档案。" } }, 404);
        const layout = buildDossierLayout({ name: agent.name, type: agent.kind,
          extra: JSON.stringify(agent.profileExtra ?? {}), persona: agent.persona, bio: agent.bio,
          appearance: agent.appearance, goal: agent.goal, conflict: agent.conflict,
          abilities: agent.abilities, relationships: agent.relationships, growth: agent.growth,
        });
        const sections = layout.sections.map(s => ({ title: s.title, fields: s.fields }));
        if (layout.legacyFields.length) sections.push({ title: "补充档案", fields: layout.legacyFields });
        if (agent.behavior) sections.push({ title: "行为模式", fields: [{ label: "行为", value: agent.behavior }] });
        return c.json({ id: agent.uid, name: agent.name, kind: agent.kind, category: layout.category,
          summary: agent.bio || agent.persona, highlights: [], aliases: [], sections,
          structure: null, relations: [], chapters: [], chaptersTruncated: false, relationsTruncated: false });
      }
      return c.json({ error: { message: "视图不存在。" } }, 404);
    } catch {
      return c.json({ error: { message: "作品资料暂时读取失败，请重试。" } }, 503);
    }
  });
  return app;
}
