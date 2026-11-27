import { createPromptLibraryRoutes } from "./prompt-library-routes.js";
import { Hono } from "hono";
import { CREATION_TEMPLATE_FILES, CREATION_TEMPLATE_LABELS, CREATION_TEMPLATE_PREFIX, defaultCreationTemplate, parseStepSkillSource, type CreationTemplateId } from "@skoob/core";
import { getPlatformConfig, setPlatformConfig } from "@skoob/core/db";
import { isAdminRequest } from "./auth-context.js";

export function createCreationTemplateRoutes(): Hono {
  const app = new Hono();
  app.use("/api/v1/admin/creation-templates/*", async (c, next) => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED", message: "仅平台管理员可管理创作模板。" }, 403);
    await next();
  });
  app.get("/api/v1/admin/creation-templates", async c => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const templates = await Promise.all((Object.keys(CREATION_TEMPLATE_LABELS) as CreationTemplateId[]).map(async id => {
      const saved = await getPlatformConfig(CREATION_TEMPLATE_PREFIX + id);
      return { id, name: CREATION_TEMPLATE_LABELS[id], content: saved || defaultCreationTemplate(id), customized: Boolean(saved) };
    }));
    return c.json({ templates });
  });
  app.put("/api/v1/admin/creation-templates/:id", async c => {
    const id = c.req.param("id") as CreationTemplateId;
    if (!Object.hasOwn(CREATION_TEMPLATE_LABELS, id)) return c.json({ error: "UNKNOWN_TEMPLATE" }, 404);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.content !== "string" || !body.content.trim() || body.content.length > 100000) return c.json({ error: "INVALID_TEMPLATE", message: "模板内容必填，最多10万字符。" }, 400);
    if (Object.hasOwn(CREATION_TEMPLATE_FILES, id)) {
      try { parseStepSkillSource(id as keyof typeof CREATION_TEMPLATE_FILES, body.content, `platform:${id}`); }
      catch (error) { return c.json({ error: "INVALID_TEMPLATE", message: error instanceof Error ? error.message : "模板结构无效" }, 400); }
    }
    await setPlatformConfig(CREATION_TEMPLATE_PREFIX + id, body.content);
    return c.json({ template: { id, name: CREATION_TEMPLATE_LABELS[id], content: body.content, customized: true } });
  });
  app.route("/", createPromptLibraryRoutes());
  return app;
}
