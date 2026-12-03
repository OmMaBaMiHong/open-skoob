import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DelegatedTaskSpec } from "@skoob/core";
import { AgentMemorySessionStore, AgentSubtaskStore, AgentBudgetStore, requirePool, subtaskDigest } from "@skoob/core/db";
import { createContextPacket } from "./context-packet.js";
import { createNativeSessionHost, nativeLogicalSessionKey, nativeSessionOperationSchema, validateNativeSession } from "./session-host.js";

const dirs: string[] = [];
const hosts: Awaited<ReturnType<typeof createNativeSessionHost>>[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.close()));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const ownerId = randomUUID();
  const spec: DelegatedTaskSpec = { taskId: randomUUID(), parent: { kind: "book-chat", sessionId: randomUUID(), messageId: "one", stepKey: "call" },
    purpose: "research", instruction: "核对公开资料", systemPrompt: "保留作者约束", inputDigest: subtaskDigest("first"),
    modelBindingId: "selected-model-binding", outputContract: "report-v1", budgetRef: "original-parent",
    context: { id: randomUUID(), ownerId, audience: { kind: "author" }, constraints: ["不改稿"], evidence: [], allowedToolNames: [] } };
  const tasks = new AgentSubtaskStore(requirePool());
  const budget = await new AgentBudgetStore(requirePool()).ensure(ownerId, spec.taskId,
    { maxRequests: 8, maxTokens: 1000, maxConcurrent: 2, maxRuntimeMs: 60000 });
  await tasks.create(ownerId, spec, createContextPacket(spec, "原始上下文", budget.id));
  const lease = (await tasks.claim(ownerId, spec.taskId, "writer"))!;
  const store = new AgentMemorySessionStore(requirePool());
  const binding = (await store.tryBind(lease, nativeLogicalSessionKey(spec, [])))!;
  const directory = await mkdtemp(join(tmpdir(), "skoob-native-session-host-")); dirs.push(directory);
  const content = [
    { type: "title", v: 1, title: "测试", updatedAt: new Date().toISOString(), pad: "" },
    { type: "session", version: 3, id: randomUUID(), timestamp: new Date().toISOString(), cwd: directory },
    { type: "model_change", id: "model", parentId: null, model: "skoob-selected/fixture-model" },
    { type: "session_init", id: "init", parentId: "model", task: spec.instruction, tools: ["yield"] },
    { type: "custom", id: "packet", parentId: "init", customType: "skoob_context_packet", data: {
      bindingId: binding.id, taskId: lease.id, attempt: lease.attempt, packetDigest: lease.contextPacket!.packetDigest,
      inputDigest: spec.inputDigest, modelBindingId: spec.modelBindingId } },
    { type: "custom", id: "note", parentId: "packet", customType: "context_notes", data: { text: "角色不能提前知道秘密" } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n";
  return { store, tasks, lease, binding, directory, content, spec };
}

describe("native PG session host", () => {
  it("rejects arbitrary SQL and limits the named operation shape", () => {
    expect(() => nativeSessionOperationSchema.parse({ op: "sql", query: "SELECT 1" })).toThrow();
    expect(() => nativeSessionOperationSchema.parse({ op: "loadIndex", ownerId: "another" })).toThrow();
  });

  it("keeps conversation continuity only across matching host scope and source versions", async () => {
    const f = await fixture(); const next = structuredClone(f.spec);
    next.taskId = randomUUID(); next.inputDigest = subtaskDigest("second"); next.context.id = randomUUID();
    next.instruction = "继续核对";
    if (next.parent.kind === "book-chat") { next.parent.messageId = "two"; next.parent.stepKey = "new-call"; }
    expect(nativeLogicalSessionKey(next, [])).toBe(nativeLogicalSessionKey(f.spec, []));
    expect(nativeLogicalSessionKey(next, [], subtaskDigest("memory-v1"))).toBe(nativeLogicalSessionKey(f.spec, [], subtaskDigest("memory-v1")));
    expect(nativeLogicalSessionKey(next, [], subtaskDigest("memory-v2"))).not.toBe(nativeLogicalSessionKey(f.spec, [], subtaskDigest("memory-v1")));
    expect(nativeLogicalSessionKey(next, [], subtaskDigest("memory-v1"))).not.toBe(nativeLogicalSessionKey(f.spec, []));
    next.context.evidence.push({ ref: "book:chapter:1", revision: "new", digest: subtaskDigest("changed"), required: false });
    expect(nativeLogicalSessionKey(next, [])).not.toBe(nativeLogicalSessionKey(f.spec, []));
  });

  it("rejects malformed tree and stale packet before sealing, but allows any model selection", async () => {
    const f = await fixture();
    expect(validateNativeSession(f.content, f.lease, f.binding, "fixture-model").leafId).toBe("note");
    expect(() => validateNativeSession(f.content.trimEnd(), f.lease, f.binding, "fixture-model")).toThrow("SESSION_INCOMPLETE_TAIL");
    expect(() => validateNativeSession(f.content.replace('"parentId":"packet"', '"parentId":"unknown"'), f.lease, f.binding, "fixture-model")).toThrow("SESSION_TREE_INVALID");
    expect(() => validateNativeSession(f.content.replace(f.lease.contextPacket!.packetDigest, "0".repeat(64)), f.lease, f.binding, "fixture-model")).toThrow("SESSION_CONTEXT_MISMATCH");
    expect(validateNativeSession(f.content, f.lease, f.binding, "different-model").leafId).toBe("note");
  });

  it("allows resuming under a different model regardless of historical selections", async () => {
    const f = await fixture();
    const content = f.content + JSON.stringify({ type: "model_change", id: "current-model", parentId: "note", model: "skoob-selected/current-model" }) + "\n";
    expect(validateNativeSession(content, f.lease, f.binding, "current-model").leafId).toBe("current-model");
    expect(validateNativeSession(content, f.lease, f.binding, "fixture-model").leafId).toBe("current-model");
  });

  it("runs whole native SQL through the trusted broker, fences paths and seals exact PG bytes", async () => {
    const f = await fixture();
    const host = await createNativeSessionHost({ ...f, modelId: "fixture-model" }); hosts.push(host);
    const backup = f.binding.allowedPaths[1];
    await host.invoke({ op: "writeFull", path: backup, content: "春风又绿江南岸", mtimeMs: Date.now(), expectedSize: null });
    expect(await host.invoke({ op: "readSlices", path: backup, prefixBytes: 3, suffixBytes: 3 })).toEqual(["春", "岸"]);
    await host.invoke({ op: "append", path: backup, line: "。", mtimeMs: Date.now() });
    await host.invoke({ op: "move", src: backup, dst: f.binding.path, mtimeMs: Date.now() });
    expect(await host.invoke({ op: "readFull", path: f.binding.path })).toBe("春风又绿江南岸。");
    await expect(host.invoke({ op: "readFull", path: "/another-owner/session.jsonl" })).rejects.toThrow("SESSION_PATH_FORBIDDEN");
    await expect(host.invoke({ op: "checkpoint" })).rejects.toThrow();
    await host.invoke({ op: "writeFull", path: f.binding.path, content: f.content, mtimeMs: Date.now() });
    const checkpoint = await host.invoke({ op: "checkpoint" }) as { reference: string };
    expect(await host.invoke({ op: "checkpoint" })).toEqual(checkpoint);
    expect((await f.store.readCheckpoint(f.lease.ownerId, checkpoint.reference)).content).toBe(f.content);
    await host.validateReference(checkpoint.reference);
    await expect(host.validateReference("session-pg:other")).rejects.toThrow("SESSION_CHECKPOINT_REFERENCE_MISMATCH");
    await expect(host.invoke({ op: "append", path: f.binding.path, line: "late", mtimeMs: Date.now() })).rejects.toThrow("SESSION_ALREADY_CHECKPOINTED");
  });

  it("refuses checkpoint publication after a failed queued write", async () => {
    const f = await fixture();
    const host = await createNativeSessionHost({ ...f, modelId: "fixture-model" }); hosts.push(host);
    vi.spyOn(f.store, "withStorage").mockRejectedValueOnce(new Error("injected storage failure"));
    const seal = vi.spyOn(f.store, "checkpoint");
    await expect(host.invoke({ op: "writeFull", path: f.binding.path, content: f.content, mtimeMs: Date.now() })).rejects.toThrow("injected storage failure");
    await expect(host.invoke({ op: "checkpoint" })).rejects.toThrow("SESSION_STORAGE_WRITE_FAILED");
    expect(seal).not.toHaveBeenCalled();
  });
});
