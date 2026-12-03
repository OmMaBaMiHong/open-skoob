import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createHash } from "node:crypto";
import { getPool, queryStrict, invalidateAssetCache, readNovelLocator, deconstructionCompletedSql } from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { ApiError } from "./errors.js";
import { DECONSTRUCTION_OWNER_SQL } from "./deconstruction-access.js";
import { templateCloudOrigin } from "./cloud-templates.js";
import { ContributionBundleSchema, CONTRIBUTION_FIELDS, CONTRIBUTION_RELATIONS, contributionFields, contributionProperties, type ContributionBundle } from "./template-contribution-bundle.js";
import { CLOUD_MOTHER_LOCAL_PREFIX, exportContributionReference, publishContributionReference } from "./template-contribution-reference.js";
import { z } from "zod";
import { assertGraphAccessForUser, graphAccessGate } from "./resource-access.js";
export interface ContributionGraph {
  executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]>;
  executeWrite(cypher: string, params?: Record<string, unknown>): Promise<unknown>;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const UploadSchema = z.object({ bundle: ContributionBundleSchema, public: z.boolean().default(true) }).strict();

/** Revisions are immutable. PG changes the visible pointer only after every graph write succeeds. */
async function importGraph(graph: ContributionGraph, bundle: ContributionBundle, graphId: string) {
  const nodes = bundle.nodes.map(node => ({ ...node, properties: contributionFields(node.label, node.properties) }));
  const clauses = Object.keys(CONTRIBUTION_FIELDS).map(label => `
    FOREACH (item IN [n IN $nodes WHERE n.label='${label}'] |
      MERGE (n:${label}:ContributedTemplate {graph_id:$graphId, contribution_key:item.key})
      SET n += item.properties, n.id=$graphId+':'+item.key, n.uuid=$graphId+':'+item.key)`);
  clauses.push("WITH 1 AS importedRoot");
  for (const type of CONTRIBUTION_RELATIONS) clauses.push(`
    CALL { WITH $edges AS edges UNWIND [e IN edges WHERE e.type='${type}'] AS e
      MATCH (a:ContributedTemplate {graph_id:$graphId,contribution_key:e.from}), (b:ContributedTemplate {graph_id:$graphId,contribution_key:e.to})
      MERGE (a)-[r:${type}]->(b) SET r += e.properties RETURN count(*) AS count_${type} }`);
  await graph.executeWrite(clauses.join("\n") + " RETURN 1 AS imported", { graphId, nodes, edges: bundle.edges });
}

export async function contributionGraphId(slug: string): Promise<string> {
  if (!slug.startsWith("contributed-")) return slug;
  const [row] = await queryStrict<{ graph_id: string }>("SELECT graph_id FROM book_catalog WHERE slug=$1 AND template_only", [slug]);
  return row?.graph_id ?? slug;
}

type TemplateBook = { title: string; author: string | null; short_description: string; tags: string[]; graph_id: string; template_only: boolean };

