import { afterEach, describe, expect, it, vi } from "vitest";
import {
  setCostRecorder,
  withCostContext,
  recordCostAttempt,
  captureGatewayRequestId,
  type CostResult,
} from "../llm/cost-context.js";
const usage = { promptTokens: 10, completionTokens: 3, totalTokens: 13 };
afterEach(() => setCostRecorder(undefined));
describe("cost accounting context", () => {
  it("preserves validated partial usage when a physical stream fails", async () => {
    const finish = vi.fn(async (_id: string, _result: CostResult) => {});
    setCostRecorder({ start: vi.fn(async () => {}), gateway: vi.fn(async () => {}), finish });
    const partial = { ...usage, cacheReadTokens: 2, cacheWriteTokens: 1,
      cost: { status: "priced", inputUsd: 0.1, outputUsd: 0.2, cacheReadUsd: 0.01, cacheWriteUsd: 0.02, totalUsd: 0.33 } };
    const failure = Object.assign(new Error("stream interrupted"), { usage: partial });
    await expect(withCostContext({ runId: "run" }, () => recordCostAttempt(
      { logicalCallId: "physical", model: "m", service: "custom" },
      async () => { throw failure; },
    ))).rejects.toBe(failure);
    expect(finish).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ status: "failed", usage: partial }));
  });
  it.each([
    { ...usage, promptTokens: -1 },
    { ...usage, totalTokens: Number.NaN },
    { ...usage, cacheReadTokens: Number.POSITIVE_INFINITY },
    { ...usage, completionTokens: "3" },
    { totalTokens: 13 },
  ])("does not persist malformed failure usage %j", async (invalid) => {
    const finish = vi.fn(async (_id: string, _result: CostResult) => {});
    setCostRecorder({ start: vi.fn(async () => {}), gateway: vi.fn(async () => {}), finish });
    await expect(withCostContext({ runId: "run" }, () => recordCostAttempt(
      { logicalCallId: "physical", model: "m", service: "custom" },
      async () => { throw Object.assign(new Error("stream interrupted"), { usage: invalid }); },
    ))).rejects.toThrow("stream interrupted");
    expect(finish.mock.calls[0]?.[1]).not.toHaveProperty("usage");
  });
  it("isolates concurrent books and creates a distinct physical attempt for each retry", async () => {
    const start = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    setCostRecorder({ start, finish, gateway: vi.fn(async () => {}) });
    await Promise.all(
      ["book-a", "book-b"].map((runId) =>
        withCostContext({ runId, stage: "chaptering" }, async () => {
          await recordCostAttempt(
            {
              logicalCallId: runId,
              model: "deepseek-flash",
              service: "custom",
            },
            async () => ({ usage }),
          );
          await recordCostAttempt(
            {
              logicalCallId: runId,
              model: "deepseek-flash",
              service: "custom",
            },
            async () => ({ usage }),
          );
        }),
      ),
    );
    expect(new Set(start.mock.calls.map(([r]) => r.id)).size).toBe(4);
    expect(start.mock.calls.filter(([r]) => r.runId === "book-a")).toHaveLength(
      2,
    );
    expect(finish).toHaveBeenCalledTimes(4);
  });
  it("captures the gateway assigned id even when transport later fails", async () => {
    const gateway = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    setCostRecorder({ start: vi.fn(async () => {}), gateway, finish });
    await expect(
      withCostContext({ runId: "run", stage: "extracting" }, () =>
        recordCostAttempt(
          { logicalCallId: "logical", model: "m", service: "custom" },
          async () => {
            await captureGatewayRequestId(
              new Headers({ "X-Client-Request-ID": "server-id" }),
            );
            throw new Error("private response must not be logged");
          },
        ),
      ),
    ).rejects.toThrow("private response");
    expect(gateway).toHaveBeenCalledWith(
      expect.any(String),
      "client:server-id",
    );
    expect(finish.mock.calls[0][1]).toMatchObject({ status: "failed" });
    expect(JSON.stringify(finish.mock.calls)).not.toContain("private response");
  });
  it("never retries or discards a successful model response when finishing the ledger fails", async () => {
    setCostRecorder({
      start: vi.fn(async () => {}),
      gateway: vi.fn(async () => {}),
      finish: vi.fn(async () => {
        throw new Error("db 503");
      }),
    });
    const model = vi.fn(async () => ({ usage, content: "kept" }));
    const result = await withCostContext(
      { runId: "run", stage: "profiling" },
      () =>
        recordCostAttempt(
          { logicalCallId: "l", model: "m", service: "s" },
          model,
        ),
    );
    expect(result.content).toBe("kept");
    expect(model).toHaveBeenCalledTimes(1);
  });
  it("fails before spending tokens if the initial ledger write fails and leaves unscoped calls alone", async () => {
    const start = vi.fn(async () => {
      throw new Error("503 db secret");
    });
    setCostRecorder({ start, gateway: vi.fn(), finish: vi.fn() });
    const model = vi.fn(async () => ({ usage }));
    await expect(
      withCostContext({ runId: "r" }, () =>
        recordCostAttempt(
          { logicalCallId: "l", model: "m", service: "s" },
          model,
        ),
      ),
    ).rejects.toThrow("COST_LEDGER_UNAVAILABLE");
    expect(model).not.toHaveBeenCalled();
    await recordCostAttempt(
      { logicalCallId: "l", model: "m", service: "s" },
      model,
    );
    expect(model).toHaveBeenCalledTimes(1);
  });
});
