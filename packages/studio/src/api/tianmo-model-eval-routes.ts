/**
 * 模型评测榜路由（升级版，2026-09-28）：
 *   - 全量 crawl 后落 DB（model_eval_report，slug PK upsert）
 *   - 读接口直接走 DB，实时性靠 POST refresh 手动触发
 *   - 公共数据：不走用户隔离
 *
 * 端点：
 *   GET  /api/v1/tianmo/model-eval/reports             — 列表（元信息，不含完整 detail，防 30 篇正文泄漏）
 *   GET  /api/v1/tianmo/model-eval/reports/:slug      — 单份完整详情
 *   POST /api/v1/tianmo/model-eval/refresh            — 全量刷新（抓 5 份详情，逐个 upsert）
 *   POST /api/v1/tianmo/model-eval/reports/:slug/refresh — 单份刷新
 */
import type { Hono } from "hono";
import {
  fetchBenchmarkList, fetchAllBenchmarkDetails, fetchBenchmarkReportDetail,
  type BenchmarkReportDetail,
} from "@skoob/tianmo";
import {
  upsertModelEvalReport, listModelEvalReports, getModelEvalReport,
} from "@skoob/core/db";

function toRowInput(detail: BenchmarkReportDetail) {
  return {
    slug: detail.slug,
    period: detail.period,
    periodNumber: detail.periodNumber,
    date: detail.date,
    title: detail.title,
    summary: detail.summary,
    tags: detail.tags,
    stats: detail.stats,
    metrics: detail.metrics,
    models: detail.models as unknown as Record<string, unknown>[],
    dims: detail.dims as unknown as Record<string, unknown>[],
    works: detail.works as unknown as Record<string, unknown>[],
    workTexts: detail.workTexts as unknown as Record<string, unknown>,
    comments: detail.comments as unknown as Record<string, unknown>[],
    recs: detail.recs as unknown as Record<string, unknown>,
    patterns: detail.patterns as unknown as Record<string, unknown>[],
    url: detail.url,
    detailCrawledAt: detail.detailCrawledAt,
  };
}

export function registerTianmoModelEvalRoutes(app: Hono): void {
  // summary=1 返回目录和最新图表；默认保留完整列表以兼容原调用方。
  app.get("/api/v1/tianmo/model-eval/reports", async (c) => {
    try {
      const summary = c.req.query("summary") === "1";
      const rows = await listModelEvalReports(summary);
      // 浏览不联网抓取。最新一期只取图表字段，其余报告列元信息，更新仍走 POST。
      const latest = summary && rows[0] ? await getModelEvalReport(rows[0].slug, true) : undefined;
      return c.json({ reports: rows, ...(summary ? { latest: latest ?? null } : {}), crawledAt: rows[0]?.detailCrawledAt ?? null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[model-eval] 列表查询失败:", message);
      return c.json({ error: { code: "DB_ERROR", message } }, 500);
    }
  });

  // 单份详情（含完整 work_texts，前端渲染报告正文时用）。
  app.get("/api/v1/tianmo/model-eval/reports/:slug", async (c) => {
    const slug = c.req.param("slug");
    try {
      const row = await getModelEvalReport(slug, c.req.query("summary") === "1");
      if (!row) {
        return c.json({ error: { code: "NOT_FOUND", message: `未找到报告: ${slug}` } }, 404);
      }
      return c.json({ report: row });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: { code: "DB_ERROR", message } }, 500);
    }
  });

  // 全量刷新：抓所有 slug 的详情，逐个 upsert 到 DB。
  app.post("/api/v1/tianmo/model-eval/refresh", async (c) => {
    try {
      const saved = await runFullRefresh();
      return c.json({ ok: true, saved });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[model-eval] 全量刷新失败:", message);
      return c.json({ error: { code: "REFRESH_FAILED", message } }, 502);
    }
  });

  // 单份刷新。
  app.post("/api/v1/tianmo/model-eval/reports/:slug/refresh", async (c) => {
    const slug = c.req.param("slug");
    try {
      const detail = await fetchBenchmarkReportDetail(slug);
      await upsertModelEvalReport(toRowInput(detail));
      return c.json({ ok: true, slug });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: { code: "REFRESH_FAILED", message } }, 502);
    }
  });
}

async function runFullRefresh(): Promise<number> {
  // 先刷新列表缓存（fetchBenchmarkList 可能会被 fetchBenchmarkReportDetail 调用两次，
  // 但内部没缓存——改在这儿先跑一次，详情函数里就能跳过重复抓取）。
  const details = await fetchAllBenchmarkDetails();
  let saved = 0;
  for (const d of details) {
    try {
      await upsertModelEvalReport(toRowInput(d));
      saved++;
    } catch (e) {
      console.warn(`[model-eval] ${d.slug} upsert 失败:`, e instanceof Error ? e.message : e);
    }
  }
  console.log(`[model-eval] 全量刷新完成: ${saved}/${details.length}`);
  return saved;
}
