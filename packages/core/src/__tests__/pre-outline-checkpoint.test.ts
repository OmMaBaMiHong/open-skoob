import { afterEach, describe, expect, it, vi } from "vitest";
import { createFoundationHandlers, type CreationFoundationPort } from "../creation-loop/foundation-adapter.js";
import type { CreationLoopStepExecution } from "../creation-loop/service.js";
import { registerSimulationHooks, unregisterSimulationHooks } from "../creation-loop/simulation-hooks-registry.js";
import { SimulationDisabledError } from "../creation-loop/simulation-hooks.js";
import { __resetBookPersistence, getBookPersistence } from "../state/book-persistence.js";

const bookId = "pre-outline-checkpoint-test";
const generated = { output: { volumeMap: "First volume", pendingHooks: "Missing letter" }, usage: { tokens: 10, costUsd: 0 } };

function fixture() {
  const generateOutline = vi.fn<CreationFoundationPort["generateOutline"]>().mockResolvedValue(generated);
  const port: CreationFoundationPort = {
    generateOutline,
    generateWorldview: vi.fn(),
    generateTitleSynopsis: vi.fn(),
    generateCharacters: vi.fn(),
    deriveCharacterCards: vi.fn(),
  };
  const write = vi.fn(async () => ({ id: "outline", workflowId: "workflow", stepId: "outline", kind: "outline", key: "outline.json", sha256: "test", schemaVersion: 1, size: 1 }));
  const execution: CreationLoopStepExecution = {
    input: { bookId, platform: "qidian", language: "zh", inspiration: "Lost city", genreId: "mystery", targetChapters: 30, chapterWordCount: 2000, strategy: "simulate" },
    confirmedOutputs: { worldview: { storyFrame: "Lost city", bookRules: "Memories cannot return" }, title_synopsis: { title: "Missing", synopsis: "Find the letter" } },
    context: { workflowId: "workflow", stepId: "outline", attempt: 1, signal: new AbortController().signal, recordUsage: vi.fn(), artifacts: { write, verify: vi.fn(async () => true) } },
  };
  // A fresh handler on every call shares only the actual BookPersistence storage.
  const run = (overrides: Partial<CreationLoopStepExecution> = {}) => createFoundationHandlers(port).outline({ ...execution, ...overrides });
  return { generateOutline, execution, run, write };
}

afterEach(() => {
  unregisterSimulationHooks(bookId);
  __resetBookPersistence();
  vi.restoreAllMocks();
});

