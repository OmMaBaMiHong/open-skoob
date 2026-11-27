import type { WorkTeamTask } from "@skoob/core";

/** Project only the chosen workspace and handoff identities, never the frozen original input. */
export function workTeamTaskView(task: WorkTeamTask) {
  const { context: frozen, ...visible } = task;
  const context = frozen && typeof frozen === "object" ? frozen as Record<string, unknown> : {};
  return { ...visible,
    inputTaskIds: Array.isArray(context.inputTaskIds) ? context.inputTaskIds.filter((id): id is string => typeof id === "string") : [],
  };
}
