import { describe, expect, it } from "vitest";
import {
  ArtifactStore,
  PgWorkflowEventStore,
  WorkflowHarness,
  projectWorkflow,
  type WorkflowPlan,
  type WorkflowStepExecutor,
} from "../index.js";

describe("workflow package-root API", () => {
  it("exports the durable runtime and its public contracts without deep imports", () => {
    const plan: WorkflowPlan = {
      id: "workflow-1",
      mode: "write",
      budget: {
        maxAttemptsPerStep: 2,
        maxDurationMs: 60_000,
        maxTokens: 10_000,
        maxCostUsd: 5,
      },
      steps: [],
    };
    const executor = null as WorkflowStepExecutor | null;

    expect(plan.mode).toBe("write");
    expect(executor).toBeNull();
    expect(ArtifactStore).toBeTypeOf("function");
    // 工作流事件只有 Postgres 一份实现了（SQLite 那份是第二套语义，已删）。
    expect(PgWorkflowEventStore).toBeTypeOf("function");
    expect(WorkflowHarness).toBeTypeOf("function");
    expect(projectWorkflow).toBeTypeOf("function");
  });
});
