import { beforeEach, expect, it, vi } from "vitest";
import { createCostRun, finishCostRun, readDeconstructionExecution } from "../db/deconstruction-cost-store.js";
import { listMigrations } from "../db/migrations.js";
const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("../db/pool.js", () => ({ queryStrict: db.query, requirePool: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
it("restores only the exact durable General execution origin and retains the failed operation", async () => {
  db.query.mockResolvedValue([{ id: "cost-new", started_at: new Date("2026-10-21T00:00:00Z"), finished_at: new Date("2026-10-21T00:01:00Z"), status: "failed",
    origin: { sessionId: "session", runId: "run-new", callId: "call-new" }, activity: { label: "分析失败", detail: "真实原因", at: "2026-10-21T00:01:00Z", kind: "run.failed" } }]);
  expect(await readDeconstructionExecution("source")).toMatchObject({ id: "cost-new", status: "failed", origin: { runId: "run-new", callId: "call-new" }, operation: { label: "分析失败", detail: "真实原因" } });
  const sql = db.query.mock.calls[0]![0];
  expect(sql).toContain("task->'metadata'->>'executionId'=r.id::text");
  expect(sql).toContain("a.owner_id=r.owner_user_id");
  expect(sql).toContain("<>'run.released'");
  expect(sql).toContain("e.data->'execution'->>'id'=r.id::text");
});
it("does not attach a previous General origin to REST or legacy executions", async () => {
  db.query.mockResolvedValue([{ id: "rest-cost", started_at: new Date(), finished_at: null, status: "running", origin: null, activity: null }]);
  expect(await readDeconstructionExecution("source")).toEqual({ id: "rest-cost", startedAt: expect.any(String), status: "running" });
});
it("does not invent completion from an unknown legacy ledger status", async () => {
  db.query.mockResolvedValue([{ id: "legacy", status: "unknown" }]);
  expect(await readDeconstructionExecution("source")).toBeNull();
});
it.each([true, false, null])("reads the exact execution's durable pause snapshot (%s) without requiring an activity event", async paused => {
  db.query.mockResolvedValue([{ id: "cost-current", started_at: new Date(), finished_at: new Date(), status: "partial", origin: null, activity: null, paused }]);
  expect(await readDeconstructionExecution("source", "cost-current")).toMatchObject({ id: "cost-current", status: "partial", paused });
  const sql = db.query.mock.calls[0]![0];
  expect(sql).toContain("book_catalog");
  expect(sql).toContain("paused_at >= r.started_at");
  expect(sql).toContain("r.id = latest.id");
  expect(db.query.mock.calls[0]![1]).toEqual(["source", "cost-current"]);
});
it.each([true, false])("retains the old execution's terminal pause (%s) after resume clears the book and starts another run", async paused => {
  const startedAt = new Date("2026-10-21T00:00:00Z");
  const runs = new Map<string, { id: string; started_at: Date; finished_at: Date | null; status: string; paused: boolean | null }>([
    ["cost-old", { id: "cost-old", started_at: startedAt, finished_at: null, status: "running", paused: null }],
  ]);
  let latestId = "cost-old";
  let bookPaused = paused;
  db.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.startsWith("INSERT INTO deconstruction_cost_run")) {
      latestId = String(params[0]);
      runs.set(latestId, { id: latestId, started_at: new Date(startedAt.getTime() + 60_000), finished_at: null, status: "running", paused: null });
      return [{ started_at: runs.get(latestId)!.started_at }];
    }
    if (sql.startsWith("UPDATE deconstruction_cost_run")) {
      const run = runs.get(String(params[0]))!;
      if (run.status === "running") {
        run.status = String(params[1]);
        run.finished_at = new Date(startedAt.getTime() + 30_000);
        if (/paused\s*=/.test(sql)) run.paused = params[1] === "partial" ? typeof params[2] === "boolean" ? params[2] : bookPaused : false;
      }
      return [];
    }
    const run = runs.get(String(params[1] ?? latestId))!;
    return [{ ...run, origin: null, activity: null,
      paused: sql.includes("COALESCE(r.paused,") && run.paused !== null ? run.paused : run.id === latestId ? bookPaused : null }];
  });
  // The completed execution owns this fact even if the next resume clears global book state first.
  bookPaused = false;
  await finishCostRun("cost-old", "partial", paused);
  await createCostRun({ slug: "source", title: "title", ownerUserId: null, sourceRevision: "revision", workflowId: "workflow", chapterCount: 30, wordCount: 30_000 });
  expect(await readDeconstructionExecution("source", "cost-old")).toMatchObject({ id: "cost-old", status: "partial", paused });
  const terminalWrite = db.query.mock.calls.find(([sql]) => sql.startsWith("UPDATE deconstruction_cost_run"))!;
  expect(terminalWrite[0]).toContain("status='running'");
  expect(terminalWrite[1]).toEqual(["cost-old", "partial", paused]);
});
it("backfills only an exact latest partial execution with an existing corresponding pause", async () => {
  const migration = (await listMigrations()).find(file => file.name === "167_deconstruction_run_pause.sql");
  expect(migration?.sql).toContain("ADD COLUMN IF NOT EXISTS paused boolean");
  expect(migration?.sql).toContain("r.status='partial'");
  expect(migration?.sql).toContain("r.paused IS NULL");
  expect(migration?.sql).toContain("b.paused_at >= r.started_at");
  expect(migration?.sql).toContain("ORDER BY started_at DESC,id DESC LIMIT 1");
});
