import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { registerAdminPlatformRoutes } from "./admin-platform-routes.js";

const db = vi.hoisted(() => ({ queryStrict: vi.fn(), readBook: vi.fn(), saveBook: vi.fn(), readSourceRow: vi.fn(), deleteSourceRow: vi.fn(), listObjectKeys: vi.fn(), deleteObjects: vi.fn(), isValidSourceId: (id: string) => /^[a-z0-9][a-z0-9._-]{0,127}$/u.test(id) }));
const recordService = vi.hoisted(() => ({ hasManagedDeconstruction: vi.fn(async () => false), manageDeconstructionRecord: vi.fn(async () => undefined), DeconstructionRecordError: class extends Error {} }));
vi.mock("./deconstruction-records.js", () => recordService);
vi.mock("@skoob/core/db", () => db);
vi.mock("@skoob/core", () => ({ bookFs: { rm: vi.fn() }, listBookSessions: vi.fn(async () => []), appendTranscriptEvent: vi.fn(), nextTranscriptSeq: vi.fn() }));
vi.mock("./safety.js", () => ({ isSafeBookId: (id: string) => Boolean(id) && !/[\\/]|^\.\.?$/u.test(id) }));
vi.mock("./auth-context.js", () => ({ identityOf: async () => ({ userId: "operator" }), platformAdminOnly: (c: any, next: () => Promise<void>) => c.req.header("Authorization") === "Bearer admin" ? next() : c.json({ error: "ADMIN_REQUIRED" }, 403) }));
const deps = { root: "/data", getEngine: async () => ({ graphBuilder: { removeBookGraph: vi.fn() } }) };
const app = () => { const a = new Hono(); registerAdminPlatformRoutes(a, deps); return a; };
const json = (body: unknown) => ({ method: "PUT", headers: { Authorization: "Bearer admin", "Content-Type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  db.queryStrict.mockResolvedValue([]);
  db.readBook.mockResolvedValue(null);
  db.readSourceRow.mockResolvedValue(null);
});

it("blocks ordinary users before touching management data", async () => {
  const a = app();
  for (const path of ["users", "books", "deconstruction-records"]) {
    expect((await a.request(`/api/v1/admin/${path}`)).status).toBe(403);
  }
  expect(db.queryStrict).not.toHaveBeenCalled();
});

it("rejects a path-like deconstruction slug before cleanup", async () => {
  const response = await app().request("/api/v1/admin/deconstruction-records/a%2Fb", { method: "DELETE", headers: { Authorization: "Bearer admin" } });
  expect(response.status).toBe(400);
  expect(db.readBook).not.toHaveBeenCalled();
  expect(db.queryStrict).not.toHaveBeenCalled();
});

it("deletes chat children by numeric session id, not non-unique business uid", async () => {
  db.queryStrict.mockImplementation(async (sql: string) => sql.includes("FROM chat_session WHERE book_id") && sql.startsWith("SELECT") ? [{ id: "42", uid: "round:example" }] : []);
  expect((await app().request("/api/v1/admin/books/book-1", { method: "DELETE", headers: { Authorization: "Bearer admin" } })).status).toBe(200);
  for (const table of ["chat_read_state", "chat_message", "chat_participant"]) {
    const call = db.queryStrict.mock.calls.find(([sql]) => sql.startsWith(`DELETE FROM ${table} `));
    expect(call?.[0]).toContain("$1::bigint[]");
    expect(call?.[1]).toEqual([["42"]]);
  }
});

it("does not treat a failed book lookup as permission to delete other records", async () => {
  db.readBook.mockRejectedValueOnce(new Error("database unavailable"));
  expect((await app().request("/api/v1/admin/books/book-1", { method: "DELETE", headers: { Authorization: "Bearer admin" } })).status).toBe(500);
  expect(db.queryStrict.mock.calls.every(([sql]) => sql.startsWith("SELECT"))).toBe(true);
});

it("cleans a Chinese book name without querying an impossible source id", async () => {
  expect((await app().request(`/api/v1/admin/books/${encodeURIComponent("我的书")}`, { method: "DELETE", headers: { Authorization: "Bearer admin" } })).status).toBe(200);
  expect(db.readSourceRow).not.toHaveBeenCalled();
});

it("admin deconstruction actions use the same preservation service as the customer routes", async () => {
  for (const action of ["trash", "restore", "purge"] as const) {
    const response = await app().request(`/api/v1/admin/deconstruction-records/record-one${action === "purge" ? "" : `/${action}`}`, {
      method: action === "purge" ? "DELETE" : "POST", headers: { Authorization: "Bearer admin" },
    });
    expect(response.status).toBe(200);
    expect(recordService.manageDeconstructionRecord).toHaveBeenCalledWith("record-one", action, { userId: "operator", admin: true });
  }
  expect(db.deleteSourceRow).not.toHaveBeenCalled();
});

it("the old admin book delete endpoint cannot bypass completed deconstruction protection", async () => {
  recordService.hasManagedDeconstruction.mockResolvedValueOnce(true);
  expect((await app().request("/api/v1/admin/books/record-one", { method: "DELETE", headers: { Authorization: "Bearer admin" } })).status).toBe(200);
  expect(recordService.manageDeconstructionRecord).toHaveBeenCalledWith("record-one", "purge", { userId: "operator", admin: true });
  expect(db.deleteSourceRow).not.toHaveBeenCalled();
});

it("rejects invalid book fields and non-object update bodies before saving", async () => {
  const a = app();
  for (const body of [[], "text", { title: {} }, { targetChapters: -1 }, { chapterWordCount: "oops" }, { targetChapters: 1.5 }]) {
    expect((await a.request("/api/v1/admin/books/book-1", json(body))).status).toBe(400);
  }
  expect(db.saveBook).not.toHaveBeenCalled();
});
