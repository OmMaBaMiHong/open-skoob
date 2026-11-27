import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSubtaskStore, AgentBudgetStore, requirePool, subtaskDigest, type AgentSubtaskLease } from "@skoob/core/db";
import type { DelegatedTaskResult, DelegatedTaskSpec, SkoobNativeTaskReceipt, NativeSubtaskRequest } from "@skoob/core";
import type { NativeTaskInvocation } from "./task-executor.js";
import { DelegationService, type DelegatedTaskHost } from "./service.js";
import { nativeModelBindingId } from "./context.js";
import * as sessionHost from "./session-host.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const usage = { input: 20, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 24 };
const completed: SkoobNativeTaskReceipt = { status: "completed", output: "核对完成", finishReason: "stop", usage };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skoob-delegation-test-")); dirs.push(root);
  const store = new AgentSubtaskStore(requirePool()); const ownerId = randomUUID();
  const host: DelegatedTaskHost = { ownerId, service: "selected", apiKey: "private-test-key",
    model: { id: "selected-model", api: "openai-completions", baseUrl: "https://example.invalid/v1", contextWindow: 32000, maxTokens: 4096 },
    tools: [{ name: "skoob_read_evidence", description: "读取指定原文", parameters: { type: "object", properties: {}, additionalProperties: false } }],
    assertActive: vi.fn(async () => undefined), invoke: vi.fn(async () => ({ content: [{ type: "text", text: "原文" }] })),
  };
  const spec: DelegatedTaskSpec = { taskId: randomUUID(), parent: { kind: "book-chat", sessionId: randomUUID(), messageId: "message", stepKey: "review" },
    purpose: "research", instruction: "比较原文", systemPrompt: "仅报告证据", inputDigest: subtaskDigest("input"),
    modelBindingId: nativeModelBindingId(host.service, host.model), outputContract: "research-v1", budgetRef: "parent",
    context: { id: randomUUID(), ownerId, audience: { kind: "author" }, constraints: [], evidence: [], allowedToolNames: host.tools.map(tool => tool.name) } };
  return { root, store, ownerId, host, spec };
}