describe("pre-outline simulation checkpoint", () => {
  it.each(["  Durable simulation summary  ", "", "   "])("resumes after generation failure without a registered hook, including empty success: %j", async (summary) => {
    const f = fixture();
    const simulate = vi.fn(async () => summary);
    registerSimulationHooks(bookId, { preOutlineSimulation: simulate });
    f.generateOutline.mockRejectedValueOnce(new Error("outline provider failed"));
    await expect(f.run()).rejects.toThrow("outline provider failed");
    const persistence = getBookPersistence();
    const files = await persistence.listFiles(bookId);
    expect(files).toHaveLength(2);
    expect(files.every(file => file.startsWith(".runtime/outline-v3-pre-outline-"))).toBe(true);
    const saved = await Promise.all(files.map(file => persistence.readFile(bookId, file)));
    const stage = saved.map(content => JSON.parse(content!)).find(value => value.key);
    expect(stage.output).toBe(summary);

    unregisterSimulationHooks(bookId);
    await expect(f.run({
      input: { ...f.execution.input, model: "new-model", outlineSimulationContext: "mutable summary", tianyan_context: "updated trajectory" },
      context: { ...f.execution.context, attempt: 2, requestId: "resume", signal: new AbortController().signal },
    })).resolves.toMatchObject({ output: generated.output });
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(f.generateOutline).toHaveBeenCalledTimes(2);
    if (summary.trim()) expect(f.generateOutline.mock.calls[1]![0].input.outlineSimulationContext).toBe(summary.trim());
    expect(await Promise.all(files.map(file => persistence.readFile(bookId, file)))).toEqual(saved);
  });

  it("ignores a failing replacement hook once success is cached", async () => {
    const f = fixture();
    registerSimulationHooks(bookId, { preOutlineSimulation: vi.fn(async () => "saved") });
    await f.run();
    const failing = vi.fn(async () => { throw new Error("simulation unavailable"); });
    registerSimulationHooks(bookId, { preOutlineSimulation: failing });
    await f.run();
    expect(failing).not.toHaveBeenCalled();
    expect(f.generateOutline.mock.calls[1]![0].input.outlineSimulationContext).toBe("saved");
  });

  it("generates from confirmed inputs when no simulation hook is available", async () => {
    const f = fixture();
    await expect(f.run()).resolves.toMatchObject({ output: generated.output });
    expect(f.generateOutline).toHaveBeenCalledOnce();
  });

  it("passes a simulation failure as context and reuses that checkpoint on resume", async () => {
    const f = fixture();
    const simulate = vi.fn<() => Promise<string>>().mockRejectedValue(new Error("503 unavailable"));
    registerSimulationHooks(bookId, { preOutlineSimulation: simulate });
    await expect(f.run()).resolves.toMatchObject({ output: generated.output });
    expect(f.generateOutline.mock.calls[0]![0].input.outlineSimulationContext).toContain("预演本次未完成");
    await f.run();
    expect(simulate).toHaveBeenCalledOnce();
    expect(f.generateOutline).toHaveBeenCalledTimes(2);
  });

  it("propagates cancellation during simulation without generating an outline", async () => {
    const f = fixture();
    const controller = new AbortController();
    registerSimulationHooks(bookId, { preOutlineSimulation: async () => { controller.abort(); throw controller.signal.reason; } });
    await expect(f.run({ context: { ...f.execution.context, signal: controller.signal } })).rejects.toMatchObject({ name: "AbortError" });
    expect(f.generateOutline).not.toHaveBeenCalled();
  });

  it("freezes a disabled skip until a new outline generation revision", async () => {
    const f = fixture();
    const simulate = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new SimulationDisabledError("disabled")).mockResolvedValue("enabled again");
    registerSimulationHooks(bookId, { preOutlineSimulation: simulate });
    await f.run();
    expect(f.generateOutline.mock.calls[0]![0].input.outlineSimulationContext).toBeUndefined();
    const persistence = getBookPersistence();
    const files = await persistence.listFiles(bookId);
    expect(files).toHaveLength(2);
    const saved = await Promise.all(files.map(file => persistence.readFile(bookId, file)));
    expect(saved.map(content => JSON.parse(content!)).find(value => value.key).output).toBe("");
    await f.run();
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(f.generateOutline.mock.calls[1]![0].input.outlineSimulationContext).toBeUndefined();
    expect(await Promise.all(files.map(file => persistence.readFile(bookId, file)))).toEqual(saved);
    await f.run({ input: { ...f.execution.input, outlineGenerationRevision: "enabled-revision" } });
    expect(simulate).toHaveBeenCalledTimes(2);
    expect(f.generateOutline.mock.calls[2]![0].input.outlineSimulationContext).toBe("enabled again");
  });

  it("invalidates success on semantic changes, revision or review feedback", async () => {
    const f = fixture();
    const simulate = vi.fn(async () => "summary");
    registerSimulationHooks(bookId, { preOutlineSimulation: simulate });
    await f.run();
    await f.run({ input: { ...f.execution.input, inspiration: "Different story" } });
    await f.run({ input: { ...f.execution.input, outlineGenerationRevision: "revision-2" } });
    await f.run({ reviewFeedback: "Change the ending" });
    expect(simulate).toHaveBeenCalledTimes(4);
  });

  it("does not proceed to outline generation if the successful simulation cannot be saved", async () => {
    const f = fixture();
    const persistence = getBookPersistence();
    const originalPut = persistence.putFile.bind(persistence);
    const put = vi.spyOn(persistence, "putFile").mockImplementation(async (id, path, content) => {
      if (!path.endsWith("manifest.json")) throw new Error("checkpoint unavailable");
      await originalPut(id, path, content);
    });
    const simulate = vi.fn(async () => "summary");
    registerSimulationHooks(bookId, { preOutlineSimulation: simulate });
    await expect(f.run()).rejects.toThrow("checkpoint unavailable");
    expect(f.generateOutline).not.toHaveBeenCalled();
    put.mockRestore();
    await f.run();
    expect(simulate).toHaveBeenCalledTimes(2);
  });

  it("bypasses simulation and checkpoint writes for fast strategy", async () => {
    const f = fixture();
    const simulate = vi.fn(async () => "summary");
    registerSimulationHooks(bookId, { preOutlineSimulation: simulate });
    await f.run({ input: { ...f.execution.input, strategy: "fast" } });
    expect(simulate).not.toHaveBeenCalled();
    expect(await getBookPersistence().listFiles(bookId)).toEqual([]);
  });

  it("aborts before simulation or outline generation", async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    const simulate = vi.fn(async () => "summary");
    registerSimulationHooks(bookId, { preOutlineSimulation: simulate });
    await expect(f.run({ context: { ...f.execution.context, signal: controller.signal } })).rejects.toMatchObject({ name: "AbortError" });
    expect(simulate).not.toHaveBeenCalled();
    expect(f.generateOutline).not.toHaveBeenCalled();
  });
});
