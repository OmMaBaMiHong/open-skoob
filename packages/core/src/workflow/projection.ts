import type {
  ArtifactRef,
  PersistedWorkflowEvent,
  WorkflowMode,
  WorkflowPlan,
  WorkflowSnapshot,
  WorkflowStepPlan,
  WorkflowStepSnapshot,
  WorkflowStepStatus,
  WorkflowUsage,
} from "./contracts.js";
import { mergeWorkflowUsage, normalizeWorkflowUsage } from "./usage.js";

export function projectWorkflow(events: ReadonlyArray<PersistedWorkflowEvent>): WorkflowSnapshot {
  const first = events[0];
  if (!first || first.type !== "workflow.created") {
    throw new Error("Workflow stream must begin with workflow.created.");
  }
  let plan = readPlan(first.data.plan);
  if (plan.id !== first.workflowId) {
    throw new Error(`Workflow plan id ${plan.id} does not match stream ${first.workflowId}.`);
  }

  let status: WorkflowSnapshot["status"] = "queued";
  let currentStepId: string | null = null;
  let totalUsage: WorkflowUsage = { tokens: 0, costUsd: 0 };
  const stepMap = new Map<string, WorkflowStepSnapshot>(plan.steps.map((step) => [
    step.id,
    initialStep(step),
  ]));

  for (const event of events.slice(1)) {
    const stepId = typeof event.data.stepId === "string" ? event.data.stepId : null;
    switch (event.type) {
      case "workflow.started":
      case "workflow.resumed":
        status = "running";
        if (typeof event.data.insertedStepId === "string") {
          currentStepId = event.data.insertedStepId;
          break;
        }
        if (event.type === "workflow.started") currentStepId = null;
        else currentStepId ??= plan.steps.find(step => {
          const state = stepMap.get(step.id)?.status;
          return state !== "confirmed" && state !== "cancelled";
        })?.id ?? null;
        for (const [id, step] of stepMap) {
          if (Array.isArray(event.data.resetStepIds) && !event.data.resetStepIds.includes(id)) continue;
          if (step.status === "paused" || step.status === "rejected" || step.status === "stale" || step.status === "failed") {
            // 旧稿与旧错误随重试/重做一并清零：回到待跑不再保留上一次的报错、产出与工件，只留修改意见。
            stepMap.set(id, { ...step, status: "pending", error: null, output: null, artifacts: [] });
          }
        }
        break;
      case "workflow.paused":
        status = "paused";
        if (typeof event.data.stepId === "string") currentStepId = event.data.stepId;
        if (currentStepId) updateStep(stepMap, currentStepId, (step) => ({ ...step, status: "paused" }));
        break;
      case "workflow.cancelled":
        status = "cancelled";
        if (currentStepId) updateStep(stepMap, currentStepId, (step) => ({ ...step, status: "cancelled" }));
        currentStepId = null;
        break;
      case "workflow.succeeded":
        status = "succeeded";
        currentStepId = null;
        break;
      case "workflow.chapter-plans-linked": {
        plan = linkChapterPlans(plan, event);
        if (event.data.importedPlan) {
          const imported = readStepPlan(event.data.importedPlan, 0);
          const source = readRecord(imported.input.restoredStep, "restoredStep", event.id);
          stepMap.set(imported.id, { ...initialStep(imported), status: "confirmed", output: readRecord(source.output, "output", event.id) });
        }
        break;
      }
      case "workflow.steps-inserted": {
        const inserted = readInsertedSteps(plan, event);
        plan = inserted.plan;
        for (const step of inserted.steps) stepMap.set(step.id, initialStep(step));
        break;
      }
      case "step.started": {
        if (!stepId) throw malformed(event);
        const attempt = readPositiveInteger(event.data.attempt, "attempt", event.id);
        const fingerprint = readString(event.data.fingerprint, "fingerprint", event.id);
        currentStepId = stepId;
        status = "running";
        updateStep(stepMap, stepId, (step) => ({
          ...step,
          status: "running",
          attempt,
          startedAt: event.occurredAt,
          fingerprint,
          sourceDigest: null,
          artifacts: [],
          output: null,
          error: null,
          reviewFeedback: null,
        }));
        break;
      }

      case "step.output-written": {
        if (!stepId) throw malformed(event);
        const artifacts = readArtifacts(event.data.artifacts, event.id);
        const output = readRecord(event.data.output, "output", event.id);
        const usage = readUsage(event.data.usage, event.id);
        totalUsage = mergeWorkflowUsage(totalUsage, usage);
        updateStep(stepMap, stepId, (step) => ({
          ...step,
          status: "completed",
          artifacts,
          output,
          usage: mergeWorkflowUsage(step.usage, usage),
        }));
        break;
      }
      case "step.usage-recorded": {
        if (!stepId) throw malformed(event);
        const usage = readUsage(event.data.usage, event.id);
        totalUsage = mergeWorkflowUsage(totalUsage, usage);
        updateStep(stepMap, stepId, (step) => ({ ...step, usage: mergeWorkflowUsage(step.usage, usage) }));
        break;
      }
      case "step.awaiting-review":
        if (!stepId) throw malformed(event);
        status = "awaiting_review";
        currentStepId = stepId;
        updateStep(stepMap, stepId, (step) => ({ ...step, status: "awaiting_review" }));
        break;
      case "step.confirmed":
        if (!stepId) throw malformed(event);
        status = "running";
        currentStepId = null;
        updateStep(stepMap, stepId, (step) => ({ ...step, status: "confirmed" }));
        break;
      case "step.revised": {
        if (!stepId) throw malformed(event);
        const sourceDigest = readString(event.data.sourceDigest, "sourceDigest", event.id);
        updateStep(stepMap, stepId, (step) => ({ ...step, sourceDigest }));
        break;
      }
      case "step.stale":
        if (!stepId) throw malformed(event);
        // 作废 = 旧稿删除：上游重做后，下游基于旧设定的产出不再展示、不再可回看。
        updateStep(stepMap, stepId, (step) => ({ ...step, status: "stale", output: null, artifacts: [] }));
        break;
      case "step.rejected":
        if (!stepId) throw malformed(event);
        status = "paused";
        currentStepId = stepId;
        updateStep(stepMap, stepId, (step) => ({
          ...step,
          status: "rejected",
          reviewFeedback: typeof event.data.feedback === "string" ? event.data.feedback : null,
        }));
        break;
      case "step.failed":
        if (!stepId) throw malformed(event);
        status = "failed";
        currentStepId = stepId;
        updateStep(stepMap, stepId, (step) => ({
          ...step,
          status: "failed",
          error: readString(event.data.error, "error", event.id),
        }));
        break;
      case "workflow.created":
        throw new Error("workflow.created may only appear once at sequence 1.");
    }
  }

  return {
    workflowId: plan.id,
    mode: plan.mode,
    createdAt: first.occurredAt,
    version: events.at(-1)?.sequence ?? 0,
    status,
    usage: totalUsage,
    currentStepId,
    steps: plan.steps.map((step) => stepMap.get(step.id)!),
  };
}