describe("Skoob delegation parent integration", () => {
  it("keeps a new epoch cancellable when the previous epoch settles after its replacement launched", async () => {
    const f = await fixture();
    const service = new DelegationService(f.store, f.root);
    const internals = service as unknown as {
      runLease(lease: AgentSubtaskLease, host: DelegatedTaskHost, controller: AbortController): Promise<void>;
      launchLease(lease: AgentSubtaskLease, host: DelegatedTaskHost): unknown;
      active: Map<string, { done: Promise<void>; controller: AbortController }>;
    };
    const releases: Array<() => void> = [];
    const runner = vi.spyOn(internals, "runLease").mockImplementation(() => new Promise<void>(resolve => releases.push(resolve)));
    await f.store.create(f.ownerId, f.spec);
    const lease = (await f.store.claim(f.ownerId, f.spec.taskId, "worker"))!;
    internals.launchLease(lease, f.host);
    const previous = internals.active.get(lease.id)!;
    internals.launchLease({ ...lease, epoch: lease.epoch + 1 }, f.host);
    const current = internals.active.get(lease.id)!;
    releases[0]!(); await previous.done;
    expect(internals.active.get(lease.id)).toBe(current);
    const cancelled = service.cancel(f.ownerId, lease.id, "停止当前续跑");
    await vi.waitFor(() => expect(current.controller.signal.aborted).toBe(true));
    releases[1]!(); await cancelled; await current.done;
    expect(internals.active.has(lease.id)).toBe(false);
    runner.mockRestore();
  });

  it("dispatches descendants through the existing service with shared budget, protected input and replayed receipts", async () => {
    const f = await fixture(); f.host.context = "完整的原创作约束";
    const seen: NativeTaskInvocation[] = [];
    const execute = vi.fn(async (input: NativeTaskInvocation) => {
      seen.push(input);
      expect(input.request.context).toContain(f.host.context!);
      const call = randomUUID(); await input.budget!.reserve(call);
      await input.budget!.settle(call, { status: "settled", actualTokens: 24 });
      if (input.request.subtaskBinding!.depth < 2) {
        const request: NativeSubtaskRequest = { callId: "native-call", id: "child", index: 0, task: "继续核对", agentName: "skoob-task" };
        const first = await input.subtask!.invoke(request, input.signal);
        expect(first.status).toBe("completed");
        expect(await input.subtask!.invoke(request, input.signal)).toMatchObject({ taskId: first.taskId, receiptDigest: first.receiptDigest });
      }
      return completed;
    });
    const service = new DelegationService(f.store, f.root, execute);
    expect((await service.bind(f.host).run(f.spec, new AbortController().signal)).status).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(3);
    const tasks = await Promise.all(seen.map(input => f.store.read(f.ownerId, input.request.taskId)));
    expect(tasks.map(task => task.depth)).toEqual([0, 1, 2]);
    expect(seen.map(input => input.request.maxRuntimeMs)).toEqual([20 * 60_000, 20 * 60_000, 20 * 60_000]);
    expect(new Set(tasks.map(task => task.rootBudgetId)).size).toBe(1);
    expect(new Set(seen.map(input => input.request.sessionBinding!.id)).size).toBe(3);
    expect((await new AgentBudgetStore(requirePool()).read(f.ownerId, tasks[0]!.rootBudgetId!)).requestsUsed).toBe(3);
    // No parent native checkpoint was produced by this injected test executor, so no child ACK is fabricated.
    expect(tasks.every(task => task.deliveryStage === "validated")).toBe(true);
  });

  it.each(["completed", "uncertain", "failed"] as const)("preserves a %s parent receipt when a descendant is uncertain without rerunning", async status => {
    const f = await fixture();
    const execute = vi.fn(async (input: NativeTaskInvocation) => {
      if (input.request.subtaskBinding!.depth === 0) {
        const child = await input.subtask!.invoke({ callId: "native-call", id: "child", index: 0, task: "核对", agentName: "skoob-task" }, input.signal);
        expect(child.status).toBe("uncertain");
        return { ...completed, status };
      }
      return { ...completed, status: "uncertain" as const, error: "checkpoint unavailable" };
    });
    const service = new DelegationService(f.store, f.root, execute);
    const expected = status === "completed" ? "uncertain" : status;
    expect((await service.bind(f.host).run(f.spec, new AbortController().signal)).status).toBe(expected);
    expect(await new DelegationService(f.store, f.root, execute).result(f.ownerId, f.spec.taskId)).toMatchObject({
      status: expected, result: { status: expected, value: "核对完成", usage: [usage] },
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("rejects native child model/isolation changes before creating a PG descendant", async () => {
    const f = await fixture();
    const execute = vi.fn(async (input: NativeTaskInvocation) => {
      const request: NativeSubtaskRequest = { callId: "native-call", id: "child", index: 0, task: "核对", agentName: "skoob-task" };
      await expect(input.subtask!.invoke({ ...request, modelOverride: "other/model" }, input.signal)).rejects.toThrow("SUBTASK_CHILD_CAPABILITY_DENIED");
      await expect(input.subtask!.invoke({ ...request, isolated: true }, input.signal)).rejects.toThrow("SUBTASK_CHILD_CAPABILITY_DENIED");
      await expect(input.subtask!.invoke({ kind: "continue", callId: "wake", taskId: "child", message: "继续", modelOverride: "other/model" }, input.signal))
        .rejects.toThrow("SUBTASK_CHILD_CAPABILITY_DENIED");
      return completed;
    });
    await new DelegationService(f.store, f.root, execute).bind(f.host).run(f.spec, new AbortController().signal);
    expect((await requirePool().query("SELECT slug FROM agent_subtasks WHERE owner_id=$1", [f.ownerId])).rows).toHaveLength(1);
  });

  it("does not promote a stale completed host file after expiry cancels its uncertain child", async () => {
    const f = await fixture();
    const execute = vi.fn(async (input: NativeTaskInvocation) => {
      if (input.request.subtaskBinding!.depth === 0) {
        await input.subtask!.invoke({ callId: "native-call", id: "child", index: 0, task: "核对", agentName: "skoob-task" }, input.signal);
        return completed;
      }
      return { ...completed, status: "uncertain" as const };
    });
    const complete = f.store.complete.bind(f.store);
    const interruption = vi.spyOn(f.store, "complete").mockImplementation(async (lease, result) => {
      if (lease.id === f.spec.taskId) throw new Error("process lost after local receipt");
      return complete(lease, result);
    });
    try {
      await expect(new DelegationService(f.store, f.root, execute).bind(f.host).run(f.spec, new AbortController().signal)).rejects.toThrow("SUBTASK_ALREADY_RUNNING");
    } finally { interruption.mockRestore(); }
    const directory = join(f.root, "agent-subtasks", subtaskDigest([f.ownerId, f.spec.taskId]), "1");
    expect(JSON.parse(await readFile(join(directory, "host-receipt.json"), "utf8")).result.status).toBe("completed");
    await requirePool().query("UPDATE agent_subtasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE slug=$1", [f.spec.taskId]);
    expect(await new DelegationService(f.store, f.root, execute).result(f.ownerId, f.spec.taskId)).toMatchObject({
      status: "partial", result: { finishReason: "recovered_requires_child_validation", value: "核对完成", usage: [usage] },
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("cancels a waiting parent and its running native child without losing the child's paid partial output", async () => {
    const f = await fixture(); const controller = new AbortController();
    const execute = vi.fn(async (input: NativeTaskInvocation) => {
      if (input.request.subtaskBinding!.depth === 0) {
        await input.subtask!.invoke({ callId: "native-call", id: "child", index: 0, task: "核对", agentName: "skoob-task" }, input.signal);
      } else {
        await new Promise<void>(resolve => {
          input.signal.addEventListener("abort", () => resolve(), { once: true }); controller.abort();
        });
      }
      return completed;
    });
    const service = new DelegationService(f.store, f.root, execute);
    expect((await service.bind(f.host).run(f.spec, controller.signal)).status).toBe("cancelled");
    const rows = (await requirePool().query("SELECT status,depth,result FROM agent_subtasks WHERE owner_id=$1 ORDER BY depth", [f.ownerId])).rows;
    expect(rows).toHaveLength(2); expect(rows.every(row => row.status === "cancelled")).toBe(true);
    expect(rows[1]!.result).toMatchObject({ value: "核对完成", usage: [usage] });
  });

  it("does not start native execution when cancellation arrives during session initialization", async () => {
    const f = await fixture(); const controller = new AbortController();
    const original = sessionHost.createNativeSessionHost;
    const initialize = vi.spyOn(sessionHost, "createNativeSessionHost").mockImplementation(async options => {
      const host = await original(options);
      controller.abort();
      return host;
    });
    const execute = vi.fn(async () => completed);
    try {
      const service = new DelegationService(f.store, f.root, execute);
      expect((await service.bind(f.host).run(f.spec, controller.signal)).status).toBe("cancelled");
      expect(execute).not.toHaveBeenCalled();
      const bindings = await requirePool().query("SELECT released_at FROM agent_memory_session_bindings WHERE task_id=$1", [f.spec.taskId]);
      expect(bindings.rows).toEqual([{ released_at: expect.any(Date) }]);
    } finally { initialize.mockRestore(); }
  });

  it("waits for durable cancellation before reading a locally finished task", async () => {
    const f = await fixture(); const controller = new AbortController();
    let releaseCancellation!: () => void; let finishedLocally!: () => void;
    const cancellationGate = new Promise<void>(resolve => { releaseCancellation = resolve; });
    const localCompletion = new Promise<void>(resolve => { finishedLocally = resolve; });
    const originalCancel = f.store.cancelSubtree.bind(f.store);
    const cancel = vi.spyOn(f.store, "cancelSubtree").mockImplementation(async (...args) => {
      await cancellationGate;
      return originalCancel(...args);
    });
    const originalComplete = f.store.complete.bind(f.store);
    const complete = vi.spyOn(f.store, "complete").mockImplementation(async (...args) => {
      try { return await originalComplete(...args); }
      finally { finishedLocally(); }
    });
    const originalInitialize = sessionHost.createNativeSessionHost;
    const initialize = vi.spyOn(sessionHost, "createNativeSessionHost").mockImplementation(async options => {
      const host = await originalInitialize(options);
      controller.abort();
      return host;
    });
    const execute = vi.fn(async () => completed);
    const service = new DelegationService(f.store, f.root, execute);
    const readResult = vi.spyOn(service, "result");
    const outcome = service.bind(f.host).run(f.spec, controller.signal)
      .then(receipt => ({ receipt }), error => ({ error }));
    try {
      await localCompletion;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(readResult).not.toHaveBeenCalled();
      releaseCancellation();
      expect(await outcome).toMatchObject({ receipt: { status: "cancelled" } });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      releaseCancellation(); await outcome;
      readResult.mockRestore(); initialize.mockRestore(); complete.mockRestore(); cancel.mockRestore();
    }
  });

  it("keeps sibling work authorized when a completed task receives a late task-scoped cancel", async () => {
    const f = await fixture(); const service = new DelegationService(f.store, f.root, async () => completed);
    await service.bind(f.host).run(f.spec, new AbortController().signal);
    const sibling = structuredClone(f.spec); sibling.taskId = randomUUID();
    if (sibling.parent.kind === "book-chat") sibling.parent.stepKey = "sibling";
    const runSibling = new DelegationService(f.store, f.root, async input => {
      await service.cancel(f.ownerId, f.spec.taskId, "late cancel");
      await input.budget!.assertActive();
      const id = randomUUID(); await input.budget!.reserve(id);
      await input.budget!.settle(id, { status: "settled", actualTokens: 24 });
      return completed;
    });
    expect((await runSibling.bind(f.host).run(sibling, new AbortController().signal)).status).toBe("completed");
    expect((await f.store.read(f.ownerId, f.spec.taskId)).status).toBe("completed");
  });

  it("passes a persisted complete context packet and shared budget into existing execution", async () => {
    const f = await fixture(); f.host.context = "原作者约束：不要改人物身份";
    f.spec.context.constraints = ["不改稿"];
    const execute = vi.fn(async input => {
      const saved = await f.store.read(f.ownerId, input.request.taskId);
      expect(saved.contextPacket?.protectedInput.content).toBe(f.host.context);
      expect(input.request.context).toContain(f.host.context!);
      expect(input.request.systemPrompt).toContain("不改稿");
      expect(input.request.contextPacket).toEqual(saved.contextPacket);
      expect(input.budget).toBeDefined();
      const call = randomUUID(); await input.budget.reserve(call); await input.budget.assertActive();
      await input.budget.settle(call, { status: "settled", actualTokens: 24 });
      return completed;
    });
    const service = new DelegationService(f.store, f.root, execute);
    await service.bind(f.host).run(f.spec, new AbortController().signal);
    const first = await f.store.read(f.ownerId, f.spec.taskId);
    const sibling = structuredClone(f.spec); sibling.taskId = randomUUID();
    if (sibling.parent.kind === "book-chat") sibling.parent.stepKey = "second";
    await service.bind(f.host).run(sibling, new AbortController().signal);
    expect((await f.store.read(f.ownerId, sibling.taskId)).rootBudgetId).toBe(first.rootBudgetId);
    await expect(service.bind({ ...f.host, context: "被替换的约束" }).run(f.spec, new AbortController().signal)).rejects.toThrow("SUBTASK_CONTEXT_CONFLICT");
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("rejects new requests and tools after a shared root is cancelled", async () => {
    const f = await fixture(); let denied = false;
    const execute = vi.fn(async input => {
      const saved = await f.store.read(f.ownerId, f.spec.taskId);
      await new AgentBudgetStore(requirePool()).cancel(f.ownerId, saved.rootBudgetId!);
      await expect(input.budget.reserve(randomUUID())).rejects.toThrow();
      await expect(input.invoke("later", "skoob_read_evidence", {}, input.signal)).rejects.toThrow();
      denied = true; return completed;
    });
    await new DelegationService(f.store, f.root, execute).bind(f.host).run(f.spec, new AbortController().signal);
    expect(denied).toBe(true); expect(f.host.invoke).not.toHaveBeenCalled();
  });

  it("persists results before returning and reuses them after host restart without another model call", async () => {
    const f = await fixture(); const execute = vi.fn(async () => completed);
    const service = new DelegationService(f.store, f.root, execute);
    const receipt = await service.bind(f.host).run(f.spec, new AbortController().signal);
    expect(receipt.status).toBe("completed");
    expect((await f.store.read(f.ownerId, f.spec.taskId)).deliveryStage).toBe("validated");
    const restarted = new DelegationService(new AgentSubtaskStore(requirePool()), f.root, execute);
    expect(await restarted.bind(f.host).run(f.spec, new AbortController().signal)).toEqual(receipt);
    expect(execute).toHaveBeenCalledTimes(1);
    await f.store.consumed(f.ownerId, f.spec.taskId, f.spec.inputDigest, "original-message-receipt");
    expect((await f.store.read(f.ownerId, f.spec.taskId)).deliveryStage).toBe("consumed");
  });

  it("records the parent link before any execution and replays stored tool receipts", async () => {
    const f = await fixture(); const linked = vi.fn(async () => undefined); f.host.beforeStart = linked;
    const execute = vi.fn(async input => {
      expect(linked).toHaveBeenCalledOnce();
      const first = await input.invoke("call-1", "skoob_read_evidence", {}, input.signal);
      expect(await input.invoke("call-1", "skoob_read_evidence", {}, input.signal)).toEqual(first);
      await expect(input.invoke("call-2", "bash", {}, input.signal)).rejects.toThrow("SUBTASK_TOOL_FORBIDDEN");
      return completed;
    });
    await new DelegationService(f.store, f.root, execute).bind(f.host).run(f.spec, new AbortController().signal);
    expect(f.host.invoke).toHaveBeenCalledOnce();
  });

  it("recovers a validated receipt after a database-write interruption without paying for a rerun", async () => {
    const f = await fixture(); const execute = vi.fn(async () => completed);
    vi.spyOn(f.store, "complete").mockRejectedValueOnce(new Error("connection lost after native output"));
    const service = new DelegationService(f.store, f.root, execute);
    await expect(service.bind(f.host).run(f.spec, new AbortController().signal)).rejects.toThrow("SUBTASK_ALREADY_RUNNING");
    await requirePool().query("UPDATE agent_subtasks SET lease_expires_at=now()-interval '1 second' WHERE slug=$1", [f.spec.taskId]);
    const restarted = new DelegationService(new AgentSubtaskStore(requirePool()), f.root, execute);
    expect((await restarted.bind(f.host).run(f.spec, new AbortController().signal)).status).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await f.store.read(f.ownerId, f.spec.taskId)).result?.value).toBe("核对完成");
  });

  it("starts with a changed model binding but still rejects foreign owner scopes", async () => {
    const f = await fixture(); const execute = vi.fn(async () => completed); const service = new DelegationService(f.store, f.root, execute);
    await expect(service.bind(f.host).start({ ...f.spec, modelBindingId: "other-model" })).resolves.toMatchObject({ taskId: f.spec.taskId });
    await expect(service.bind({ ...f.host, ownerId: "other-owner" }).start(f.spec)).rejects.toThrow("SUBTASK_SCOPE_UNSUPPORTED");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  });

  it("retains partial output and usage when parent cancellation races a late success", async () => {
    const f = await fixture(); const controller = new AbortController();
    const execute = vi.fn(async input => {
      await new Promise<void>(resolve => { input.signal.addEventListener("abort", () => resolve(), { once: true }); controller.abort(); });
      return completed;
    });
    const service = new DelegationService(f.store, f.root, execute);
    const receipt = await service.bind(f.host).run(f.spec, controller.signal);
    expect(receipt.status).toBe("cancelled");
    expect((await f.store.read(f.ownerId, f.spec.taskId)).result).toMatchObject({ value: "核对完成", usage: [usage] });
  });

  it.each(["host", "native"] as const)("recovers the %s receipt after cancellation persistence fails without reviving or rerunning the task", async source => {
    const f = await fixture(); const controller = new AbortController();
    const execute = vi.fn(async input => {
      await new Promise<void>(resolve => { input.signal.addEventListener("abort", () => resolve(), { once: true }); controller.abort(); });
      return completed;
    });
    vi.spyOn(f.store, "preserveCancelled").mockRejectedValueOnce(new Error("database unavailable after cancellation"));
    const service = new DelegationService(f.store, f.root, execute);
    await expect(service.bind(f.host).run(f.spec, controller.signal)).rejects.toThrow("SUBTASK_ALREADY_RUNNING");
    const directory = join(f.root, "agent-subtasks", subtaskDigest([f.ownerId, f.spec.taskId]), "1");
    expect(JSON.parse(await readFile(join(directory, "host-receipt.json"), "utf8")).result.value).toBe("核对完成");
    if (source === "native") {
      await rm(join(directory, "host-receipt.json"));
      await writeFile(join(directory, "validated-result.json"), JSON.stringify({ protocolVersion: 1, taskId: f.spec.taskId,
        attempt: 1, inputDigest: f.spec.inputDigest, result: completed }));
    }
    await requirePool().query("UPDATE agent_subtasks SET lease_expires_at=now()-interval '1 second' WHERE slug=$1", [f.spec.taskId]);
    const restarted = new DelegationService(new AgentSubtaskStore(requirePool()), f.root, execute);
    const recovered = await restarted.result(f.ownerId, f.spec.taskId);
    expect(recovered).toMatchObject({ status: "cancelled", cancelRequested: true, deliveryStage: "received",
      result: { status: "cancelled", value: "核对完成", usage: [usage] } });
    expect((await restarted.bind(f.host).run(f.spec, new AbortController().signal)).status).toBe("cancelled");
    expect(execute).toHaveBeenCalledTimes(1);
    await expect(f.store.consumed(f.ownerId, f.spec.taskId, f.spec.inputDigest, "parent")).rejects.toThrow("SUBTASK_CONSUMPTION_CONFLICT");
    expect(await f.store.recover(f.ownerId, f.spec.taskId, 1, f.spec.inputDigest,
      { status: "completed", finishReason: "stop", value: "replacement", usage: [] })).toBe(false);
    expect((await restarted.result(f.ownerId, f.spec.taskId)).result?.value).toBe("核对完成");
  });

  it("checks receipt identity before restoring a cancelled placeholder and keeps the cancellation authoritative", async () => {
    const f = await fixture(); await f.store.create(f.ownerId, f.spec);
    const lease = (await f.store.claim(f.ownerId, f.spec.taskId, "lost-worker"))!;
    await requirePool().query("UPDATE agent_subtasks SET lease_expires_at=now()-interval '1 second' WHERE slug=$1", [f.spec.taskId]);
    await f.store.reconcileExpired(); await f.store.cancel(f.ownerId, f.spec.taskId, "stopped after restart");
    const directory = join(f.root, "agent-subtasks", subtaskDigest([f.ownerId, f.spec.taskId]), String(lease.attempt));
    await mkdir(directory, { recursive: true });
    const savedResult: DelegatedTaskResult = { status: "completed", finishReason: "stop", value: "已付费交稿", usage: [usage] };
    const envelope = { ownerId: f.ownerId, taskId: f.spec.taskId, attempt: lease.attempt, inputDigest: f.spec.inputDigest, result: savedResult };
    await writeFile(join(directory, "host-receipt.json"), JSON.stringify({ ...envelope, inputDigest: "0".repeat(64) }));
    const execute = vi.fn(async () => completed); const restarted = new DelegationService(f.store, f.root, execute);
    expect((await restarted.result(f.ownerId, f.spec.taskId)).result?.value).toBeNull();
    expect(await f.store.recover(f.ownerId, f.spec.taskId, lease.attempt + 1, f.spec.inputDigest, savedResult)).toBe(false);
    await writeFile(join(directory, "host-receipt.json"), JSON.stringify(envelope));
    expect(await restarted.result(f.ownerId, f.spec.taskId)).toMatchObject({ status: "cancelled", deliveryStage: "received",
      result: { status: "cancelled", value: "已付费交稿", usage: [usage] } });
    expect(execute).not.toHaveBeenCalled();
  });

  it("never reports completed when the host rejects evidence", async () => {
    const f = await fixture(); f.host.validateResult = () => { throw new Error("UNKNOWN_EVIDENCE"); };
    const service = new DelegationService(f.store, f.root, async () => completed);
    const receipt = await service.bind(f.host).run(f.spec, new AbortController().signal);
    expect(receipt.status).toBe("partial");
    expect((await f.store.read(f.ownerId, f.spec.taskId)).result).toMatchObject({ value: "核对完成", usage: [usage], finishReason: "host_validation_failed" });
  });
});
