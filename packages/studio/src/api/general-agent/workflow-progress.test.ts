import { beforeEach, expect, it, vi } from "vitest";
import { GeneralNovelWorkflowTools } from "./workflow-tools.js";

const fixtures = vi.hoisted(() => ({ executing: false, state: { stage: "profiling", paused: true, scopeChapters: 20, bookChapters: 20, failedStage: null as string | null, failedReason: null as string | null } }));
vi.mock("@skoob/core/db", async original => ({ ...await original<object>(),
  readDeconstructionRecordLifecycle: async () => null,
  readSourceRow: async () => ({ ownerUserId: "owner", chapterCount: 20, title: "老残游记", originalSha256: "original", canonicalSha256: "canonical", originalFileName: "原文.txt", sourceEncoding: "utf-8" }),
  assertDeconstructionRecordActive: async () => undefined,
  readDeconstructionState: async () => fixtures.state,
  isDeconstructionExecuting: async () => fixtures.executing,
}));

beforeEach(() => { fixtures.executing = false; });

it.each([true, false])("keeps the current book's exact original reference optional (trace=%s)", async retained => {
  const ref = { kind: "attachment", id: "original-upload", revision: 3 };
  const store = {
    readExternalConversation: vi.fn(async () => ({ sessionId: "original-session", task: { metadata: {
      ...(retained ? { trace: { source: ref } } : {}), model: { service: "selected", model: "selected" },
    } } })),
    openInteraction: vi.fn(async () => ({ sessionId: "current-session" })),
  };
  const result = await new GeneralNovelWorkflowTools(store as never, {} as never, {} as never).conversation("owner", "saved-book");
  expect(result).toMatchObject({ sessionId: "current-session", model: { service: "selected", model: "selected" } });
  expect(result.original).toEqual(retained ? { sessionId: "original-session", ref, filename: "原文.txt", encoding: "utf-8" } : undefined);
  expect(store.openInteraction).toHaveBeenCalledExactlyOnceWith("owner", { kind: "source", id: "saved-book" }, "original-session");
});

it("reports an acknowledged pause while its batch drains without claiming the selected range completed", async () => {
  fixtures.state = { stage: "profiling", paused: true, scopeChapters: 5, bookChapters: 20, failedStage: null, failedReason: null };
  const adapter = new GeneralNovelWorkflowTools({} as never, {} as never, {} as never);
  const run = { ownerId: "owner", cancelRequested: false } as never;
  const task = { kind: "deconstruction", resourceId: "saved-book", metadata: {} } as never;
  fixtures.executing = true;
  expect(await adapter.observe(run, task)).toMatchObject({ state: "running", summary: "正在完成当前批次并暂停拆书" });
  fixtures.executing = false;
  const stopped = await adapter.observe(run, task);
  expect(stopped?.summary).toContain("已暂停");
  expect(stopped?.summary).not.toContain("范围已完成");
  expect(stopped?.receipt?.details).toMatchObject({ status: "partial", paused: true, analyzedChapters: 5, totalChapters: 20, resumable: true });
});

it.each(["paused", "cancelled", "failed"])("returns saved chapter evidence when deconstruction is %s", async mode => {
  fixtures.state = { stage: mode === "failed" ? "failed" : "profiling", paused: mode !== "failed", scopeChapters: 20, bookChapters: 20,
    failedStage: mode === "failed" ? "profiling" : null, failedReason: null };
  const pauseDeconstruction = vi.fn();
  const adapter = new GeneralNovelWorkflowTools({} as never, {} as never, { pauseDeconstruction } as never);
  const result = await adapter.observe({ ownerId: "owner", cancelRequested: mode === "cancelled" } as never,
    { kind: "deconstruction", resourceId: "saved-book", metadata: {} } as never);
  expect(result?.receipt?.details).toMatchObject({ analyzedChapters: 20, totalChapters: 20, resultUrl: "/deconstruction/saved-book" });
  expect((result?.receipt?.details as { message: string }).message).toContain("已处理范围");
  expect(pauseDeconstruction).toHaveBeenCalledTimes(mode === "cancelled" ? 1 : 0);
});

it("distinguishes the current completed source from older references using fresh saved state", async () => {
  const adapter = new GeneralNovelWorkflowTools({} as never, {} as never, {} as never);
  fixtures.state = { stage: "profiling", paused: true, scopeChapters: 20, bookChapters: 20, failedStage: null, failedReason: null };
  const oldReference = await adapter.sourceContext("owner", "old-source");
  fixtures.state = { ...fixtures.state, stage: "ready", paused: false };
  const current = await adapter.sourceContext("owner", "current-source", true);
  expect(oldReference.currentPage).toBe(false);
  expect(current).toMatchObject({ currentPage: true, resultUrl: "/deconstruction/current-source",
    progress: { stage: "ready", paused: false, analyzedChapters: 20, totalChapters: 20 } });
});

it("preserves the persisted failure reason in current source context and the asynchronous receipt", async () => {
  const failedReason = "续跑原文版本或章节范围与已有产物不一致";
  fixtures.state = { stage: "failed", paused: false, scopeChapters: 5, bookChapters: 20, failedStage: "chaptering", failedReason };
  const adapter = new GeneralNovelWorkflowTools({} as never, {} as never, {} as never);
  expect(await adapter.sourceContext("owner", "saved-book", true)).toMatchObject({
    progress: { failedStage: "chaptering", failedReason },
  });
  const result = await adapter.observe({ ownerId: "owner", cancelRequested: false } as never,
    { kind: "deconstruction", resourceId: "saved-book", metadata: {} } as never);
  expect(result?.summary).toContain(failedReason);
  expect(result?.receipt?.details).toMatchObject({ status: "failed", stage: "chaptering", failedStage: "chaptering", failedReason });
  expect(result?.receipt?.content).toEqual([{ type: "text", text: JSON.stringify(result?.receipt?.details) }]);
});
