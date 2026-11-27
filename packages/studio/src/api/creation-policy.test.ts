import { describe, expect, it, vi } from "vitest";
import { resolveCreationStrategy, guardSimulationTools, isSimulationMutation } from "./creation-policy.js";
describe("creation policy", () => {
  it("honors the user and never promotes an unspecified mode", () => {
    expect(resolveCreationStrategy("fast", "simulate")).toBe("fast");
    expect(resolveCreationStrategy(undefined, "simulate")).toBe("simulate");
    expect(resolveCreationStrategy(undefined, undefined)).toBe("fast");
    expect(resolveCreationStrategy("invalid", undefined)).toBe("fast");
  });
  it("does not expose simulation tools in fast mode", () => {
    const tools = [{ name: "novel_simulate" }, { name: "query_book_graph" }, { name: "novel_pipeline_confirm" }] as never;
    expect(guardSimulationTools(tools, "fast", vi.fn()).map(t => t.name)).toEqual(["query_book_graph", "novel_pipeline_confirm"]);
  });
  it("checks membership before a simulation tool executes", async () => {
    const execute = vi.fn();
    const authorize = vi.fn(async () => { throw new Error("MEMBER_REQUIRED"); });
    const tools = [{ name: "novel_simulate", execute }] as never;
    const [guarded] = guardSimulationTools(tools, "simulate", authorize);
    await expect(guarded!.execute("id", {}, undefined, undefined)).rejects.toThrow("MEMBER_REQUIRED");
    expect(execute).not.toHaveBeenCalled();
    authorize.mockResolvedValueOnce(undefined);
    await guarded!.execute("id", {}, undefined, undefined);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("gates execution but allows history and stopping", () => {
    expect(isSimulationMutation("/api/v1/books/b/creation-loop/resume", "POST")).toBe(true);
    expect(isSimulationMutation("/api/v1/creation-loops/w/advance", "POST")).toBe(true);
    expect(isSimulationMutation("/api/v1/books/b/creation-loops", "POST")).toBe(true);
    expect(isSimulationMutation("/api/v1/tianmo/seeds/s/create-book", "POST")).toBe(true);
    expect(isSimulationMutation("/api/v1/books/b/creation-loop/pause", "POST")).toBe(false);
    expect(isSimulationMutation("/api/v1/books/b/theater/sessions", "GET")).toBe(false);
    expect(isSimulationMutation("/api/v1/agent/jobs", "POST")).toBe(false);
  });
});
