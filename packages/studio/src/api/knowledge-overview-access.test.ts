import { beforeEach, expect, it, vi } from "vitest";
import { createTianyanRoutes } from "./tianyan-routes.js";

const fixtures = vi.hoisted(() => ({ buyer: null as string | null, bought: false, enabled: true, sameSlug: false, price: 0 }));
vi.mock("./auth-context.js", async original => ({ ...await original<object>(), identityOf: async () => ({ userId: fixtures.buyer, loggedIn: !!fixtures.buyer }) }));
vi.mock("@skoob/core/db", async original => ({ ...await original<object>(),
  getUnlockConfig: async () => ({ enabled: fixtures.enabled }),
  hasReuseGrant: async () => fixtures.bought,
  listReuseGrantsByUser: async () => fixtures.bought ? [{ asset_id: 1 }] : [],
  queryStrict: async (sql: string) => {
    if (sql.includes("FROM book_catalog")) return [
      { slug: "public-book", graph_id: "public-graph", title: "诡律禁区", author: "作者", total_words: "500000" },
      { slug: fixtures.sameSlug ? "public-book" : "private-book", graph_id: "private-graph", title: "诡律禁区", author: "作者", total_words: "1200000" },
    ];
    if (sql.includes("FROM asset")) return [
      { id: "1", slug: "public-book", graph_id: "public-graph", creator_user_id: null, visibility: "public", review_status: "approved", cover_url: null, unlock_price_yuan: String(fixtures.price) },
      { id: "legacy", slug: "private-book", graph_id: null, creator_user_id: null, visibility: "public", review_status: "approved", cover_url: null },
      { id: "2", slug: fixtures.sameSlug ? "public-book" : "private-book", graph_id: "private-graph", creator_user_id: "owner", visibility: "private", review_status: "approved", cover_url: null },
    ];
    return [];
  },
}));
function app() {
  const neo4j = { executeRead: async (sql: string, params?: { bookSlugs?: string[] }) => {
    if (sql.includes("MATCH (g:Graph)")) return [{ id: "public-graph", label: "诡律禁区" }, { id: "private-graph", label: "诡律禁区" }, { id: "public-graph", label: "诡律禁区" }];
    const canSeePrivate = params?.bookSlugs?.includes("private-book");
    if (!params?.bookSlugs?.length) return [];
    if (sql.includes("RETURN a.name AS source")) return [{ source: "作者", target: "public-book", label: "作者", summary: "公开作者信息" }];
    if (sql.includes("RETURN sb.slug AS source, toString")) return canSeePrivate ? [{ source: "private-book", target: "secret", label: "私密剧情设定" }] : [];
    return [];
  } };
  return createTianyanRoutes({ getEngine: async () => ({ neo4j }) as never, getNeo4j: async () => neo4j as never, runsRoot: "/tmp" });
}
beforeEach(() => { fixtures.buyer = null; fixtures.bought = false; fixtures.enabled = true; fixtures.sameSlug = false; fixtures.price = 0; });
it("preserves public/private graph identities for the same title, deduplicates only IDs, and maps catalog edges to graph IDs", async () => {
  const res = await app().request("/api/v1/knowledge-graph/overview");
  expect(res.status).toBe(200);
  const data = await res.json();
  expect(data.nodes.filter((n: { kind: string }) => n.kind === "Book").map((n: { id: string; label: string }) => [n.id, n.label])).toEqual([
    ["public-graph", "诡律禁区"],
  ]);
  expect(data.stats.books).toBe(1);
  expect(data.edges).toContainEqual(expect.objectContaining({ source: "作者", target: "public-graph" }));
  expect(JSON.stringify(data)).not.toContain("私密剧情设定");
  fixtures.buyer = "owner";
  const ownerData = await (await app().request("/api/v1/knowledge-graph/overview")).json();
  expect(ownerData.nodes.filter((n: { kind: string }) => n.kind === "Book").map((n: { id: string; label: string }) => [n.id, n.label])).toEqual([
    ["public-graph", "诡律禁区 · 公开版"], ["private-graph", "诡律禁区 · 私密版"],
  ]);
});
it("returns private relationships only to its owner, and hides private metadata from buyers and anonymous readers", async () => {
  fixtures.buyer = "buyer"; fixtures.bought = true;
  expect(JSON.stringify(await (await app().request("/api/v1/knowledge-graph/overview")).json())).not.toContain("私密剧情设定");
  fixtures.buyer = "owner"; fixtures.bought = false;
  expect(JSON.stringify(await (await app().request("/api/v1/knowledge-graph/overview")).json())).toContain("私密剧情设定");
  fixtures.buyer = null; fixtures.enabled = false;
  const data = await (await app().request("/api/v1/knowledge-graph/overview")).json();
  expect(data.nodes.filter((n: { kind: string }) => n.kind === "Book").map((n: { id: string }) => n.id)).toEqual(["public-graph"]);
});

it("does not borrow legacy public authorization, word counts or content edges for a private graph sharing a slug", async () => {
  fixtures.sameSlug = true;
  fixtures.buyer = "owner";
  const data = await (await app().request("/api/v1/knowledge-graph/overview")).json();
  expect(data.nodes.filter((n: { kind: string }) => n.kind === "Book")).toEqual([
    expect.objectContaining({ id: "public-graph", label: "诡律禁区 · 公开版", words: 500000 }),
    expect.objectContaining({ id: "private-graph", label: "诡律禁区 · 私密版", words: 1200000 }),
  ]);
  expect(data.edges).toEqual([]);
  expect(JSON.stringify(data)).not.toContain("私密剧情设定");
});

it("shows only readable books in the graph directory and includes a paid book after unlocking", async () => {
  fixtures.price = 5;
  const before = await (await app().request("/api/v1/knowledge-graph/overview")).json();
  expect(before.nodes.filter((n: { kind: string }) => n.kind === "Book")).toEqual([]);
  expect(before.stats.books).toBe(0);
  fixtures.buyer = "buyer"; fixtures.bought = true;
  const after = await (await app().request("/api/v1/knowledge-graph/overview")).json();
  expect(after.nodes.filter((n: { kind: string }) => n.kind === "Book").map((n: { id: string }) => n.id)).toEqual(["public-graph"]);
});