export function readWorkflowPlan(events: ReadonlyArray<PersistedWorkflowEvent>): WorkflowPlan {
  const created = events[0];
  if (!created || created.type !== "workflow.created") {
    throw new Error("Workflow stream must begin with workflow.created.");
  }
  let plan = readPlan(created.data.plan);
  for (const event of events.slice(1)) {
    if (event.type === "workflow.steps-inserted") plan = readInsertedSteps(plan, event).plan;
    if (event.type === "workflow.chapter-plans-linked") plan = linkChapterPlans(plan, event);
  }
  return plan;
}

/** Apply persisted references without changing the chapter's progress or original events. */
function linkChapterPlans(plan: WorkflowPlan, event: PersistedWorkflowEvent): WorkflowPlan {
  const links = readRecord(event.data.links, "chapter plan links", event.id);
  if (event.data.importedPlan) {
    plan = readInsertedSteps(plan, { ...event, data: { beforeStepId: event.data.beforeStepId, steps: [event.data.importedPlan] } }).plan;
  }
  return { ...plan, steps: plan.steps.map(step => typeof links[step.id] === "string"
    ? { ...step, input: { ...step.input, chapterPlanStepId: links[step.id] } } : step) };
}

function readInsertedSteps(
  plan: WorkflowPlan,
  event: PersistedWorkflowEvent,
): { readonly plan: WorkflowPlan; readonly steps: ReadonlyArray<WorkflowStepPlan> } {
  const beforeStepId = readString(event.data.beforeStepId, "beforeStepId", event.id);
  if (!Array.isArray(event.data.steps) || event.data.steps.length === 0) {
    throw new Error(`Workflow event ${event.id} has invalid inserted steps.`);
  }
  const steps = event.data.steps.map((step, index) => readStepPlan(step, index));
  const knownIds = new Set(plan.steps.map((step) => step.id));
  for (const step of steps) {
    if (knownIds.has(step.id)) {
      throw new Error(`Workflow event ${event.id} inserts duplicate step ${step.id}.`);
    }
    knownIds.add(step.id);
  }
  const anchorIndex = plan.steps.findIndex((step) => step.id === beforeStepId);
  if (anchorIndex < 0) {
    throw new Error(`Workflow event ${event.id} references unknown insertion anchor ${beforeStepId}.`);
  }
  return {
    plan: {
      ...plan,
      steps: [
        ...plan.steps.slice(0, anchorIndex),
        ...steps,
        ...plan.steps.slice(anchorIndex),
      ],
    },
    steps,
  };
}

