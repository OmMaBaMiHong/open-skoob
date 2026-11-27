import { beforeEach, expect, it, vi } from "vitest";
import type { WorkflowSnapshot } from "@skoob/core";
import { bindWorkflowPromptReferences } from "./prompt-references.js";

const mocks = vi.hoisted(() => ({ readBook: vi.fn(), saveBook: vi.fn(), saveTask: vi.fn() }));
vi.mock("@skoob/core", async original => ({ ...await original<typeof import("@skoob/core")>(),
  saveBookPromptReferences: mocks.saveBook, saveTaskPromptReferences: mocks.saveTask }));
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(), readBook: mocks.readBook }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.readBook.mockResolvedValue({ ownerUserId: "owner", config: { creationLoop: { loopId: "loop" } } });
  mocks.saveBook.mockResolvedValue(undefined); mocks.saveTask.mockResolvedValue(undefined);
});
function fixture() {
  const snapshot = { workflowId: "loop", status: "awaiting_review", currentStepId: "worldview", steps: [
    { id: "intent", type: "intent", status: "confirmed" },
    { id: "worldview", type: "worldview", status: "awaiting_review" },
    { id: "chapter_plan-1", type: "chapter_plan", status: "pending" },
    { id: "chapter_write-1", type: "chapter_write", status: "pending" },
  ] } as WorkflowSnapshot;
  return { ownerId: "owner", bookId: "book", loopId: "loop", refs: [{ kind: "prompt-template-once" as const, id: "style-suspense" }],
    readSnapshot: vi.fn(async () => snapshot), snapshot };
}
it("binds a rejected step to its exact durable workflow-step key", async () => {
  const f = fixture();
  await bindWorkflowPromptReferences({ ...f, action: { kind: "review", stepId: "worldview" } });
  expect(mocks.saveTask).toHaveBeenCalledExactlyOnceWith("book", "loop:worldview", f.refs);
});
it("uses the updated post-confirmation snapshot, never the old completed step", async () => {
  const f = fixture();
  f.readSnapshot.mockResolvedValue({ ...f.snapshot, status: "running", currentStepId: null,
    steps: f.snapshot.steps.map(step => step.id === "worldview" ? { ...step, status: "confirmed" as const } : step) });
  await bindWorkflowPromptReferences({ ...f, action: { kind: "confirmed", stepId: "worldview" } });
  expect(mocks.saveTask).toHaveBeenCalledExactlyOnceWith("book", "loop:chapter_plan-1", f.refs);
});
it("binds advance to the current pending step and keeps following chapter tasks isolated", async () => {
  const f = fixture();
  f.readSnapshot.mockResolvedValue({ ...f.snapshot, status: "queued", currentStepId: "chapter_plan-1",
    steps: f.snapshot.steps.map(step => step.id === "worldview" ? { ...step, status: "confirmed" as const } : step) });
  await bindWorkflowPromptReferences({ ...f, action: { kind: "advance", autoReview: false } });
  expect(mocks.saveTask).toHaveBeenCalledExactlyOnceWith("book", "loop:chapter_plan-1", f.refs);
});
it.each(["owner", "loop"])("rejects another %s before reading workflow or persisting refs", async mismatch => {
  const f = fixture();
  mocks.readBook.mockResolvedValue({ ownerUserId: mismatch === "owner" ? "stranger" : "owner",
    config: { creationLoop: { loopId: mismatch === "loop" ? "foreign-loop" : "loop" } } });
  await expect(bindWorkflowPromptReferences({ ...f, action: { kind: "advance", autoReview: true } })).rejects.toMatchObject({ code: "BOOK_NOT_FOUND" });
  expect(f.readSnapshot).not.toHaveBeenCalled(); expect(mocks.saveBook).not.toHaveBeenCalled(); expect(mocks.saveTask).not.toHaveBeenCalled();
});
it("rejects mismatched workflow snapshots and stale review steps without changing defaults", async () => {
  const f = fixture();
  f.readSnapshot.mockResolvedValueOnce({ ...f.snapshot, workflowId: "foreign" });
  await expect(bindWorkflowPromptReferences({ ...f, action: { kind: "review", stepId: "worldview" } })).rejects.toMatchObject({ code: "WORKFLOW_MISMATCH" });
  await expect(bindWorkflowPromptReferences({ ...f, action: { kind: "review", stepId: "intent" } })).rejects.toMatchObject({ code: "STEP_NOT_REVIEWABLE" });
  expect(mocks.saveBook).not.toHaveBeenCalled(); expect(mocks.saveTask).not.toHaveBeenCalled();
});
it("passes persistent-only selections to task storage so an older once override can be cleared", async () => {
  const f = fixture(), refs = [{ kind: "prompt-template" as const, id: "writing-worldview" }];
  await bindWorkflowPromptReferences({ ...f, refs, action: { kind: "review", stepId: "worldview" } });
  expect(mocks.saveBook).toHaveBeenCalledExactlyOnceWith("book", refs);
  expect(mocks.saveTask).toHaveBeenCalledExactlyOnceWith("book", "loop:worldview", refs);
});

it("does not allow anonymous requests to write selections on an unowned book", async () => {
  const f = fixture(); mocks.readBook.mockResolvedValue({ ownerUserId: null, config: { creationLoop: { loopId: "loop" } } });
  await expect(bindWorkflowPromptReferences({ ...f, ownerId: null, action: { kind: "advance", autoReview: true } })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(f.readSnapshot).not.toHaveBeenCalled(); expect(mocks.saveBook).not.toHaveBeenCalled(); expect(mocks.saveTask).not.toHaveBeenCalled();
});
