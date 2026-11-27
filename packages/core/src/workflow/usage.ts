import type { WorkflowUsage } from "./contracts.js";

export function normalizeWorkflowUsage(value: WorkflowUsage | undefined): WorkflowUsage {
  const usage = value ?? { tokens: 0, costUsd: 0 };
  if (!Number.isInteger(usage.tokens) || usage.tokens < 0) {
    throw new Error("Workflow step usage.tokens must be a non-negative integer.");
  }
  if (!Number.isFinite(usage.costUsd) || usage.costUsd < 0) {
    throw new Error("Workflow step usage.costUsd must be a non-negative finite number.");
  }
  if (usage.costStatus === undefined) {
    if (usage.unpricedCostReasons !== undefined) {
      throw new Error("Workflow step unpricedCostReasons require costStatus=unpriced.");
    }
    return { tokens: usage.tokens, costUsd: usage.costUsd };
  }
  if (usage.costStatus !== "unpriced") {
    throw new Error(`Workflow step usage.costStatus ${String(usage.costStatus)} is unsupported.`);
  }
  const reasons = uniqueNonEmptyReasons(usage.unpricedCostReasons);
  return {
    tokens: usage.tokens,
    costUsd: usage.costUsd,
    costStatus: "unpriced",
    unpricedCostReasons: reasons,
  };
}

export function mergeWorkflowUsage(left: WorkflowUsage, right: WorkflowUsage): WorkflowUsage {
  const normalizedLeft = normalizeWorkflowUsage(left);
  const normalizedRight = normalizeWorkflowUsage(right);
  const reasons = [
    ...(normalizedLeft.unpricedCostReasons ?? []),
    ...(normalizedRight.unpricedCostReasons ?? []),
  ];
  return {
    tokens: normalizedLeft.tokens + normalizedRight.tokens,
    costUsd: normalizedLeft.costUsd + normalizedRight.costUsd,
    ...(reasons.length > 0
      ? {
        costStatus: "unpriced" as const,
        unpricedCostReasons: [...new Set(reasons)],
      }
      : {}),
  };
}

function uniqueNonEmptyReasons(value: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  if (!value || value.length === 0) {
    throw new Error("Workflow step unpriced usage requires at least one reason.");
  }
  const reasons = value.map((reason) => reason.trim());
  if (reasons.some((reason) => reason.length === 0)) {
    throw new Error("Workflow step unpriced usage reasons must be non-empty.");
  }
  return [...new Set(reasons)];
}
