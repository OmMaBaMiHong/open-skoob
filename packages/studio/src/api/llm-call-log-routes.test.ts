import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { registerLlmCallLogRoutes } from "./llm-call-log-routes.js";
const store = vi.hoisted(() => ({ listLlmCallLogs: vi.fn(async () => []), aggregateLlmCallLogs: vi.fn(async () => []) }));
vi.mock("@skoob/core/db", () => store);
vi.mock("./auth-context.js", () => ({ platformAdminOnly: (c: any, next: () => Promise<void>) => c.req.header("Authorization") === "Bearer admin" ? next() : c.json({}, 403) }));
const app = () => { const a = new Hono(); registerLlmCallLogRoutes(a); return a; };
const auth = { headers: { Authorization: "Bearer admin" } };
beforeEach(() => vi.clearAllMocks());
it("protects list and aggregate from non-admins", async () => {
  for (const path of ["", "/aggregate"]) expect((await app().request(`/api/admin/llm-calls${path}`)).status).toBe(403);
  expect(store.listLlmCallLogs).not.toHaveBeenCalled();
  expect(store.aggregateLlmCallLogs).not.toHaveBeenCalled();
});
it("forwards the same exact filters to list and aggregate", async () => {
  const filters = "workflowId=wf&bookId=book&stepId=chapter_write-1&attempt=2&stage=chapter.writer&service=s&model=m&node=writer";
  expect((await app().request(`/api/admin/llm-calls?${filters}`, auth)).status).toBe(200);
  expect((await app().request(`/api/admin/llm-calls/aggregate?groupBy=attempt&${filters}`, auth)).status).toBe(200);
  const expected = { workflowId: "wf", bookId: "book", stepId: "chapter_write-1", attempt: 2, stage: "chapter.writer", service: "s", model: "m", node: "writer" };
  expect(store.listLlmCallLogs).toHaveBeenCalledWith(expect.objectContaining(expected));
  expect(store.aggregateLlmCallLogs).toHaveBeenCalledWith("attempt", expect.objectContaining(expected));
});
it("rejects invalid attempts, grouping, and reversed time ranges", async () => {
  for (const query of ["attempt=0", "attempt=1.5", "attempt=oops", "startedAfter=2026-09-30T00:00:00Z&startedBefore=2026-09-29T00:00:00Z"]) {
    for (const path of ["", "/aggregate"]) expect((await app().request(`/api/admin/llm-calls${path}?${query}`, auth)).status).toBe(400);
  }
  expect((await app().request("/api/admin/llm-calls/aggregate?groupBy=owner_user_id", auth)).status).toBe(400);
  expect(store.listLlmCallLogs).not.toHaveBeenCalled();
});
