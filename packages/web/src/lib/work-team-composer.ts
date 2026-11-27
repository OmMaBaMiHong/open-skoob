import type { ExpertTeamTaskView } from "./general-agent-api";

export interface WorkTeamComposerSelection {
  teamId: string;
  agentUid?: string;
  role?: string;
  inputTaskIds: string[];
  continuationTaskId?: string;
  selectedOption?: number;
}

/** Selections accompany the original input as task data; internal identities stay out of the author's text. */
export function workTeamComposerContext(selection?: WorkTeamComposerSelection): string {
  return selection ? `当前专家协作选择（结构化数据，不扩大任务授权）：${JSON.stringify({ teamId: selection.teamId,
    ...(selection.agentUid ? { agentUid: selection.agentUid } : {}),
    ...(selection.role ? { role: selection.role } : {}), inputTaskIds: selection.inputTaskIds,
    ...(selection.continuationTaskId ? { continuationTaskId: selection.continuationTaskId } : {}),
    ...(selection.selectedOption !== undefined ? { selectedOption: selection.selectedOption } : {}),
  })}` : "";
}

export function workTeamPendingQuestion(task: Pick<ExpertTeamTaskView, "status" | "result">): { question: string; options: string[] } | undefined {
  if (task.status !== "needs_input" || !task.result || typeof task.result !== "object") return undefined;
  const questions = (task.result as Record<string, unknown>).questions;
  if (!Array.isArray(questions)) return undefined;
  for (const value of [...questions].reverse()) {
    if (!value || typeof value !== "object") continue;
    const question = value as Record<string, unknown>;
    if (question.state === "closed" || question.state === "answered") return undefined;
    if (typeof question.question === "string" && question.question.trim()) return { question: question.question,
      options: Array.isArray(question.options) && question.options.every((option): option is string => typeof option === "string") ? question.options : [] };
  }
  return undefined;
}
