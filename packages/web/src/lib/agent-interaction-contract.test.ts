import { describe, expect, it } from "vitest";
import { workflowInteraction, AgentInteractionCommandSchema, AgentMessageInputSchema } from "./general-agent-contracts";

const binding = { kind: "book" as const, id: "2" };
const workflow = { workflowId: "book-2", version: 17, status: "paused", currentStepId: "source_analysis-3" };

describe("the common interaction state and command contract", () => {
  it("exposes resume for the original paused task, independent of the stage being read", () => {
    const state = workflowInteraction(binding, workflow, "来源分析");
    expect(state.status).toBe("paused");
    expect(state.running).toBe(false);
    expect(state.actions.map(action => action.kind)).toEqual(["resume"]);
    expect(state.target).toEqual({ workflowId: "book-2", version: 17, stepId: "source_analysis-3" });
    expect(state.actions[0]?.label).toBe("继续生成");
  });

  it("distinguishes task execution, review, failure and an empty composer", () => {
    expect(workflowInteraction(binding, { ...workflow, status: "running" }, "来源分析")).toMatchObject({
      running: true, actions: [{ kind: "pause" }],
    });
    expect(workflowInteraction(binding, { ...workflow, status: "awaiting_review" }, "章节大纲")).toMatchObject({
      running: false, actions: [{ kind: "confirm" }, { kind: "reject" }],
    });
    expect(workflowInteraction(binding, { ...workflow, status: "failed" }, "来源分析")).toMatchObject({
      running: false, actions: [{ kind: "retry" }],
    });
    expect(workflowInteraction(binding, null, "创作意图")).toMatchObject({ status: "idle", running: false, actions: [] });
  });

  it("keeps terminal and cooperative stopping states honest", () => {
    expect(workflowInteraction(binding, { ...workflow, status: "succeeded" }, "定稿").actions).toEqual([]);
    expect(workflowInteraction(binding, { ...workflow, status: "cancelled" }, "来源分析").actions).toEqual([]);
    expect(workflowInteraction(binding, workflow, "来源分析", { stopping: true })).toMatchObject({
      status: "stopping", running: true, actions: [],
    });
  });

  it("preserves the exact workflow review target in explicit commands", () => {
    const command = AgentInteractionCommandSchema.parse({ requestId: "review-17", kind: "confirm", binding,
      target: { workflowId: "book-2", version: 17, stepId: "chapter_plan" } });
    expect(command.target.stepId).toBe("chapter_plan");
    expect(AgentInteractionCommandSchema.safeParse({ ...command, target: { ...command.target, version: -1 } }).success).toBe(false);
  });

  it("retains legacy named methods separately from asset identities when translating a book request", () => {
    const input={messageId:"stable-message",sessionId:"original-session",parts:[{type:"text",text:"继续讨论"}],
      model:{service:"selected-service",model:"selected-model"},selectedSkillAssetIds:["123"],selectedAgentAssetIds:[],capabilityRefs:[],creationStrategy:"fast",
      requestedSkills:["world-architect"],disabledSkills:["unselected-method"],binding:{kind:"book",id:"original-book"},thinking:false};
    expect(AgentMessageInputSchema.parse(input)).toMatchObject({requestedSkills:["world-architect"],disabledSkills:["unselected-method"],thinking:false,binding:input.binding});
  });
});