function initialStep(step: WorkflowStepPlan): WorkflowStepSnapshot {
  return {
    id: step.id,
    type: step.type,
    version: step.version,
    status: "pending",
    attempt: 0,
    fingerprint: null,
    sourceDigest: null,
    artifacts: [],
    output: null,
    error: null,
    reviewFeedback: null,
    usage: { tokens: 0, costUsd: 0 },
  };
}

function updateStep(
  steps: Map<string, WorkflowStepSnapshot>,
  stepId: string,
  update: (step: WorkflowStepSnapshot) => WorkflowStepSnapshot,
): void {
  const step = steps.get(stepId);
  if (!step) throw new Error(`Workflow event references unknown step ${stepId}.`);
  steps.set(stepId, update(step));
}

function readPlan(value: unknown): WorkflowPlan {
  const record = readRecord(value, "plan", "workflow.created");
  const id = readString(record.id, "plan.id", "workflow.created");
  const mode = readString(record.mode, "plan.mode", "workflow.created");
  if (!isWorkflowMode(mode)) throw new Error(`Unsupported workflow mode: ${mode}.`);
  if (!Array.isArray(record.steps) || record.steps.length === 0) {
    throw new Error("Workflow plan requires at least one step.");
  }
  const steps = record.steps.map((step, index) => readStepPlan(step, index));
  if (new Set(steps.map((step) => step.id)).size !== steps.length) {
    throw new Error("Workflow plan step ids must be unique.");
  }
  return { id, mode, steps };
}

function readStepPlan(value: unknown, index: number): WorkflowStepPlan {
  const record = readRecord(value, `plan.steps[${index}]`, "workflow.created");
  return {
    id: readString(record.id, `plan.steps[${index}].id`, "workflow.created"),
    type: readString(record.type, `plan.steps[${index}].type`, "workflow.created"),
    version: readPositiveInteger(record.version, `plan.steps[${index}].version`, "workflow.created"),
    input: readRecord(record.input, `plan.steps[${index}].input`, "workflow.created"),
    requiresReview: readBoolean(record.requiresReview, `plan.steps[${index}].requiresReview`, "workflow.created"),
  };
}

function readArtifacts(value: unknown, eventId: string): ReadonlyArray<ArtifactRef> {
  if (!Array.isArray(value)) throw new Error(`Workflow event ${eventId} has invalid artifacts.`);
  return value.map((artifact, index) => {
    const record = readRecord(artifact, `artifacts[${index}]`, eventId);
    return {
      id: readString(record.id, "artifact.id", eventId),
      workflowId: readString(record.workflowId, "artifact.workflowId", eventId),
      stepId: readString(record.stepId, "artifact.stepId", eventId),
      kind: readString(record.kind, "artifact.kind", eventId),
      key: readString(record.key, "artifact.key", eventId),
      sha256: readString(record.sha256, "artifact.sha256", eventId),
      schemaVersion: readPositiveInteger(record.schemaVersion, "artifact.schemaVersion", eventId),
      size: readNonNegativeInteger(record.size, "artifact.size", eventId),
    };
  });
}

