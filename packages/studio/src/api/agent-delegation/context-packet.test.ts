import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentSubtaskStore, AgentBudgetStore, requirePool, subtaskDigest, type MemoryReadSnapshot } from "@skoob/core/db";
import { buildDelegatedTaskSpec } from "./context.js";
import { createContextPacket, delegationRootKey, renderContextPacket } from "./context-packet.js";

function fixture() {
  return buildDelegatedTaskSpec({ parent: { kind: "book-chat", sessionId: randomUUID(), messageId: "turn", stepKey: "delegate" },
    context: { ownerId: randomUUID(), bookId: randomUUID(), audience: { kind: "author" }, constraints: ["保留人物身份"],
      evidence: [{ ref: "chapter:1", revision: "version-1", digest: "a".repeat(64), required: true }] },
    purpose: "research", instruction: "核对人物经历", systemPrompt: "只报告证据", outputContract: "report", budgetRef: "not-authority",
    selectedModel: { service: "chosen", model: { id: "selected", api: "openai-completions", baseUrl: "https://example.invalid/v1", contextWindow: 32000, maxTokens: 4096 } },
    tools: [{ name: "skoob_read_chapter", description: "read", parameters: {} }], inputs: {}, promptVersion: "1", toolContractVersion: "1",
  }).spec;
}

describe("host issued delegation context", () => {
  it("preserves full parent input and explicit constraints with a content-bound packet", () => {
    const spec = fixture(); const original = "不要改人设。\n".repeat(20000);
    const packet = createContextPacket(spec, original, "budget");
    expect(packet.protectedInput.content).toBe(original);
    expect(packet.scope).toEqual(spec.context);
    expect(renderContextPacket(packet).context).toBe(original);
    expect(renderContextPacket(packet).systemPrompt).toContain("保留人物身份");
    expect(createContextPacket(spec, original, "budget")).toEqual(packet);
    expect(createContextPacket(spec, original + "新约束", "budget").packetDigest).not.toBe(packet.packetDigest);
    spec.context.constraints.push("late mutation");
    expect(packet.scope.constraints).toEqual(["保留人物身份"]);
  });

  it("shares a parent root across siblings but never across owner, turn, or review attempt", () => {
    const spec = fixture(); const sibling = structuredClone(spec);
    if (sibling.parent.kind === "book-chat") sibling.parent.stepKey = "other";
    expect(delegationRootKey(sibling)).toBe(delegationRootKey(spec));
    expect(delegationRootKey({ ...spec, context: { ...spec.context, ownerId: "another" } })).not.toBe(delegationRootKey(spec));
    if (sibling.parent.kind === "book-chat") sibling.parent.messageId = "next-turn";
    expect(delegationRootKey(sibling)).not.toBe(delegationRootKey(spec));
    const review = { ...spec, parent: { kind: "creation" as const, workflowId: "w", stepId: "step", attempt: 1 } };
    expect(delegationRootKey({ ...review, parent: { ...review.parent, attempt: 2 } })).not.toBe(delegationRootKey(review));
  });

  it("does not duplicate a long book's frozen source catalogue into the rules", () => {
    const spec = fixture();
    spec.context.evidence = Array.from({ length: 500 }, (_, index) => ({
      ref: `book:chapter:${index + 1}`, revision: "v1", digest: "a".repeat(64), required: false,
    }));
    const original = JSON.stringify({ evidence: spec.context.evidence });
    const packet = createContextPacket(spec, original, "budget");
    const rendered = renderContextPacket(packet);
    expect(rendered.context).toBe(original);
    expect(rendered.systemPrompt.length).toBeLessThan(1024);
    expect(packet.scope.evidence).toEqual(spec.context.evidence);
  });

  it("persists the packet and rejects changed context or grants on task replay", async () => {
    const spec = fixture(); const store = new AgentSubtaskStore(requirePool());
    const budget = await new AgentBudgetStore(requirePool()).ensure(spec.context.ownerId, spec.taskId,
      { maxRequests: 8, maxTokens: 1000, maxConcurrent: 2, maxRuntimeMs: 60000 });
    const packet = createContextPacket(spec, "用户原始要求", budget.id);
    await store.create(spec.context.ownerId, spec, packet);
    const restored = await new AgentSubtaskStore(requirePool()).read(spec.context.ownerId, spec.taskId);
    expect(restored.contextPacket).toEqual(packet);
    await expect(store.create(spec.context.ownerId, spec, createContextPacket(spec, "新要求", budget.id))).rejects.toThrow("SUBTASK_CONTEXT_CONFLICT");
    await expect(store.create(spec.context.ownerId, spec, { ...packet, scopeGrantId: "forged" })).rejects.toThrow();
    const lease = (await store.claim(spec.context.ownerId, spec.taskId, "worker"))!;
    await store.assertContext(lease, packet);
    await expect(store.assertContext(lease, { ...packet, scopeGrantId: "forged" })).rejects.toThrow("SUBTASK_CONTEXT_CONFLICT");
    await store.cancel(spec.context.ownerId, spec.taskId, "stop");
    await expect(store.assertContext(lease, packet)).rejects.toThrow("SUBTASK_INACTIVE");
  });

  it("binds authorized memory revisions without changing protected writing input or duplicating bodies", () => {
    const spec = fixture();
    const body = { schemaVersion: 1 as const, scope: { ownerId: spec.context.ownerId, domain: "book" as const, domainId: spec.context.bookId!, branchKey: "main" },
      sources: [{ type: "source" as const, sourceRef: "book-file:chapters/1.md", revisionId: randomUUID(), contentHash: "a".repeat(64) }],
      entries: [{ logicalKey: "identity", revisionId: randomUUID(), contentHash: "b".repeat(64) }] };
    const memory: MemoryReadSnapshot = { ...body, digest: subtaskDigest(body) };
    const original = "用户确认的人物卡\n".repeat(10000);
    const packet = createContextPacket(spec, original, "budget", memory);
    expect(packet.memory).toEqual(memory);
    expect(renderContextPacket(packet).context).toBe(original);
    expect(renderContextPacket(packet).systemPrompt).toContain("skoob_memory_search");
    expect(renderContextPacket(packet).systemPrompt).not.toContain(memory.entries[0]!.revisionId);
    expect(packet.packetDigest).not.toBe(createContextPacket(spec, original, "budget").packetDigest);
    const nativePacket = createContextPacket(spec, original, "budget", memory, 1);
    expect(nativePacket.memoryLifecycle).toBe(1);
    expect(nativePacket.packetDigest).not.toBe(packet.packetDigest);
    expect(() => createContextPacket(spec, original, "budget", undefined, 1)).toThrow("SUBTASK_MEMORY_SCOPE_MISMATCH");
    expect(() => createContextPacket({ ...spec, parent: { kind: "general", sessionId: "s", runId: "r", stepKey: "k" } }, original, "budget", memory, 1))
      .toThrow("SUBTASK_MEMORY_SCOPE_MISMATCH");
    expect(() => createContextPacket(spec, original, "budget", { ...memory, scope: { ...memory.scope, domainId: randomUUID() } }))
      .toThrow("SUBTASK_MEMORY_SCOPE_MISMATCH");
    memory.entries[0]!.logicalKey = "late-change";
    expect(packet.memory!.entries[0]!.logicalKey).toBe("identity");
  });
});
