import { saveBookPromptReferences, saveTaskPromptReferences, type AgentMessageInput, type PromptRef, type WorkflowSnapshot } from "@skoob/core";
import { readBook, canWriteBook } from "@skoob/core/db";
import { ApiError } from "../errors.js";

/** Selections come from the user message, never model-authored tool arguments. */
export function selectedPromptReferences(refs: AgentMessageInput["capabilityRefs"]): PromptRef[] {
  return refs.flatMap<PromptRef>(ref => ref.kind === "prompt-template" || ref.kind === "prompt-template-once"
    ? [{ kind: ref.kind, id: ref.id }] : []);
}

export async function assertPromptWorkflowOwner(input: { ownerId: string | null; bookId: string; loopId: string }) {
  if (!input.ownerId) throw new ApiError(401, "UNAUTHORIZED", "请先登录");
  const book = await readBook(input.bookId);
  if (!book || (book.ownerUserId !== input.ownerId && !await canWriteBook(input.bookId, input.ownerId).catch(() => false))
    || (book.config.creationLoop as { loopId?: string } | undefined)?.loopId !== input.loopId) {
    throw new ApiError(404, "BOOK_NOT_FOUND", "作品或创作任务不存在或不可访问");
  }
}

/** Authorize both book and workflow before writing any durable step selection. */
export async function bindWorkflowPromptReferences(input: {
  ownerId: string | null; bookId: string; loopId: string; refs: PromptRef[];
  readSnapshot: () => Promise<WorkflowSnapshot>;
  action: { kind: "review"; stepId: string } | { kind: "confirmed"; stepId: string } | { kind: "advance"; autoReview: boolean };
}): Promise<{ snapshot: WorkflowSnapshot; reviewStepId?: string }> {
  await assertPromptWorkflowOwner(input);
  const snapshot = await input.readSnapshot();
  if (snapshot.workflowId !== input.loopId) throw new ApiError(409, "WORKFLOW_MISMATCH", "创作任务不匹配");
  const action = input.action;
  let reviewStepId: string | undefined;
  let skipStepId: string | undefined;
  if (action.kind === "review") {
    const step = snapshot.steps.find(step => step.id === action.stepId)
      ?? snapshot.steps.find(step => step.status === "awaiting_review" && (step.type === action.stepId || step.id.startsWith(`${action.stepId}-`)));
    if (!step || step.id !== snapshot.currentStepId || step.status !== "awaiting_review") {
      throw new ApiError(409, "STEP_NOT_REVIEWABLE", "当前步骤不可审阅");
    }
    reviewStepId = step.id;
  } else if (action.kind === "confirmed") {
    if (!snapshot.steps.some(step => step.id === action.stepId && step.status === "confirmed")) {
      throw new ApiError(409, "STEP_NOT_CONFIRMED", "步骤尚未确认");
    }
  } else if (snapshot.status === "awaiting_review" && action.autoReview) {
    skipStepId = snapshot.currentStepId ?? undefined;
  }
  const target = action.kind === "review" ? snapshot.steps.find(step => step.id === reviewStepId)
    : snapshot.steps.find(step => step.id !== skipStepId && step.type !== "anchor"
      && step.status !== "confirmed" && step.status !== "cancelled");
  if (!target || (action.kind === "advance" && (target.status === "running" || target.status === "awaiting_review"))) {
    throw new ApiError(409, "PROMPT_TASK_UNAVAILABLE", "请在待执行或重做步骤选择模板");
  }
  await saveBookPromptReferences(input.bookId, input.refs);
  await saveTaskPromptReferences(input.bookId, `${input.loopId}:${target.id}`, input.refs);
  return { snapshot, reviewStepId };
}
