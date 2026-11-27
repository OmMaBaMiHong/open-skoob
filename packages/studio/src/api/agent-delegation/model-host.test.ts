import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validate as isUuid } from "uuid";
import { setCostRecorder, withCostContext } from "../../../../core/src/llm/cost-context.js";
import { setLlmCallSink, withLlmCallScope } from "../../../../core/src/llm/call-log.js";



const binding = { taskId: "task", attempt: 2, service: "custom", model: "selected-model", baseUrl: "https://gateway.test/v1" };
const nativeUsage = { input: 10, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 16 };
const result = { usage: nativeUsage, stopReason: "stop", gatewayRequestId: "gateway-1" };
const owner = new AsyncLocalStorage<string>();

function ledger() {
  const start = vi.fn(async (_attempt: unknown) => {});
  const finish = vi.fn(async (_id: string, _result: unknown) => {});
  const gateway = vi.fn(async (_id: string, _requestId: string) => {});
  setCostRecorder({ start, finish, gateway });
  return { start, finish, gateway };
}

async function factory() {
  return (await import("../../../../core/src/agent/runtime/model-host.js")).createNativeModelHost;
}

afterEach(() => {
  setCostRecorder(undefined);
  setLlmCallSink(undefined);
});

describe("native model host accounting", () => {
  it("denies a substituted model without creating an attempt", async () => {
    const create = await factory();
    const sink = ledger();
    const host = create({ ...binding, costContext: { runId: "run" } });
    await expect(host.beforeCall("request", "fallback")).rejects.toThrow("MODEL_BINDING_MISMATCH");
    expect(sink.start).not.toHaveBeenCalled();
    await host.close();
  });

  it("grants only after durable financial start and denies a failed start", async () => {
    const create = await factory();
    const sink = ledger();
    let release!: () => void;
    sink.start.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const host = create({ ...binding, costContext: { runId: "run" } });
    let granted = false;
    const authorization = host.beforeCall("request", binding.model).then(() => { granted = true; });
    await Promise.resolve();
    expect(sink.start).toHaveBeenCalledTimes(1);
    expect(granted).toBe(false);
    release();
    await authorization;
    await host.finishCall("request", result);
    sink.start.mockRejectedValueOnce(new Error("database down"));
    await expect(host.beforeCall("denied", binding.model)).rejects.toThrow("COST_LEDGER_UNAVAILABLE");
    expect(sink.finish).toHaveBeenCalledTimes(1);
    await host.close();
  });

  it("reserves before financial start, coalesces duplicate authorization, and settles the larger validated token total", async () => {
    const create = await factory();
    const sink = ledger();
    const order: string[] = [];
    sink.start.mockImplementation(async () => { order.push("financial-start"); });
    const budget = {
      reserve: vi.fn(async () => { order.push("budget-reserve"); }),
      settle: vi.fn(async (_logicalCallId: string, outcome: unknown) => { order.push(`budget-${(outcome as { status: string }).status}`); }),
      assertActive: vi.fn(async () => { order.push("budget-check"); }),
    };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });

    await Promise.all([host.beforeCall("request", binding.model), host.beforeCall("request", binding.model)]);
    await host.finishCall("request", { ...result, usage: { ...nativeUsage, totalTokens: 11 } });

    expect(order).toEqual(["budget-reserve", "financial-start", "budget-check", "budget-settled"]);
    expect(budget.reserve).toHaveBeenCalledTimes(1);
    expect(budget.reserve.mock.calls[0][0]).toBe((sink.start.mock.calls[0]![0] as { logicalCallId: string }).logicalCallId);
    expect(budget.settle).toHaveBeenCalledWith(budget.reserve.mock.calls[0][0], { status: "settled", actualTokens: 16 });
    await host.close();
  });

  it("keeps a late provider result after stop in financial accounting and logs while leaving its budget uncertain", async () => {
    const create = await factory();
    const sink = ledger();
    const logs = vi.fn();
    setLlmCallSink(logs);
    const budget = { reserve: vi.fn(async () => {}), settle: vi.fn(async () => {}), assertActive: vi.fn(async () => {}) };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });
    await host.beforeCall("late-result", binding.model);

    host.markDispatched("late-result");
    host.stopAccepting();
    await host.finishCall("late-result", result);

    expect(sink.finish).toHaveBeenCalledTimes(1);
    expect(sink.finish.mock.calls[0]![1]).toMatchObject({
      status: "succeeded",
      usage: { promptTokens: 10, completionTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, totalTokens: 16 },
    });
    expect(logs).toHaveBeenCalledTimes(1);
    expect(logs.mock.calls[0]![0]).toMatchObject({ status: "succeeded", usage: { totalTokens: 16 } });
    expect(budget.settle).toHaveBeenCalledWith(expect.any(String), { status: "uncertain" });
    await host.close();
  });

  it("releases a granted call explicitly cancelled before dispatch without a physical usage log", async () => {
    const create = await factory();
    const sink = ledger();
    const logs = vi.fn();
    setLlmCallSink(logs);
    const budget = { reserve: vi.fn(async () => {}), settle: vi.fn(async () => {}), assertActive: vi.fn(async () => {}) };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });
    await host.beforeCall("not-dispatched", binding.model);

    await host.cancelUnsent("not-dispatched");

    expect(sink.finish).toHaveBeenCalledTimes(1);
    expect(sink.finish.mock.calls[0]![1]).toMatchObject({ status: "failed" });
    expect((sink.finish.mock.calls[0]![1] as { usage?: unknown }).usage).toBeUndefined();
    expect(logs).not.toHaveBeenCalled();
    expect(budget.settle).toHaveBeenCalledWith(expect.any(String), { status: "released" });
    await expect(host.finishCall("not-dispatched", result)).rejects.toThrow("MODEL_REQUEST_NOT_DISPATCHED");
    await host.close();
  });

  it.each([
    ["zero usage", { ...result, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } }],
    ["fractional usage", { ...result, usage: { input: 1.5, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1.5 } }],
    ["unsafe summed usage", { ...result, usage: { input: Number.MAX_SAFE_INTEGER, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: Number.MAX_SAFE_INTEGER } }],
    ["provider error", { ...result, stopReason: "error" }],
    ["aborted provider call", { ...result, stopReason: "aborted" }],
  ] as const)("keeps %s allocation uncertain", async (_label, outcome) => {
    const create = await factory();
    ledger();
    const budget = { reserve: vi.fn(async () => {}), settle: vi.fn(async () => {}), assertActive: vi.fn(async () => {}) };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });
    await host.beforeCall("request", binding.model);
    await host.finishCall("request", outcome);
    expect(budget.settle).toHaveBeenCalledWith(expect.any(String), { status: "uncertain" });
    await host.close();
  });

  it("does not start financial accounting when the budget reservation is denied", async () => {
    const create = await factory();
    const sink = ledger();
    const budget = { reserve: vi.fn(async () => { throw new Error("budget denied"); }), settle: vi.fn(), assertActive: vi.fn() };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });
    await expect(host.beforeCall("denied", binding.model)).rejects.toThrow("budget denied");
    expect(sink.start).not.toHaveBeenCalled();
    expect(sink.finish).not.toHaveBeenCalled();
    expect(budget.settle).not.toHaveBeenCalled();
    await host.close();
  });

  it("releases its budget reservation when financial start is rejected", async () => {
    const create = await factory();
    const sink = ledger();
    sink.start.mockRejectedValueOnce(new Error("database down"));
    const budget = { reserve: vi.fn(async () => {}), settle: vi.fn(async () => {}), assertActive: vi.fn(async () => {}) };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });
    await expect(host.beforeCall("denied", binding.model)).rejects.toThrow("COST_LEDGER_UNAVAILABLE");
    expect(budget.settle).toHaveBeenCalledWith(expect.any(String), { status: "released" });
    expect(sink.finish).not.toHaveBeenCalled();
    await host.close();
  });

  it("releases a late reservation when the host closes while reserve is pending", async () => {
    const create = await factory();
    const sink = ledger();
    let release!: () => void;
    const budget = {
      reserve: vi.fn(() => new Promise<void>(resolve => { release = resolve; })),
      settle: vi.fn(async () => {}),
      assertActive: vi.fn(async () => {}),
    };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });
    const authorization = host.beforeCall("queued", binding.model);
    const denied = expect(authorization).rejects.toThrow("MODEL_HOST_CLOSED");
    await vi.waitFor(() => expect(budget.reserve).toHaveBeenCalledTimes(1));
    const closing = host.close();
    release();
    await Promise.all([denied, closing]);
    expect(sink.start).not.toHaveBeenCalled();
    expect(sink.finish).not.toHaveBeenCalled();
    expect(budget.settle).toHaveBeenCalledWith(expect.any(String), { status: "released" });
  });

  it("releases when budget activity is revoked during financial start", async () => {
    const create = await factory();
    const sink = ledger();
    let release!: () => void;
    sink.start.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const budget = {
      reserve: vi.fn(async () => {}), settle: vi.fn(async () => {}),
      assertActive: vi.fn(async () => { throw new Error("budget revoked"); }),
    };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });
    const authorization = host.beforeCall("queued", binding.model);
    const denied = expect(authorization).rejects.toThrow("budget revoked");
    await vi.waitFor(() => expect(sink.start).toHaveBeenCalledTimes(1));
    release();
    await denied;
    expect(budget.assertActive).toHaveBeenCalledTimes(1);
    expect(budget.settle).toHaveBeenCalledWith(expect.any(String), { status: "released" });
    expect(sink.finish.mock.calls[0]![1]).toMatchObject({ status: "failed" });
    await host.close();
  });

  it("rejects finish and drains all calls when budget settlement storage fails", async () => {
    const create = await factory();
    const sink = ledger();
    let secondSettled = false;
    let firstId: string | undefined;
    const budget = {
      reserve: vi.fn(async (logicalCallId: string) => { if (!firstId) firstId = logicalCallId; }),
      settle: vi.fn(async (logicalCallId: string) => {
        if (logicalCallId === firstId) throw new Error("budget settlement unavailable");
        secondSettled = true;
      }),
      assertActive: vi.fn(async () => {}),
    };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });
    await Promise.all([host.beforeCall("first", binding.model), host.beforeCall("second", binding.model)]);
    const first = host.finishCall("first", result);
    const second = host.finishCall("second", result);
    await expect(first).rejects.toThrow("budget settlement unavailable");
    await second;
    expect(secondSettled).toBe(true);
    expect(sink.finish).toHaveBeenCalledTimes(2);
    expect(sink.finish.mock.calls.map(([, value]) => value)).toEqual([
      expect.objectContaining({ status: "succeeded", usage: expect.objectContaining({ totalTokens: 16 }) }),
      expect.objectContaining({ status: "succeeded", usage: expect.objectContaining({ totalTokens: 16 }) }),
    ]);
    await expect(host.close()).rejects.toThrow("budget settlement unavailable");
  });

  it("records replayed success once under the original owner, workflow, cost scope and gateway", async () => {
    const create = await factory();
    const sink = ledger();
    const records: unknown[] = [];
    setLlmCallSink((record) => { records.push({ ...record, owner: owner.getStore() }); });
    const host = owner.run("owner-a", () => withLlmCallScope({ workflowId: "workflow", node: "chapter.writer" }, () =>
      withCostContext({ runId: "run", stage: "extracting", substep: "entities" }, () => create(binding))));
    await owner.run("unrelated", () => Promise.all([
      host.beforeCall("request", binding.model), host.beforeCall("request", binding.model),
    ]));
    await Promise.all([host.finishCall("request", result), host.finishCall("request", result)]);
    await host.close();
    expect(sink.start).toHaveBeenCalledTimes(1);
    expect(sink.start.mock.calls[0][0]).toMatchObject({ runId: "run", stage: "extracting", substep: "entities", model: binding.model });
    expect(sink.finish).toHaveBeenCalledTimes(1);
    expect(sink.finish.mock.calls[0][1]).toMatchObject({ status: "succeeded", usage: { promptTokens: 10, completionTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, totalTokens: 16 } });
    expect(sink.gateway).toHaveBeenCalledWith((sink.start.mock.calls[0][0] as { id: string }).id, "client:gateway-1");
    expect(records).toEqual([expect.objectContaining({ owner: "owner-a", workflowId: "workflow", node: "chapter.writer", gatewayRequestId: "client:gateway-1", status: "succeeded" })]);
  });

  it("redacts a failed physical request and keeps its partial usage separate from the successful retry", async () => {
    const create = await factory();
    const sink = ledger();
    const logs = vi.fn();
    setLlmCallSink(logs);
    const host = create({ ...binding, costContext: { runId: "run" } });
    const credentialCanary = "sk-model-host-credential-canary";
    const promptCanary = "PRIVATE_MODEL_HOST_PROMPT_CANARY";
    await host.beforeCall("first", binding.model);
    await host.finishCall("first", { ...result, stopReason: "error", error: `stream failed Authorization: Bearer ${credentialCanary}; prompt=${promptCanary}` });
    await host.beforeCall("retry", binding.model);
    await host.finishCall("retry", result);
    expect(sink.start).toHaveBeenCalledTimes(2);
    expect(sink.finish).toHaveBeenCalledTimes(2);
    expect(sink.finish.mock.calls.map(([, value]) => value)).toEqual([
      expect.objectContaining({ status: "failed", usage: expect.objectContaining({ promptTokens: 10, completionTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, totalTokens: 16 }) }),
      expect.objectContaining({ status: "succeeded", usage: expect.objectContaining({ totalTokens: 16 }) }),
    ]);
    expect(logs).toHaveBeenCalledTimes(2);
    expect(logs.mock.calls[0][0]).toMatchObject({ status: "failed", usage: { totalTokens: 16 }, error: "StreamingCallError" });
    expect(logs.mock.calls[1][0]).toMatchObject({ status: "succeeded", usage: { totalTokens: 16 } });
    expect(new Set(logs.mock.calls.map(([record]) => record.callId)).size).toBe(2);
    const observation = JSON.stringify(logs.mock.calls);
    expect(observation).not.toContain(credentialCanary);
    expect(observation).not.toContain(promptCanary);
    expect(observation).not.toContain("stream failed");
    await host.close();
  });

  it("uses stable UUIDs for the same task attempt and request, with distinct IDs for retries", async () => {
    const create = await factory();
    const sink = ledger();
    const ids: string[] = [];
    for (const [attempt, requestId] of [[2, "request"], [2, "request"], [2, "retry"], [3, "request"]] as const) {
      const host = create({ ...binding, attempt, costContext: { runId: "run" } });
      await Promise.all([host.beforeCall(requestId, binding.model), host.beforeCall(requestId, binding.model)]);
      await host.finishCall(requestId, result);
      await host.close();
      ids.push((sink.start.mock.calls.at(-1)![0] as { logicalCallId: string }).logicalCallId);
    }
    expect(sink.start).toHaveBeenCalledTimes(4); // Duplicate delivery within each host starts once.
    expect(ids.every(isUuid)).toBe(true);
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(3);
  });

  it("closes unresolved requests as failed and refuses further grants", async () => {
    const create = await factory();
    const sink = ledger();
    const host = create({ ...binding, costContext: { runId: "run" } });
    await host.beforeCall("pending", binding.model);
    await host.close("cancelled");
    await host.close();
    await host.finishCall("pending", result);
    expect(sink.finish).toHaveBeenCalledTimes(1);
    expect(sink.finish.mock.calls[0][1]).toMatchObject({ status: "failed" });
    await expect(host.beforeCall("new", binding.model)).rejects.toThrow("MODEL_HOST_CLOSED");
  });

  it("rejects results without an authorized request and fails aborted streams without an error string", async () => {
    const create = await factory();
    const sink = ledger();
    const host = create({ ...binding, costContext: { runId: "run" } });
    await expect(host.finishCall("unknown", result)).rejects.toThrow("MODEL_REQUEST_UNKNOWN");
    await host.beforeCall("abort", binding.model);
    await host.finishCall("abort", { ...result, stopReason: "aborted" });
    expect(sink.finish.mock.calls[0][1]).toMatchObject({ status: "failed" });
    await host.close();
  });

  it("never grants a queued financial start after cancellation", async () => {
    const create = await factory();
    const sink = ledger();
    let release!: () => void;
    sink.start.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const budget = { reserve: vi.fn(async () => {}), settle: vi.fn(async () => {}), assertActive: vi.fn(async () => {}) };
    const host = create({ ...binding, costContext: { runId: "run" }, budget });
    const beforeCall = host.beforeCall("queued", binding.model);
    const authorization = expect(beforeCall).rejects.toThrow("MODEL_HOST_CLOSED");
    await vi.waitFor(() => expect(sink.start).toHaveBeenCalledTimes(1));
    await expect(host.finishCall("queued", result)).rejects.toThrow("MODEL_REQUEST_NOT_AUTHORIZED");
    host.stopAccepting();
    await expect(host.beforeCall("after-stop", binding.model)).rejects.toThrow("MODEL_HOST_CLOSED");
    const closing = host.close();
    release();
    await Promise.all([authorization, closing]);
    expect(sink.finish).toHaveBeenCalledTimes(1);
    expect(sink.finish.mock.calls[0][1]).toMatchObject({ status: "failed" });
    expect(budget.assertActive).toHaveBeenCalledTimes(1);
    expect(budget.settle).toHaveBeenCalledWith(expect.any(String), { status: "released" });
  });

  it("keeps concurrent gateway IDs attached to their own financial attempts", async () => {
    const create = await factory();
    const sink = ledger();
    const host = create({ ...binding, costContext: { runId: "run" } });
    await Promise.all([host.beforeCall("a", binding.model), host.beforeCall("b", binding.model)]);
    await Promise.all([
      host.finishCall("b", { ...result, gatewayRequestId: "gateway-b" }),
      host.finishCall("a", { ...result, gatewayRequestId: "gateway-a" }),
    ]);
    expect(sink.gateway).toHaveBeenCalledWith((sink.start.mock.calls[0]![0] as { id: string }).id, "client:gateway-a");
    expect(sink.gateway).toHaveBeenCalledWith((sink.start.mock.calls[1]![0] as { id: string }).id, "client:gateway-b");
    await host.close();
  });
});
