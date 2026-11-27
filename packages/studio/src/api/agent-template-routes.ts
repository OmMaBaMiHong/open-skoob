import type { Hono } from "hono";
import { queryStrict } from "@skoob/core/db";
import { queryAgentTemplates, type Neo4jService } from "@skoob/tianyan";
import { identityOf } from "./auth-context.js";
import { assetAccessGate } from "./resource-access.js";

export function registerAgentTemplateReadRoutes(app: Hono, graph: () => Promise<Neo4jService>) {
  app.get("/api/v1/agent-templates", async c => {
    const started = performance.now();
    const { userId } = await identityOf(c);
    const mine = c.req.query("scope") === "mine";
    const rows = await queryStrict<{ slug: string; creator_user_id: string | null }>(
      `SELECT slug,creator_user_id FROM asset WHERE type='agent' AND
       ${mine ? "creator_user_id=$1" : "((visibility='public' AND review_status='approved') OR ($1::text IS NOT NULL AND creator_user_id=$1))"}`, [userId]);
    const templates = rows.length ? await queryAgentTemplates(await graph(), { summary: true, ids: rows.map(row => row.slug) }) : [];
    const owners = new Map(rows.map(row => [row.slug, row.creator_user_id]));
    c.header("Server-Timing", `directory;dur=${(performance.now() - started).toFixed(1)}`);
    return c.json({ templates: templates.map(({ content, ...template }) => ({ ...template, isMine: Boolean(userId && owners.get(template.id) === userId) })) });
  });
  app.get("/api/v1/agent-templates/:id", async c => {
    const id = c.req.param("id");
    const denied = await assetAccessGate(c, "agent", id);
    if (denied) return denied;
    const [template] = await queryAgentTemplates(await graph(), { id });
    return template ? c.json({ template }) : c.json({ error: { code: "TEMPLATE_NOT_FOUND", message: "没有找到这份分身。" } }, 404);
  });
}