/** Downloads are private to the account and pinned to the edition selected at installation. */
export function createCloudMotherInstaller(options: { graph: () => Promise<ContributionGraph>; root: string }) {
  const lookup=async (owner:string,origin:string,slug:string)=>{
    const [row]=await queryStrict<{local_slug:string;local_skill_id:string}>(`SELECT local_slug,local_skill_id
      FROM cloud_mother_install WHERE owner_user_id=$1 AND cloud_origin=$2 AND cloud_slug=$3`,[owner,origin,slug]);
    return row ? { slug:row.local_slug,skillId:row.local_skill_id } : null;
  };
  return {
    lookup,
    async install(owner:string,origin:string,slug:string,raw:unknown) {
      const bundle=ContributionBundleSchema.parse(raw);
      const {reference}=bundle;
      if(bundle.sourceId!==slug || !reference) throw new ApiError(409,"INVALID_TEMPLATE_BUNDLE","下载包与所选母本或发布版本不一致。");
      const installed=await lookup(owner,origin,slug);
      if(installed) return installed;
      const localSlug=`${CLOUD_MOTHER_LOCAL_PREFIX}${digest(JSON.stringify([owner,origin,slug,reference.skill.id,reference.skill.indexRevision])).slice(0,36)}`;
      const graph=await options.graph(),pool=getPool();
      if(!pool) throw new ApiError(503,"STORAGE_UNAVAILABLE","本地母本库暂不可用。");
      const localSkillId=await publishContributionReference({root:options.root,owner,slug:localSlug,graphId:localSlug,title:bundle.book.title,reference});
      const client=await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[JSON.stringify([owner,origin,slug])]);
        const [prior]=(await client.query<{local_slug:string;local_skill_id:string}>(`SELECT local_slug,local_skill_id
          FROM cloud_mother_install WHERE owner_user_id=$1 AND cloud_origin=$2 AND cloud_slug=$3`,[owner,origin,slug])).rows;
        if(prior) {
          await client.query("COMMIT");
          return {slug:prior.local_slug,skillId:prior.local_skill_id};
        }
        await importGraph(graph,bundle,localSlug);
        await client.query(`INSERT INTO cloud_mother_install(owner_user_id,cloud_origin,cloud_slug,cloud_skill_id,index_revision,local_slug,local_skill_id)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,[owner,origin,slug,reference.skill.id,reference.skill.indexRevision,localSlug,localSkillId]);
        await client.query("COMMIT");
        return {slug:localSlug,skillId:localSkillId};
      } catch(error) {
        await client.query("ROLLBACK").catch(()=>undefined);
        throw error;
      } finally { client.release(); }
    },
  };
}

export function createTemplateContributionRoutes(options: { graph: () => Promise<ContributionGraph>; root: string }) {
  const app = new Hono();
  app.use("/api/v1/tianwang/contributions", bodyLimit({ maxSize: 32 * 1024 * 1024 }));
  app.post("/api/v1/tianwang/contributions", async c => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "连接官方账号后即可贡献模板，无需订阅套餐。" } }, 401);
    const input = UploadSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: { code: "INVALID_TEMPLATE_BUNDLE", message: input.error.issues[0]?.message || "模板包格式不正确" } }, 400);
    const { bundle, public: publish } = input.data;
    const slug = `contributed-${digest(JSON.stringify([userId, bundle.sourceId])).slice(0, 40)}`;
    const revision = digest(JSON.stringify(bundle));
    const graphId = `${slug}-${revision.slice(0, 16)}`;
    const pool = getPool();
    if (!pool) return c.json({ error: { code: "STORAGE_UNAVAILABLE", message: "云端资产库暂不可用，请稍后重试。" } }, 503);
    // 图谱句柄在开事务前取好：取引擎要读用户模型配置（走连接池），放进事务里，
    // 内嵌库单会话下另起的连接要等事务结束，就是卡死。
    let graph: ContributionGraph;
    try { graph = await options.graph(); }
    catch { return c.json({ error: { code: "CONTRIBUTION_FAILED", message: "模板尚未完整入库，请稍后重试。原有成果保留，不会重复创建。" } }, 503); }
    let skillId: string | null = null;
    if (bundle.reference) {
      try {
        skillId = await publishContributionReference({ root: options.root, owner: userId, slug, graphId, title: bundle.book.title, reference: bundle.reference });
      } catch (error) {
        console.error("[template-contribution] Skill publication failed", error instanceof Error ? error.message : "storage failure");
        return c.json({ error: { code: "CONTRIBUTION_FAILED", message: "母本 Skill 尚未完整入库，请重试。原有成果保留。" } }, 503);
      }
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [slug]);
      const existing = (await client.query("SELECT id::text,creator_user_id,graph_id FROM asset WHERE type='book' AND slug=$1", [slug])).rows[0];
      if (existing && existing.creator_user_id !== userId) throw new Error("Asset ownership mismatch");
      if (existing?.graph_id !== graphId) await importGraph(graph, bundle, graphId);
      const agents = bundle.nodes.filter(n => n.label === "Entity" && n.properties.persona).length;
      const chapters = bundle.nodes.filter(n => n.label === "Chapter").length;
      const asset = (await client.query(`INSERT INTO asset(type,slug,title,author,creator_user_id,visibility,review_status,graph_id,summary,tags,source,origin)
        VALUES('book',$1,$2,$3,$4,$5,'approved',$6,$7,$8,'contribution','deconstructed')
        ON CONFLICT(slug) WHERE type='book' DO UPDATE SET title=EXCLUDED.title,author=EXCLUDED.author,
          visibility=CASE WHEN asset.visibility='public' THEN 'public' ELSE EXCLUDED.visibility END,review_status='approved',graph_id=EXCLUDED.graph_id,summary=EXCLUDED.summary,tags=EXCLUDED.tags,
          version=asset.version+CASE WHEN asset.graph_id=EXCLUDED.graph_id THEN 0 ELSE 1 END
        RETURNING id::text,version,visibility`, [slug, bundle.book.title, bundle.book.author, userId, publish ? "public" : "private", graphId, bundle.book.summary, bundle.book.tags])).rows[0];
      /*
       * 贡献模板即视为「已完成拆书」：导入时直接写全书完成回执。
       * 9/20 的完成回执门槛（deconstructed_at + audit_report.passed + 章数对账）
       * 上线后这里没跟上，导致线上贡献记录永远显示「已暂停 · 已保存拆书进度」，
       * 也拿不到「查看成果」入口——补齐回执，状态与本地一致。
       */
      const auditReport = JSON.stringify({ passed: true, completion: { assetsProcessed: true, bookChapters: chapters, analyzedChapters: chapters } });
      await client.query(`INSERT INTO book_catalog(slug,title,author,tags,short_description,deconstruction_status,stage,graph_id,asset_id,agent_count,uploaded_by,deconstructed_by,template_only,book_chapters,scope_chapters,deconstructed_at,audit_report)
        VALUES($1,$2,$3,$4,$5,'ready','ready',$6,$7,$8,$9,$9,true,$10,$10,now(),$11::jsonb)
        ON CONFLICT(slug) DO UPDATE SET title=EXCLUDED.title,author=EXCLUDED.author,tags=EXCLUDED.tags,
          short_description=EXCLUDED.short_description,graph_id=EXCLUDED.graph_id,agent_count=EXCLUDED.agent_count,
          book_chapters=EXCLUDED.book_chapters,scope_chapters=EXCLUDED.scope_chapters,
          deconstruction_status='ready',stage='ready',paused_at=NULL,failed_stage=NULL,
          deconstructed_at=COALESCE(book_catalog.deconstructed_at,now()),audit_report=EXCLUDED.audit_report`,
      [slug, bundle.book.title, bundle.book.author, bundle.book.tags, bundle.book.summary, graphId, asset.id, agents, userId, chapters, auditReport]);
      await client.query("COMMIT");
      invalidateAssetCache();
      return c.json({ assetId: asset.id, slug, graphId, skillId, title: bundle.book.title, visibility: asset.visibility, revision, version: asset.version, originalIncluded: false });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("[template-contribution] import failed", error instanceof Error ? error.message : "storage failure");
      return c.json({ error: { code: "CONTRIBUTION_FAILED", message: "模板尚未完整入库，请稍后重试。原有成果保留，不会重复创建。" } }, 503);
    } finally { client.release(); }
  });

  async function exportBundle(slug: string, owner: string): Promise<ContributionBundle | null> {
    const [deconstructed] = await queryStrict<TemplateBook>(
      `SELECT bc.* FROM book_catalog bc WHERE bc.slug=$2 AND (${deconstructionCompletedSql("bc")}) AND (${DECONSTRUCTION_OWNER_SQL})`, [owner, slug]);
    const written = deconstructed ? undefined : (await queryStrict<{ title: string }>(
      "SELECT title FROM book WHERE slug=$1 AND owner_user_id=$2 AND status='completed'", [slug, owner],
    ))[0];
    const writtenLocator = written ? await readNovelLocator("book", slug) : null;
    const book = deconstructed ?? (writtenLocator && written ? {
      title: written.title, author: null, short_description: "", tags: [], graph_id: writtenLocator.graphId, template_only: false,
    } : undefined);
    return book ? exportGraphBundle(slug, book, written ? "book" : "source") : null;
  }

  async function exportGraphBundle(slug: string, book: TemplateBook, kind: "book" | "source", referenceSourceId = digest(JSON.stringify([options.root, slug]))) {
    const graph = await options.graph();
    const graphId = book.graph_id || slug;
    const reference = await exportContributionReference(slug, graphId, kind, book.template_only);
    const rows = await graph.executeRead<{ key: string; labels: string[]; properties: Record<string, unknown> }>(
      `MATCH (root:Graph {graph_id:$graphId})
       OPTIONAL MATCH (root)-[:HAS_ENTITY|HAS_CHAPTER|HAS_VOLUME|HAS_ARC|HAS_CYCLE|HAS_OUTLINE|HAS_FORESHADOW|HAS_GOLDEN_THREE|HAS_TYPE|HAS_RELTYPE|HAS_WRITING_OBSERVATION]->(asset {graph_id:$graphId})
       WITH root,collect(DISTINCT asset) AS assets
       UNWIND [root]+assets AS n
       RETURN elementId(n) AS key,labels(n) AS labels,properties(n) AS properties ORDER BY key`, { graphId });
    const nodes = rows.flatMap(row => {
      const label = row.labels.find(l => Object.hasOwn(CONTRIBUTION_FIELDS, l)) as keyof typeof CONTRIBUTION_FIELDS | undefined;
      return label ? [{ key: row.key, label, properties: contributionFields(label, row.properties) }] : [];
    });
    const ids = new Set(nodes.map(n => n.key));
    const edges = (await graph.executeRead<ContributionBundle['edges'][number]>(
      `UNWIND $nodeIds AS key
       MATCH (a)-[r]->(b {graph_id:$graphId}) WHERE elementId(a)=key AND type(r) IN $types
       RETURN elementId(a) AS from,elementId(b) AS to,type(r) AS type,properties(r) AS properties ORDER BY from,type,to`,
      { graphId,nodeIds:[...ids],types:CONTRIBUTION_RELATIONS }))
      .filter(e => ids.has(e.from) && ids.has(e.to))
      .map(e => ({ ...e, properties: contributionProperties(["summary", "description", "evidence", "chapters", "weight"], e.properties) }));
    const bundle = ContributionBundleSchema.safeParse({ schemaVersion: reference ? 2 : 1, sourceId: referenceSourceId,
      ...(reference ? { reference } : {}), book: { title: book.title, author: book.author || "", summary: book.short_description || "", tags: book.tags ?? [] }, nodes, edges });
    if (!bundle.success) throw new ApiError(409, "INVALID_TEMPLATE_BUNDLE", bundle.error.issues[0]?.message ?? "母本成果无法打包");
    return bundle.data;
  }
  app.get("/api/v1/tianwang/books/:slug/mother-package", async c => {
    const {userId}=await identityOf(c),slug=c.req.param("slug");
    if(!userId) return c.json({error:{code:"LOGIN_REQUIRED",message:"请先登录以下载已授权的母本。"}},401);
    const access=await graphAccessGate(c,slug,true);
    if(access) return access;
    type CatalogEntry = TemplateBook & { slug: string };
    const [catalog]=await queryStrict<CatalogEntry>(`SELECT slug,title,author,short_description,tags,graph_id,template_only
      FROM book_catalog bc WHERE (slug=$1 OR graph_id=$1) AND (${deconstructionCompletedSql("bc")})
      ORDER BY (slug=$1) DESC LIMIT 1`,[slug]);
    const [written]=catalog ? [] : await queryStrict<CatalogEntry>(`SELECT a.slug,a.title,a.author,a.summary AS short_description,a.tags,
      a.graph_id,false AS template_only FROM asset a WHERE a.type='book' AND (a.slug=$1 OR a.graph_id=$1)
      ORDER BY (a.slug=$1) DESC LIMIT 1`,[slug]);
    const book=catalog ?? written;
    if(!book) return c.json({error:{code:"RESOURCE_NOT_FOUND",message:"已选母本没有可下载的拆书成果。"}},404);
    const graphId=book.graph_id || book.slug;
    await assertGraphAccessForUser(graphId,userId,true);
    const sourceLocator = book.template_only ? null : await readNovelLocator("source",book.slug);
    const kind = book.template_only || sourceLocator?.graphId === graphId ? "source" : "book";
    const current=await exportGraphBundle(book.slug,book,kind,slug);
    if(!current.reference) throw new ApiError(409,"SKILL_UNAVAILABLE","已选母本缺少已发布的 Skill 或索引。");
    const after=await exportContributionReference(book.slug,graphId,kind,book.template_only);
    if(!after || after.skill.id!==current.reference.skill.id || after.skill.indexRevision!==current.reference.skill.indexRevision)
      throw new ApiError(409,"SOURCE_CHANGED","母本发布版本已变化，请重新下载。");
    c.header("Cache-Control","private, no-store");
    return c.json(current);
  });
  app.get("/api/v1/deconstructions/:slug/template-bundle", async c => {
    const { userId } = await identityOf(c);
    const bundle = userId ? await exportBundle(c.req.param("slug"), userId) : null;
    if (!bundle) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "只能导出本人已完成的拆书或长篇作品。" } }, 404);
    c.header("Cache-Control", "private, no-store");
    c.header("Content-Disposition", `attachment; filename="skoob-template.json"`);
    return c.json(bundle);
  });
  app.post("/api/v1/deconstructions/:slug/cloud-upload", async c => {
    const identity = await identityOf(c);
    if (!identity.userId || !identity.accessToken) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先连接官方账号。" } }, 401);
    const origin = templateCloudOrigin();
    if (!origin) return c.json({ error: { code: "ALREADY_ON_PLATFORM", message: "当前成果已在平台上，直接使用公开开关即可。" } }, 409);
    const body = await c.req.json().catch(() => null);
    if (body?.public !== undefined && typeof body.public !== "boolean") return c.json({ error: { code: "INVALID_INPUT", message: "请选择上传为私有或公开模板。" } }, 400);
    const bundle = await exportBundle(c.req.param("slug"), identity.userId);
    if (!bundle) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "只能上传本人已完成的拆书或长篇作品。" } }, 404);
    if (!bundle.reference) return c.json({ error: { code: "SKILL_UNAVAILABLE", message: "这本书的母本 Skill 或索引尚未发布，请从原作品恢复发布后重试。" } }, 409);
    try {
      const response = await fetch(`${origin}/api/v1/tianwang/contributions`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(120_000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${identity.accessToken}`, "X-Skoob-User": identity.userId }, body: JSON.stringify({ bundle, public: body?.public ?? true }) });
      return new Response(response.body, { status: response.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    } catch { return c.json({ error: { code: "CLOUD_UNAVAILABLE", message: "暂时无法确认云端上传结果，请重试核对；本地成果保留。" } }, 502); }
  });
  return app;
}
