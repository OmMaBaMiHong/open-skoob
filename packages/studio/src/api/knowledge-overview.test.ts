import { expect, it, vi } from "vitest";
import { createTianyanRoutes } from "./tianyan-routes.js";
vi.mock("@skoob/core/db", async importOriginal => ({ ...await importOriginal<object>(), queryStrict: vi.fn(async (sql: string) => {
  if (sql.includes("book_catalog")) return [{ slug: "g1", graph_id: "g1", title: "真书一" }, { slug: "g2", graph_id: "g2", title: "真书二" }];
  if (sql.includes("FROM asset")) return ["g1", "g2"].map((id, index) => ({ id: String(index + 1), slug: id, graph_id: id, visibility: "public", review_status: "approved", cover_url: index === 0 ? "/cover/one" : null }));
  return [];
}) }));

it("reads each real relation once, retaining all overview nodes and edges without loading the model engine", async () => {
  const getEngine = vi.fn(async () => { throw new Error("model engine must not load"); });
  const executeRead = vi.fn(async (sql: string) => {
    if (sql.includes("HAS_ENTITY")) return [{ id: "g1", label: "一" }, { id: "g2", label: "二" }];
    if (sql.includes("WRITES")) return ["g1", "g2"].map(target => ({ source: "作者", target, label: "作者", summary: "真实作者" }));
    const target = sql.includes("HAS_GENRE") ? "genre" : "setting";
    return ["g1", "g2"].map(source => ({ source, target, label: target }));
  });
  const getNeo4j = vi.fn(async () => ({ executeRead }) as never);
  const app = createTianyanRoutes({ getEngine: getEngine as never, getNeo4j, runsRoot: "/tmp/overview-test" });
  const r = await app.request("/api/v1/knowledge-graph/overview");
  expect(r.status).toBe(200); const d = await r.json() as { nodes: unknown[]; edges: unknown[]; stats: unknown };
  expect(d.stats).toEqual({ authors: 1, books: 2, genres: 1, settings: 1 });
  expect(d.nodes).toHaveLength(5); expect(d.edges).toHaveLength(6);
  expect(d.nodes).toContainEqual(expect.objectContaining({ id: "g1", label: "真书一", coverUrl: "/cover/one" }));
  expect(executeRead).toHaveBeenCalledTimes(4); expect(getEngine).not.toHaveBeenCalled();
  getNeo4j.mockRejectedValueOnce(new Error("graph unavailable"));
  expect((await app.request("/api/v1/knowledge-graph/overview")).status).toBe(503);
});
