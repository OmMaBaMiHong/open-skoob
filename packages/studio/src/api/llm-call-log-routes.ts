/**
 * LLM 物理调用日志路由：只读查询。审计文档 ROI-1——"账本只写不读，埋点白送"。
 *
 * 三条路由：
 *   GET /api/admin/llm-calls              → 多维过滤 list（默认 100 条，时间倒序）
 *   GET /api/admin/llm-calls/aggregate    → 按 node/step/service/model 聚合 + cache_hit_rate
 *   GET /api/admin/llm-calls/chapter-curve?bookId= → 一本书按章 × 阶段的可计费 token 曲线（成本递减验收）
 * 未给时间范围时 store 默认只看最近 30 天；参数非法返回 400（不再冒成 500）。
 *
 * 表 llm_call_log 已有完整迁移、写入链路、sink 注册，只差读取端。
 */
import { Hono } from "hono";
import { z } from "zod";
import { listLlmCallLogs, aggregateLlmCallLogs, chapterCostCurve } from "@skoob/core/db";
import { platformAdminOnly } from "./auth-context.js";

const filterSchema = z.object({
  node: z.string().max(100).default(""),
  bookId: z.string().max(100).default(""),
  workflowId: z.string().max(100).default(""),
  stepId: z.string().max(100).default(""),
  attempt: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
  chapterNumber: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
  stage: z.string().max(100).default(""),
  step: z.string().max(100).default(""),
  service: z.string().max(100).default(""),
  model: z.string().max(200).default(""),
  status: z.enum(["", "succeeded", "failed"]).default(""),
  startedAfter: z.string().datetime().optional(),
  startedBefore: z.string().datetime().optional(),
});
const validRange = (p: { startedAfter?: string; startedBefore?: string }) => !p.startedAfter || !p.startedBefore || new Date(p.startedAfter) <= new Date(p.startedBefore);
const listSchema = filterSchema.extend({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
}).refine(validRange, "startedAfter must not follow startedBefore");
const aggregateSchema = filterSchema.extend({
  groupBy: z.enum(["node", "step", "book_id", "service", "model", "workflow_id", "step_id", "attempt", "stage", "chapter_number"]).default("node"),
}).refine(validRange, "startedAfter must not follow startedBefore");

function filters(p: z.infer<typeof filterSchema>) {
  return {
    node: p.node || undefined, bookId: p.bookId || undefined, workflowId: p.workflowId || undefined,
    step: p.step || undefined, stepId: p.stepId || undefined, attempt: p.attempt, chapterNumber: p.chapterNumber, stage: p.stage || undefined,
    service: p.service || undefined, model: p.model || undefined, status: p.status || undefined,
    startedAfter: p.startedAfter ? new Date(p.startedAfter) : undefined,
    startedBefore: p.startedBefore ? new Date(p.startedBefore) : undefined,
  };
}

export function registerLlmCallLogRoutes(app: Hono): void {
  const routes = new Hono();
  routes.use("*", platformAdminOnly);

  routes.get("/", async (c) => {
    const parsed = listSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
    const p = parsed.data;
    const rows = await listLlmCallLogs({
      limit: p.limit,
      offset: p.offset,
      ...filters(p),
    });
    return c.json({ rows });
  });

  routes.get("/aggregate", async (c) => {
    const parsed = aggregateSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
    const p = parsed.data;
    const rows = await aggregateLlmCallLogs(p.groupBy, filters(p));
    return c.json({ rows });
  });

  routes.get("/chapter-curve", async (c) => {
    const parsed = z.object({ bookId: z.string().min(1).max(100) }).safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
    return c.json({ rows: await chapterCostCurve(parsed.data.bookId) });
  });

  app.route("/api/admin/llm-calls", routes);
}
