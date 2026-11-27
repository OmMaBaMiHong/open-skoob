import { Hono } from "hono";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { requirePool, upsertModelEvalReport } from "@skoob/core/db";
import { fetchAllBenchmarkDetails } from "@skoob/tianmo";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { registerTianmoModelEvalRoutes } from "./tianmo-model-eval-routes.js";

vi.mock("@skoob/tianmo", () => ({ fetchBenchmarkList: vi.fn(), fetchAllBenchmarkDetails: vi.fn(), fetchBenchmarkReportDetail: vi.fn() }));
let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("eval_list"); }, 60_000);
afterAll(async () => { await pg.cleanup(); });
const app = new Hono(); registerTianmoModelEvalRoutes(app);

it("returns an empty directory without crawling, then only latest charts while full detail remains available", async () => {
  expect(await (await app.request("/api/v1/tianmo/model-eval/reports?summary=1")).json()).toMatchObject({ reports: [], latest: null });
  expect(fetchAllBenchmarkDetails).not.toHaveBeenCalled();
  for (const periodNumber of [1, 2]) await upsertModelEvalReport({
    slug: `issue-${periodNumber}`, period: `第 ${periodNumber} 期`, periodNumber, date: "2026-10-01", title: "写作评测", summary: "摘要", tags: [], stats: [],
    metrics: { modelCount: 1 }, models: [{ name: "真实模型", total: 8 }], dims: [{ key: "total", label: "评分", max: 10 }],
    works: [{ title: "作品" }], workTexts: { sample: { text: "全文".repeat(200_000) } }, comments: [{ text: "评语" }], recs: {}, patterns: [], url: "https://example.com", detailCrawledAt: "2026-10-01T00:00:00Z",
  });
  const query = vi.spyOn(requirePool(), "query");
  try {
    const response = await app.request("/api/v1/tianmo/model-eval/reports?summary=1");
    const data = await response.json();
    expect(data.reports.map((r: { slug: string }) => r.slug)).toEqual(["issue-2", "issue-1"]);
    expect(data.latest).toMatchObject({ slug: "issue-2", models: [{ name: "真实模型", total: 8 }], workTexts: {}, works: [], comments: [] });
    expect(JSON.stringify(data)).not.toContain("全文");
    expect(query.mock.calls.map(call => String(call[0])).join(" ")).not.toMatch(/SELECT \*|\bwork_texts\b/);
  } finally { query.mockRestore(); }
  expect((await (await app.request("/api/v1/tianmo/model-eval/reports/issue-1")).json()).report.workTexts.sample.text).toHaveLength(400_000);
  expect((await (await app.request("/api/v1/tianmo/model-eval/reports/issue-1?summary=1")).json()).report.workTexts).toEqual({});
});
