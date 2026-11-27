/**
 * 记忆命中评测路由：记忆 v2 的「尺子」。admin-only。
 *
 *   POST /api/admin/memory-eval/run
 *   body: { bookSlug, chapter, goal, outlineNode? }
 *
 * 金标期望从 PG 记忆投影独立取，与被测的检索选择逻辑完全不同源，衡量「已知记忆有没有
 * 被召回进本章上下文」。金标按章截断：事实取第 chapter 章时点有效的（双时间轴），
 * 伏笔只取 startChapter ≤ chapter 的——否则会把后文才出现的记忆算作「漏召回」。
 */
import { Hono } from "hono";
import { z } from "zod";
import { MemoryDB, retrieveMemorySelection } from "@skoob/core";
import { factKey, evaluateMemoryCase, type MemoryCaseReport } from "@skoob/memory/eval";
import { platformAdminOnly } from "./auth-context.js";

const runSchema = z.object({
  bookSlug: z.string().min(1).max(200),
  chapter: z.coerce.number().int().min(1),
  goal: z.string().min(1).max(2000),
  outlineNode: z.string().max(2000).optional(),
});

export function registerMemoryEvalRoutes(app: Hono, options: {
  root: string;
  resolveBookDir: (slug: string) => string;
}): void {
  const routes = new Hono();
  routes.use("*", platformAdminOnly);

  routes.post("/run", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const parsed = runSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    }
    const input = parsed.data;
    const bookDir = options.resolveBookDir(input.bookSlug);
    const expectationDb = new MemoryDB(bookDir);
    let factKeys: string[] = [];
    let hookIds: string[] = [];
    try {
      const [facts, hooks] = await Promise.all([
        expectationDb.getAllFactsAt(input.chapter),
        expectationDb.getActiveHooks(),
      ]);
      factKeys = facts.map(factKey);
      hookIds = hooks.filter(hook => hook.startChapter <= input.chapter).map(hook => hook.hookId);
    } finally {
      expectationDb.close?.();
    }
    const selection = await retrieveMemorySelection({
      bookDir,
      chapterNumber: input.chapter,
      goal: input.goal,
      ...(input.outlineNode ? { outlineNode: input.outlineNode } : {}),
      mustKeep: [],
    });
    const derived = selection.derived ?? [];
    const report: MemoryCaseReport = evaluateMemoryCase({
      id: `auto-${input.bookSlug}-ch${input.chapter}`,
      bookDir,
      chapterNumber: input.chapter,
      goal: input.goal,
      expect: { factKeys, hookIds },
    }, selection, derived);
    return c.json({
      report,
      projection: { facts: factKeys.length, hooks: hookIds.length },
      selectionStats: {
        facts: selection.facts.length,
        hooks: selection.hooks.length,
        summaries: selection.summaries.length,
        volumeSummaries: selection.volumeSummaries.length,
        derived: derived.length,
      },
    });
  });

  app.route("/api/admin/memory-eval", routes);
}