function readUsage(value: unknown, eventId: string): WorkflowUsage {
  const record = readRecord(value, "usage", eventId);
  if (record.costStatus === undefined && record.unpricedCostReasons !== undefined) {
    throw new Error(`Workflow event ${eventId} usage.unpricedCostReasons require costStatus=unpriced.`);
  }
  const usage: WorkflowUsage = {
    tokens: readNonNegativeInteger(record.tokens, "usage.tokens", eventId),
    costUsd: readNonNegativeNumber(record.costUsd, "usage.costUsd", eventId),
    ...(record.costStatus === undefined ? {} : {
      costStatus: readUnpricedCostStatus(record.costStatus, eventId),
      unpricedCostReasons: readUnpricedCostReasons(record.unpricedCostReasons, eventId),
    }),
  };
  return normalizeWorkflowUsage(usage);
}




function readUnpricedCostStatus(value: unknown, eventId: string): "unpriced" {
  if (value !== "unpriced") throw new Error(`Workflow event ${eventId} has invalid usage.costStatus.`);
  return value;
}

function readUnpricedCostReasons(value: unknown, eventId: string): ReadonlyArray<string> {
  if (!Array.isArray(value) || value.length === 0 || value.some((reason) => typeof reason !== "string" || !reason.trim())) {
    throw new Error(`Workflow event ${eventId} has invalid usage.unpricedCostReasons.`);
  }
  return value;
}

function readRecord(value: unknown, name: string, eventId: string): Readonly<Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Workflow event ${eventId} has invalid ${name}.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function readString(value: unknown, name: string, eventId: string): string {
  if (typeof value !== "string" || !value) {
    throw new Error(`Workflow event ${eventId} has invalid ${name}.`);
  }
  return value;
}

function readBoolean(value: unknown, name: string, eventId: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Workflow event ${eventId} has invalid ${name}.`);
  return value;
}

function readPositiveInteger(value: unknown, name: string, eventId: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new Error(`Workflow event ${eventId} has invalid ${name}.`);
  }
  return value as number;
}

function readNonNegativeInteger(value: unknown, name: string, eventId: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error(`Workflow event ${eventId} has invalid ${name}.`);
  }
  return value as number;
}

function readPositiveNumber(value: unknown, name: string, eventId: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Workflow event ${eventId} has invalid ${name}.`);
  }
  return value;
}

function readNonNegativeNumber(value: unknown, name: string, eventId: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Workflow event ${eventId} has invalid ${name}.`);
  }
  return value;
}

function isWorkflowMode(value: string): value is WorkflowMode {
  return value === "write" || value === "deconstruct" || value === "simulate" || value === "seed" || value === "index";
}

function malformed(event: PersistedWorkflowEvent): Error {
  return new Error(`Workflow event ${event.id} (${event.type}) is missing stepId.`);
}

export function isTerminalStep(status: WorkflowStepStatus): boolean {
  return status === "confirmed" || status === "cancelled";
}

/**
 * 已确认的章节正文步骤不再在工作流状态表里保留重复的正文、审稿证据与结构化关系副本。
 * 权威数据已持久化在章节真相源（chapters/ + book_chapter）与 workflow_artifact 中，按需读取。
 */
export function slimStepOutputForStorage(
  stepType: string,
  status: WorkflowStepStatus,
  output: Readonly<Record<string, unknown>> | null,
): Readonly<Record<string, unknown>> | null {
  if (!output) return null;
  if (stepType === "chapter_write" && status === "confirmed") {
    const { content: _content, reviewEvidence: _reviewEvidence, relations: _relations, ...slim } = output;
    return slim;
  }
  return output;
}

export function slimWorkflowSnapshot(snapshot: WorkflowSnapshot): WorkflowSnapshot {
  return {
    ...snapshot,
    steps: snapshot.steps.map((step) => {
      const output = slimStepOutputForStorage(step.type, step.status, step.output);
      return output === step.output ? step : { ...step, output };
    }),
  };
}

export function tryReadWorkflowPlan(value: unknown, expectedWorkflowId: string): WorkflowPlan | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.mode !== "string" || !Array.isArray(record.steps) || record.steps.length === 0) {
    return null;
  }
  const plan = readPlan(value);
  if (plan.id !== expectedWorkflowId) {
    throw new Error(`Workflow plan id ${plan.id} does not match stream ${expectedWorkflowId}.`);
  }
  return plan;
}

export {
  readStepPlan as parseStepPlan,
  readArtifacts as parseStepArtifacts,
  readUsage as parseStepUsage,
  readRecord as parseStepRecord,
  readString as parseEventString,
  readPositiveInteger as parsePositiveEventInt,
};
