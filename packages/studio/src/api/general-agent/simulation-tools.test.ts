import { expect, it, vi } from "vitest";
import type { GeneralRunLease } from "@skoob/core/db";
import { createGeneralSimulationCapability } from "./simulation-tools.js";
import { executionModel } from "../execution-model.js";

const lease = { id: "simulation-run", ownerId: "owner" } as GeneralRunLease;
const input = { bookId: "book", direction: "推演冲突演化", rounds: 2 };
const model = { service: "saved-custom-provider", model: "selected-model" };

it("passes the existing simulation inputs and cancellation signal, returning actual results", async () => {
  const authorize = vi.fn(async () => undefined), simulate = vi.fn(async () => {
    expect(executionModel(lease.ownerId)).toEqual(model);
    expect(executionModel("another-owner")).toBeUndefined();
    return "真实推演摘要";
  });
  const capability = createGeneralSimulationCapability(lease, model, { authorize, simulate });
  const signal = new AbortController().signal;
  await capability.preflight!(input);
  const receipt = await capability.tool.execute("call", input, signal);
  expect(authorize).toHaveBeenCalledWith("owner", "book");
  expect(simulate).toHaveBeenCalledWith({ ...input, signal, runId: expect.stringContaining("agent-sim-") });
  expect(receipt.details).toMatchObject({ status: "completed", bookId: "book", summary: "真实推演摘要" });
  expect(executionModel(lease.ownerId)).toBeUndefined();
  await capability.tool.execute("call", input, signal);
  expect(simulate.mock.calls[1]).toEqual(simulate.mock.calls[0]);
});

it("refuses inaccessible books or missing rights before invoking the engine", async () => {
  const simulate = vi.fn(async () => "unused");
  const capability = createGeneralSimulationCapability(lease, model, { authorize: async () => { throw new Error("BOOK_NOT_FOUND"); }, simulate });
  await expect(capability.preflight!(input)).rejects.toThrow("BOOK_NOT_FOUND");
  await expect(capability.tool.execute("call", input)).rejects.toThrow("BOOK_NOT_FOUND");
  expect(simulate).not.toHaveBeenCalled();
});

it("honors cancellation and refuses empty or failed simulation results", async () => {
  const simulate = vi.fn(async () => "");
  const capability = createGeneralSimulationCapability(lease, model, { authorize: async () => undefined, simulate });
  await expect(capability.tool.execute("call", input, AbortSignal.abort())).rejects.toThrow();
  expect(simulate).not.toHaveBeenCalled();
  await expect(capability.tool.execute("call", input)).rejects.toThrow("SIMULATION_RESULT_UNAVAILABLE");
  simulate.mockRejectedValueOnce(new Error("SIMULATION_FAILED"));
  await expect(capability.tool.execute("call", input)).rejects.toThrow("SIMULATION_FAILED");
});
