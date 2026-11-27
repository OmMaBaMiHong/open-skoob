import { readFile } from "node:fs/promises";
import { ScriptTarget, transpileModule } from "typescript";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  userId: "owner" as string | null,
  books: [] as Array<{ slug: string; graph_id: string; owner_user_id: string | null }>,
  catalogs: [{ slug: "own-source", graph_id: "own-source", asset_id: "12" }] as Array<{ slug: string; graph_id: string; asset_id: string }>,
  assets: [{ id: "12", slug: "own-source", graph_id: "own-source", creator_user_id: "owner", visibility: "private", review_status: "pending" }] as Array<{ id: string; slug: string; graph_id: string | null; creator_user_id: string | null; visibility: string; review_status: string }>,
}));
vi.mock("@skoob/core/db", async original => ({
  ...await original<object>(),
  queryStrict: vi.fn(async (sql: string) => {
    if (sql.includes("FROM book WHERE")) return state.books;
    if (sql.includes("FROM book_catalog")) return state.catalogs;
    if (sql.includes("FROM asset")) return state.assets;
    throw new Error(`Unexpected ownership query: ${sql}`);
  }),
  canSpectateBook: vi.fn(async () => true),
  hasReuseGrant: vi.fn(async () => true),
}));
vi.mock("./auth-context.js", () => ({
  identityOf: vi.fn(async () => ({ loggedIn: Boolean(state.userId), userId: state.userId })),
  currentIdentity: vi.fn(() => ({ loggedIn: Boolean(state.userId), userId: state.userId })),
  bearerToken: vi.fn(() => null),
  requireEntitlement: vi.fn(),
}));
import { queryStrict } from "@skoob/core/db";
import * as access from "./resource-access.js";

// Exercise the production /agent adapter without loading server.ts and its boot services.
async function ownsTeamGraph(id: string) {
  const server = await readFile(new URL("./server.ts", import.meta.url), "utf8");
  const source = server.match(/^async function ownsTeamGraph\([^]*?^\}/mu)?.[0];
  if (!source) throw new Error("Production team ownership adapter was not found");
  const js = transpileModule(`${source}\nreturn ownsTeamGraph;`, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  const shared = access as typeof access & { ownsBookGraphForUser?: (id: string, userId: string | null) => Promise<boolean> };
  return new Function("currentIdentity", "queryStrict", "ownsBookGraphForUser", js)(
    () => ({ userId: state.userId }), queryStrict, shared.ownsBookGraphForUser,
  )(id) as Promise<boolean>;
}

beforeEach(() => {
  state.userId = "owner"; state.books = [];
  state.catalogs = [{ slug: "own-source", graph_id: "own-source", asset_id: "12" }];
  state.assets = [{ id: "12", slug: "own-source", graph_id: "own-source", creator_user_id: "owner", visibility: "private", review_status: "pending" }];
  vi.clearAllMocks();
});

it("exempts the user's private pending self-deconstruction team before a creative book exists", async () => {
  await expect(ownsTeamGraph("own-source")).resolves.toBe(true);
});
it("resolves the source catalog slug to its actual owned graph", async () => {
  state.catalogs[0]!.graph_id = "source-graph";
  state.assets[0]!.graph_id = "source-graph";
  await expect(ownsTeamGraph("own-source")).resolves.toBe(true);
});
it("keeps the existing creative-book owner exemption", async () => {
  state.books = [{ slug: "own-book", graph_id: "own-source", owner_user_id: "owner" }];
  await expect(ownsTeamGraph("own-source")).resolves.toBe(true);
});
it("does not treat readable purchased public material as owned", async () => {
  state.assets[0]!.creator_user_id = "other"; state.assets[0]!.visibility = "public"; state.assets[0]!.review_status = "approved";
  await expect(ownsTeamGraph("own-source")).resolves.toBe(false);
});
it("does not treat a collaborator or a separately owned roster card as owning the team", async () => {
  state.books = [{ slug: "other-book", graph_id: "own-source", owner_user_id: "other" }];
  state.assets[0]!.creator_user_id = "other";
  await expect(ownsTeamGraph("own-source")).resolves.toBe(false);
  expect(vi.mocked(queryStrict).mock.calls.every(([sql]) => !String(sql).includes("FROM agent"))).toBe(true);
});
it("does not borrow ownership from an unrelated asset sharing the slug", async () => {
  state.assets[0]!.creator_user_id = "other";
  state.assets.push({ ...state.assets[0]!, id: "13", graph_id: "different-graph", creator_user_id: "owner" });
  await expect(ownsTeamGraph("own-source")).resolves.toBe(false);
});
it("does not classify a graph with multiple book bindings as owned", async () => {
  state.books = [{ slug: "first", graph_id: "own-source", owner_user_id: "owner" }, { slug: "second", graph_id: "own-source", owner_user_id: "other" }];
  await expect(ownsTeamGraph("own-source")).resolves.toBe(false);
});
it("does not exempt an anonymous caller", async () => {
  state.userId = null;
  await expect(ownsTeamGraph("own-source")).resolves.toBe(false);
});
