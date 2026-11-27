import { describe, expect, it, vi } from "vitest";
import type { DelegatedTaskSpecInput } from "./context.js";

vi.mock("@skoob/core", async () => ({
  ...await import("../../../../core/src/agent/delegation/contracts.js"),
  ...await import("../../../../core/src/agent/delegation/native-memory-contracts.js"),
}));
vi.mock("@skoob/core/db", async () => await import("../../../../core/src/db/agent-subtask-store.js"));

const input = (): DelegatedTaskSpecInput => ({
  parent: { kind: "general", sessionId: "session", runId: "run", stepKey: "step" },
  context: { ownerId: "owner", bookId: "book", audience: { kind: "author" }, constraints: ["read only"],
    evidence: [{ ref: "chapter:1", revision: "v1", digest: "a".repeat(64), required: true }] },
  purpose: "review-evidence", instruction: "Review chapter", systemPrompt: "Use source evidence", outputContract: "review-v1", budgetRef: "budget-v1",
  selectedModel: { service: "custom", model: { id: "chosen", api: "openai-completions", baseUrl: "https://gateway.test/v1", contextWindow: 32000, maxTokens: 4000 } },
  tools: [{ name: "skoob_read", description: "read evidence", parameters: { type: "object", additionalProperties: false } }],
  inputs: { text: "original", confirmedRevision: "v1" }, promptVersion: "p1", toolContractVersion: "t1",
});
async function moduleUnderTest() {
  return import("./context.js");
}

describe("delegation context identity", () => {
  it("admits the native memory tool names without admitting other native capabilities", async () => {
    const { NATIVE_MEMORY_TOOLS } = await import("@skoob/core");
    const { buildDelegatedTaskSpec } = await moduleUnderTest();
    const tools = NATIVE_MEMORY_TOOLS.map(tool => ({ ...tool }));
    expect(buildDelegatedTaskSpec({ ...input(), tools }).spec.context.allowedToolNames).toEqual(["memory_edit", "recall", "reflect", "retain"]);
    for (const name of ["bash", "read", "task", "memory_clear"]) {
      expect(() => buildDelegatedTaskSpec({ ...input(), tools: [{ ...input().tools[0], name }] })).toThrow("SUBTASK_TOOL_NOT_ALLOWED");
    }
  });
  it("produces a stable manifest, input digest and replayable task ID independent of object key order", async () => {
    const { buildDelegatedTaskSpec, nativeModelBindingId } = await moduleUnderTest();
    const first = buildDelegatedTaskSpec(input());
    const second = buildDelegatedTaskSpec({ ...input(), inputs: { confirmedRevision: "v1", text: "original" } });
    expect(first).toEqual(second);
    expect(first.spec.taskId).toMatch(/^subtask-[a-f0-9]{40}$/);
    expect(first.spec.inputDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.spec.context.allowedToolNames).toEqual(["skoob_read"]);
    expect(first.spec.modelBindingId).toBe(nativeModelBindingId(input().selectedModel.service, input().selectedModel.model));
    expect(first.modelBinding.model).toEqual(input().selectedModel.model);
  });

  it("invalidates input identity for source, model, schema, instruction, prompt version and budget changes", async () => {
    const { buildDelegatedTaskSpec } = await moduleUnderTest();
    const original = buildDelegatedTaskSpec(input()).spec.inputDigest;
    const changes: Array<(value: DelegatedTaskSpecInput) => void> = [
      value => { value.inputs = { text: "new" }; },
      value => { value.context.evidence[0].revision = "v2"; },
      value => { value.context.evidence[0].digest = "b".repeat(64); },
      value => { value.selectedModel.model.id = "different"; },
      value => { value.selectedModel.model.baseUrl = "https://other.test/v1"; },
      value => { value.tools[0].parameters.additionalProperties = true; },
      value => { value.instruction = "Different task"; },
      value => { value.promptVersion = "p2"; },
      value => { value.toolContractVersion = "t2"; },
      value => { value.budgetRef = "budget-v2"; },
    ];
    for (const change of changes) { const next = input(); change(next); expect(buildDelegatedTaskSpec(next).spec.inputDigest).not.toBe(original); }
  });

  it("does not change input identity for an explicit task ID and snapshots the selected binding", async () => {
    const { buildDelegatedTaskSpec } = await moduleUnderTest();
    const next = input();
    const result = buildDelegatedTaskSpec({ ...next, taskId: "fixed-task" });
    expect(result.spec.taskId).toBe("fixed-task");
    expect(result.spec.inputDigest).toBe(buildDelegatedTaskSpec(next).spec.inputDigest);
    next.selectedModel.model.id = "mutated";
    expect(result.modelBinding.model.id).toBe("chosen");
  });

  it("normalizes tool/evidence order and rejects missing model binding instead of falling back", async () => {
    const { buildDelegatedTaskSpec, nativeModelBindingId } = await moduleUnderTest();
    const next = input();
    next.tools.push({ name: "skoob_search", description: "search", parameters: { type: "object" } });
    next.context.evidence.push({ ref: "chapter:2", revision: "v2", digest: "b".repeat(64), required: false });
    const original = buildDelegatedTaskSpec(next);
    next.tools.reverse(); next.context.evidence.reverse();
    expect(buildDelegatedTaskSpec(next)).toEqual(original);
    expect(() => nativeModelBindingId("", next.selectedModel.model)).toThrow("SUBTASK_MODEL_BINDING_REQUIRED");
    expect(() => buildDelegatedTaskSpec({ ...next, tools: [next.tools[0], next.tools[0]] })).toThrow("SUBTASK_TOOL_NAME_COLLISION");
  });
});
