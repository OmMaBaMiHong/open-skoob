import { Hono } from "hono";
import { z } from "zod";
import { ensurePromptLibrary, updatePromptLibrary, PromptTemplateSchema, PromptRouteSchema, PromptAgentSchema, PROMPT_STEPS,
  CREATION_TEMPLATE_FILES, parseStepSkillSource, loadDeconstructionSkill, type DeconstructionStep, type PromptLibrary, type PromptTemplate } from "@skoob/core";
import { identityOf, isAdminRequest } from "./auth-context.js";

export function validatePromptLibrary(library: PromptLibrary) {
  const defaults = new Set<string>();
  for (const template of library.templates) {
    if (!Object.hasOwn(PROMPT_STEPS[template.business], template.step)) throw new Error("该业务不存在所选步骤。");
    if (template.enabled && template.isDefault) {
      const slot = `${template.business}:${template.step}`;
      if (defaults.has(slot)) throw new Error("同一步骤只能有一个默认模板。");
      defaults.add(slot);
    }
  }
  for (const record of [...library.routes, ...library.agents]) {
    if (!Object.hasOwn(PROMPT_STEPS[record.business], record.step)) throw new Error("该业务不存在所选步骤。");
    if (record.templateId && !library.templates.some(t => t.id === record.templateId && t.business === record.business && t.step === record.step && (!record.enabled || t.enabled))) throw new Error("关联模板必须属于相同业务和步骤；启用的规则或智能体不能引用停用模板。");
    if (record.styleId && !library.templates.some(t => t.id === record.styleId && t.business === "style" && (!record.enabled || t.enabled))) throw new Error("请选择有效的写作风格；先停用引用它的规则或智能体再停用风格。");
    if ("agentId" in record && record.agentId && !library.agents.some(a => a.id === record.agentId && a.business === record.business && a.step === record.step && (!record.enabled || a.enabled))) throw new Error("请选择相同业务和步骤的执行智能体。");
  }
}
function validateContent(template: PromptTemplate) {
  if (template.business === "writing" && Object.hasOwn(CREATION_TEMPLATE_FILES, template.step)) {
    parseStepSkillSource(template.step as keyof typeof CREATION_TEMPLATE_FILES, template.content, `library:${template.id}`);
  }
  if (template.business === "deconstruction") {
    for (const title of ["## 职责", "## 规范", "## 输出"]) if (!template.content.includes(title)) throw new Error(`拆书模板需保留 ${title}`);
    const builtin = loadDeconstructionSkill(template.step as DeconstructionStep);
    const keys = (s: string) => [...new Set(s.match(/\{\{[A-Z_]+\}\}/gu) ?? [])].sort().join(",");
    if (keys(template.content) !== keys(builtin)) throw new Error("拆书模板需保留原有输出字段占位符，不能新增未提供的变量。");
  }
}

export function createPromptLibraryRoutes(): Hono {
  const app = new Hono();
  app.get("/api/v1/prompt-library", async c => {
    if (!(await identityOf(c)).loggedIn) return c.json({ error: "LOGIN_REQUIRED" }, 401);
    const library = await ensurePromptLibrary();
    c.header("Cache-Control", "no-store");
    return c.json({ templates: library.templates.filter(t => t.enabled).map(({ content: _content, ...metadata }) => metadata), steps: PROMPT_STEPS });
  });
  app.use("/api/v1/admin/prompt-library/*", async (c, next) => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    await next();
  });
  app.get("/api/v1/admin/prompt-library", async c => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    c.header("Cache-Control", "no-store");
    return c.json({ ...await ensurePromptLibrary(), steps: PROMPT_STEPS });
  });
  for (const kind of ["templates", "routes", "agents"] as const) {
    app.put(`/api/v1/admin/prompt-library/${kind}/:id`, async c => {
      const schema = { templates: PromptTemplateSchema, routes: PromptRouteSchema, agents: PromptAgentSchema }[kind];
      try {
        const record = schema.parse(await c.req.json());
        if (record.id !== c.req.param("id")) throw new Error("记录编号不一致。");
        const saved = await updatePromptLibrary(library => {
          if (kind === "templates") {
            const template = record as PromptTemplate;
            if (!Object.hasOwn(PROMPT_STEPS[template.business], template.step)) throw new Error("未知步骤。");
            validateContent(template);
            // 是否「后台已修改」由 updatePromptLibrary 统一定性（所有写入口同一规则）。
            const previous = library.templates.find(t => t.id === template.id);
            if (previous && (previous.business !== template.business || previous.step !== template.step)) throw new Error("已有模板不能移动到其他步骤，请新增模板。");
            if (template.isDefault && template.enabled) library.templates.forEach(t => { if (t.business === template.business && t.step === template.step) t.isDefault = false; });
          }
          // The per-kind schema above validates each record before replacing it.
          const items = library[kind] as Array<typeof record>;
          const index = items.findIndex(item => item.id === record.id);
          if (index < 0) items.push(record); else items[index] = record;
          validatePromptLibrary(library);
        });
        return c.json({ [kind === "templates" ? "template" : kind === "routes" ? "route" : "agent"]: saved[kind].find(item => item.id === record.id) });
      } catch (error) {
        if (error instanceof z.ZodError) return c.json({ error: "INVALID_CONFIG", message: error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("；") }, 400);
        if (error instanceof SyntaxError) return c.json({ error: "INVALID_CONFIG", message: "请求不是有效的 JSON。" }, 400);
        return c.json({ error: "INVALID_CONFIG", message: error instanceof Error ? error.message : "配置保存失败" }, 400);
      }
    });
  }
  return app;
}
