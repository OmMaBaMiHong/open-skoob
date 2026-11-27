import { beforeEach, expect, it, vi } from "vitest";
import { advanceStage, emitDeconstructionActivity, pauseDeconstruction } from "../db/deconstruction-state.js";

const db = vi.hoisted(() => ({ executing: true, query: vi.fn(), append: vi.fn(), release: vi.fn(), connect: vi.fn() }));
vi.mock("../db/pool.js", () => ({
  queryStrict: db.query,
  getPool: () => null,
  requirePool: () => ({ connect: db.connect }),
}));
vi.mock("../db/deconstruction-execution.js", () => ({ isDeconstructionExecuting: async () => db.executing }));
vi.mock("../db/workbench-events.js", () => ({ appendWorkbenchEvent: db.append }));

beforeEach(() => { vi.clearAllMocks(); db.executing = true; db.query.mockResolvedValue([]); db.connect.mockResolvedValue({ release: db.release }); });

it.each([
  ["chaptering", "纪事师"],
  ["opening", "开卷师"],
] as const)("publishes the readable master name after entering %s", async (stage, name) => {
  const slug = `source-${stage}`;
  await advanceStage({ slug, stage, done: 2, total: 10 });
  await vi.waitFor(() => expect(db.append).toHaveBeenCalledWith(expect.anything(), slug, "deconstruction:activity",
    expect.objectContaining({ label: `进入「${name}」关`, detail: "2/10", stage, kind: "stage.started" })));
  expect(db.release).toHaveBeenCalledOnce();
});

it("preserves source, occurrence time and phase identity while deduplicating the same activity", async () => {
  const before = Date.now();
  emitDeconstructionActivity("process-source", "已保存", "1/2", false, { stage: "chaptering", kind: "activity" });
  emitDeconstructionActivity("process-source", "已保存", "1/2", false, { stage: "chaptering", kind: "activity" });
  emitDeconstructionActivity("process-source", "已保存", "1/2", false, { stage: "outlining", kind: "activity" });
  await vi.waitFor(() => expect(db.append).toHaveBeenCalledTimes(2));
  const payloads = db.append.mock.calls.map(call => call[3]);
  expect(payloads).toEqual([
    expect.objectContaining({ slug: "process-source", label: "已保存", detail: "1/2", stage: "chaptering", kind: "activity" }),
    expect.objectContaining({ slug: "process-source", label: "已保存", detail: "1/2", stage: "outlining", kind: "activity" }),
  ]);
  for (const payload of payloads) expect(Date.parse(payload.at)).toBeGreaterThanOrEqual(before);
});

it("keeps the successful stage change when its visibility connection is unavailable", async () => {
  db.connect.mockRejectedValueOnce(new Error("activity connection unavailable"));
  await expect(advanceStage({ slug: "visibility-unavailable", stage: "opening" })).resolves.toBeUndefined();
  await new Promise(resolve => setImmediate(resolve));
  expect(db.query).toHaveBeenCalledOnce();
  expect(db.append).not.toHaveBeenCalled();
  expect(db.release).not.toHaveBeenCalled();
});

it("preserves exact nonconsecutive chapters in the persisted milestone payload", async () => {
  emitDeconstructionActivity("chapter-events", "分析已开始", undefined, false,
    { stage: "chaptering", kind: "chapter.analysis.started", chapterNumbers: [2, 7] });
  emitDeconstructionActivity("chapter-events", "分析已开始", undefined, false,
    { stage: "chaptering", kind: "chapter.analysis.started", chapterNumbers: [3, 8] });
  await vi.waitFor(() => expect(db.append).toHaveBeenCalledTimes(2));
  expect(db.append.mock.calls.map(call => call[3].chapterNumbers)).toEqual([[2, 7], [3, 8]]);
});

it("keeps each real execution and its General origin on activity and model events", async () => {
  const { withCostContext } = await import("../llm/cost-context.js");
  const { emitDeconstructionLlmProgress } = await import("../db/deconstruction-state.js");
  const origin = { sessionId: "session-a", runId: "general-run-a", callId: "call-a" };
  const first = { id: "cost-a", startedAt: "2026-10-21T00:00:00.000Z", status: "running", origin };
  const second = { id: "cost-b", startedAt: "2026-10-21T01:00:00.000Z", status: "running" };
  withCostContext({ runId: first.id, execution: first } as never, () => {
    emitDeconstructionActivity("execution-source", "开始分析", undefined, false);
    emitDeconstructionLlmProgress("execution-source", { status: "streaming", totalChars: 2, elapsedMs: 10 });
  });
  withCostContext({ runId: second.id, execution: second } as never, () => {
    emitDeconstructionActivity("execution-source", "开始分析", undefined, false);
    emitDeconstructionLlmProgress("execution-source", { status: "streaming", totalChars: 3, elapsedMs: 11 });
  });
  await vi.waitFor(() => expect(db.append).toHaveBeenCalledTimes(4));
  expect(db.append.mock.calls.map(call => call[3].execution)).toEqual([first, first, second, second]);
  expect(db.query).not.toHaveBeenCalled();
});

it.each(["already terminal", "superseded by REST"])("does not pause a General execution that is %s", async () => {
  db.query.mockResolvedValueOnce([]);
  expect(await pauseDeconstruction("cancel-source", "00000000-0000-4000-8000-000000000001")).toBe(false);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining("r.id=$3::uuid AND r.status='running'"),
    ["cancel-source", true, "00000000-0000-4000-8000-000000000001"]);
  expect(db.query.mock.calls[0]![0]).toContain("ORDER BY started_at DESC,id DESC LIMIT 1");
  expect(db.query.mock.calls[0]![0]).toContain("FOR SHARE");
  expect(db.append).not.toHaveBeenCalled();
});

it.each([true, false])("reports pause intent while an execution is still active: %s", async executing => {
  db.executing = executing;
  db.query.mockResolvedValueOnce([{ stage: "chaptering" }]);
  expect(await pauseDeconstruction(`pause-${executing}`)).toBe(true);
  await vi.waitFor(() => expect(db.append).toHaveBeenCalledWith(expect.anything(), `pause-${executing}`, "deconstruction:activity",
    expect.objectContaining({ label: executing ? "正在暂停" : "已暂停", kind: executing ? "run.pause.requested" : "run.paused" })));
});
