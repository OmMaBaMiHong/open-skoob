import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOutlineCheckpoints } from "../creation-loop/outline-checkpoints.js";
import { __resetBookPersistence, getBookPersistence } from "../state/book-persistence.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const root = ".runtime/outline-v3-build";
const path = (key: string) => `${root}/${sha(key)}.json`;
const validate = (value: unknown): string => {
  if (typeof value !== "string" || !value) throw new Error("Invalid output");
  return value;
};
const generation = (output = "saved", tokens = 10) => ({ output, usage: { tokens, costUsd: tokens / 100 } });

function fixture() {
  // Actual read/write storage shared across newly constructed instances.
  const files = new Map<string, string>();
  const persistence = {
    readFile: vi.fn(async (bookId: string, file: string) => files.get(`${bookId}/${file}`) ?? null),
    putFile: vi.fn(async (bookId: string, file: string, content: string) => {
      files.set(`${bookId}/${file}`, content);
    }),
  };
  const options = { bookId: "book", buildKey: "build", model: "test", metadata: { prompt: "frozen" }, persistence };
  const create = () => createOutlineCheckpoints(options);
  const read = (file: string) => files.get(`book/${file}`)!;
  const write = (file: string, content: string) => files.set(`book/${file}`, content);
  return { files, persistence, options, create, read, write };
}

afterEach(__resetBookPersistence);

describe("outline checkpoints", () => {
  it("persists before returning and reuses stages after restart with canonical dependencies", async () => {
    const f = fixture();
    const first = await f.create();
    const generate = vi.fn(async () => generation());
    expect(await first.stage("spine", { a: 1, nested: { b: 2, c: 3 } }, validate, generate)).toEqual(generation());
    expect(JSON.parse(f.read(path("spine"))).output).toBe("saved");
    const restarted = await f.create();
    const validator = vi.fn(validate);
    expect(await restarted.stage("spine", { nested: { c: 3, b: 2 }, a: 1 }, validator, generate)).toEqual(generation());
    await restarted.stage("spine", { a: 1, nested: { b: 2, c: 3 } }, validator, generate);
    expect(validator).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(restarted.totalUsage()).toEqual(generation().usage);
  });

  it("freezes detached initial metadata and model across restarts", async () => {
    const f = fixture();
    const metadata = { prompt: { text: "original" }, units: ["a"] };
    const first = await createOutlineCheckpoints({ ...f.options, metadata });
    metadata.prompt.text = "changed";
    metadata.units.push("b");
    expect(first.metadata).toEqual({ prompt: { text: "original" }, units: ["a"] });
    expect(Object.isFrozen(first.metadata)).toBe(true);
    expect(Object.isFrozen(first.metadata.prompt)).toBe(true);
    expect(Object.isFrozen(first.metadata.units)).toBe(true);
    const restarted = await createOutlineCheckpoints({ ...f.options, model: "different", metadata: { prompt: "different" } });
    expect(restarted.metadata).toEqual(first.metadata);
    expect(restarted.model).toBe("test");
    expect(f.persistence.putFile).toHaveBeenCalledTimes(1);
  });

  it("loads metadata only for a missing manifest and bypasses a throwing loader on resume", async () => {
    const f = fixture();
    const initial = { prompt: "original", nested: { skill: "frozen" } };
    const loader = vi.fn(async () => initial);
    const first = await createOutlineCheckpoints({ ...f.options, metadata: loader });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(first.metadata.prompt).toBe("original");
    expect(Object.isFrozen(first.metadata.nested)).toBe(true);
    initial.nested.skill = "changed";
    const bytes = f.read(`${root}/manifest.json`);
    loader.mockRejectedValue(new Error("template no longer available"));
    const resumed = await createOutlineCheckpoints({ ...f.options, metadata: loader });
    expect(resumed.metadata).toEqual({ prompt: "original", nested: { skill: "frozen" } });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(f.read(`${root}/manifest.json`)).toBe(bytes);
    expect(f.persistence.putFile).toHaveBeenCalledTimes(1);
  });

  it("surfaces initial metadata loader failures without saving a manifest", async () => {
    const f = fixture();
    const loader = vi.fn(async () => { throw new Error("context unavailable"); });
    await expect(createOutlineCheckpoints({ ...f.options, metadata: loader })).rejects.toThrow("context unavailable");
    expect(loader).toHaveBeenCalledTimes(1);
    expect(f.persistence.putFile).not.toHaveBeenCalled();
  });

  it("does not persist metadata when aborted during its asynchronous loader", async () => {
    const f = fixture();
    const controller = new AbortController();
    await expect(createOutlineCheckpoints({
      ...f.options,
      signal: controller.signal,
      metadata: async () => { controller.abort(); return { prompt: "loaded" }; },
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(f.persistence.putFile).not.toHaveBeenCalled();
  });

  it("records the generating model per new stage while preserving cached stages and the initial manifest", async () => {
    const f = fixture();
    const first = await createOutlineCheckpoints({ ...f.options, model: "modelA" });
    await first.stage("stage1", null, validate, async () => generation("first"));
    const stage1Bytes = f.read(path("stage1"));
    const manifestBytes = f.read(`${root}/manifest.json`);
    expect(JSON.parse(stage1Bytes).model).toBe("modelA");

    const restarted = await createOutlineCheckpoints({ ...f.options, model: "modelB" });
    const cachedGenerate = vi.fn(async () => generation("unexpected"));
    await restarted.stage("stage1", null, validate, cachedGenerate);
    await restarted.stage("stage2", "first", validate, async () => generation("second"));

    expect(cachedGenerate).not.toHaveBeenCalled();
    expect(f.read(path("stage1"))).toBe(stage1Bytes);
    expect(JSON.parse(f.read(path("stage2"))).model).toBe("modelB");
    expect(f.read(`${root}/manifest.json`)).toBe(manifestBytes);
    expect(restarted.model).toBe("modelA");
    expect(f.persistence.putFile).toHaveBeenCalledTimes(5); // manifest, two immutable facts and two active heads
  });

  it("invalidates exactly changed dependencies and downstream content, preserving previous bytes", async () => {
    const f = fixture();
    const first = await f.create();
    const upstream = await first.stage("volume", "v1", validate, async () => generation("old"));
    await first.stage("detail", upstream.output, validate, async () => generation("old detail"));
    const sibling = vi.fn(async () => generation("sibling", 2));
    await first.stage("sibling", [], validate, sibling);
    const previous = f.read(path("volume"));
    const restarted = await f.create();
    const next = await restarted.stage("volume", "v2", validate, async () => generation("new", 3));
    const detail = vi.fn(async () => generation("new detail", 4));
    await restarted.stage("detail", next.output, validate, detail);
    await restarted.stage("sibling", [], validate, sibling);
    expect(detail).toHaveBeenCalledTimes(1);
    expect(sibling).toHaveBeenCalledTimes(1);
    expect([...f.files.values()]).toContain(previous);
    expect(restarted.totalUsage().tokens).toBe(9);
    expect(restarted.totalUsage().costUsd).toBeCloseTo(0.09);
  });

  it.each(["{broken", JSON.stringify({ version: 1, output: 42 }), ""])("repairs a corrupt unit without touching valid siblings: %s", async (corrupt) => {
    const f = fixture();
    const first = await f.create();
    const sibling = vi.fn(async () => generation("sibling"));
    await first.stage("sibling", null, validate, sibling);
    const siblingBytes = f.read(path("sibling"));
    f.write(path("broken"), corrupt);
    const restarted = await f.create();
    await restarted.stage("broken", null, validate, async () => generation("repaired"));
    await restarted.stage("sibling", null, validate, sibling);
    expect([...f.files.entries()].some(([name, bytes]) => name.includes("/history/") && bytes === corrupt)).toBe(true);
    expect(f.read(path("sibling"))).toBe(siblingBytes);
    expect(sibling).toHaveBeenCalledTimes(1);
  });

  it("validates cached heads and recovers the paid immutable output instead of calling the provider again", async () => {
    const f = fixture();
    const checkpoints = await f.create();
    await checkpoints.stage("unit", null, validate, async () => generation());
    const corrupt = JSON.stringify({ ...JSON.parse(f.read(path("unit"))), output: 42 });
    f.write(path("unit"), corrupt);
    const provider = vi.fn(async () => { throw new Error("provider must not be called"); });
    expect(await checkpoints.stage("unit", null, validate, provider)).toEqual(generation());
    expect(provider).not.toHaveBeenCalled();
    expect(checkpoints.totalUsage()).toEqual(generation().usage);
    expect(JSON.parse(f.read(path("unit"))).output).toBe("saved");
  });

  it("rejects unvalidated output and invalid usage without writing a success", async () => {
    const f = fixture();
    const checkpoints = await f.create();
    await expect(checkpoints.stage("bad", null, validate, async () => generation(""))).rejects.toThrow("Invalid output");
    await expect(checkpoints.stage("bad", null, validate, async () => generation("ok", -1))).rejects.toThrow("usage.tokens");
    expect(f.persistence.putFile).toHaveBeenCalledTimes(3); // manifest plus rejected raw response facts
    expect(f.read(path("bad"))).toBeUndefined();
    expect(checkpoints.totalUsage()).toEqual({ tokens: 0, costUsd: 0 });
  });

  it("surfaces storage failure and generates again instead of returning unpersisted memory", async () => {
    const f = fixture();
    const checkpoints = await f.create();
    const generate = vi.fn(async () => generation());
    f.persistence.putFile.mockRejectedValueOnce(new Error("disk full"));
    await expect(checkpoints.stage("unit", null, validate, generate)).rejects.toThrow("disk full");
    expect(f.read(path("unit"))).toBeUndefined();
    expect(checkpoints.totalUsage()).toEqual({ tokens: 0, costUsd: 0 });
    await checkpoints.stage("unit", null, validate, generate);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(checkpoints.totalUsage()).toEqual(generation().usage);
  });

  it("does not expose success or usage while a stage write is pending", async () => {
    const f = fixture();
    const checkpoints = await f.create();
    let finishWrite!: () => void;
    let writing!: () => void;
    const started = new Promise<void>((resolve) => { writing = resolve; });
    const blocked = new Promise<void>((resolve) => { finishWrite = resolve; });
    f.persistence.putFile.mockImplementationOnce(async (bookId, file, content) => {
      writing();
      await blocked;
      f.files.set(`${bookId}/${file}`, content);
    });
    let returned = false;
    const stage = checkpoints.stage("unit", null, validate, async () => generation()).then(() => { returned = true; });
    await started;
    expect(returned).toBe(false);
    expect(checkpoints.totalUsage()).toEqual({ tokens: 0, costUsd: 0 });
    finishWrite();
    await stage;
    expect(f.read(path("unit"))).toBeDefined();
    expect(checkpoints.totalUsage()).toEqual(generation().usage);
  });

  it("cannot mask changed dependencies with a permissive validator; unchanged output keeps downstream reusable", async () => {
    const f = fixture();
    const checkpoints = await f.create();
    await checkpoints.stage("unit", "old dependency", validate, async () => generation());
    const downstream = vi.fn(async () => generation("detail", 2));
    await checkpoints.stage("detail", "saved", validate, downstream);
    const validateAnything = vi.fn(() => "saved");
    const generate = vi.fn(async () => generation());
    await checkpoints.stage("unit", "new dependency", validateAnything, generate);
    expect(generate).toHaveBeenCalledTimes(1);
    await checkpoints.stage("detail", "saved", validate, downstream);
    expect(downstream).toHaveBeenCalledTimes(1);
    expect(checkpoints.totalUsage().tokens).toBe(12);
  });

  it("repairs malformed saved usage and rejects output corrupted by serialization", async () => {
    const f = fixture();
    const checkpoints = await f.create();
    await checkpoints.stage("unit", null, validate, async () => generation());
    f.write(path("unit"), JSON.stringify({ ...JSON.parse(f.read(path("unit"))), usage: null }));
    const generate = vi.fn(async () => generation("fixed"));
    await checkpoints.stage("unit", null, validate, generate);
    expect(generate).not.toHaveBeenCalled();
    const finiteNumber = (value: unknown): number => {
      if (typeof value !== "number") throw new Error("Expected number");
      return value;
    };
    await expect(checkpoints.stage("bad serialization", null, finiteNumber, async () => ({ output: Infinity, usage: generation().usage }))).rejects.toThrow("Expected number");
    expect(f.read(path("bad serialization"))).toBeUndefined();
  });

  it("surfaces manifest and read failures without generation or overwrite", async () => {
    const f = fixture();
    f.persistence.putFile.mockRejectedValueOnce(new Error("manifest write"));
    await expect(f.create()).rejects.toThrow("manifest write");
    const checkpoints = await f.create();
    f.persistence.readFile.mockRejectedValueOnce(new Error("storage offline"));
    const generate = vi.fn(async () => generation());
    await expect(checkpoints.stage("unit", null, validate, generate)).rejects.toThrow("storage offline");
    expect(generate).not.toHaveBeenCalled();
    f.write(`${root}/manifest.json`, "{broken");
    await expect(f.create()).rejects.toThrow();
    expect(f.read(`${root}/manifest.json`)).toBe("{broken");
  });

  it("does not overwrite a corrupt unit if preserving its original fails", async () => {
    const f = fixture();
    const checkpoints = await f.create();
    f.write(path("unit"), "bad bytes");
    f.persistence.putFile.mockRejectedValueOnce(new Error("archive failed"));
    const generate = vi.fn(async () => generation());
    await expect(checkpoints.stage("unit", null, validate, generate)).rejects.toThrow("archive failed");
    expect(f.read(path("unit"))).toBe("bad bytes");
    expect(generate).not.toHaveBeenCalled();
  });

  it("prevents stages after abort but saves an already successful response", async () => {
    const f = fixture();
    const controller = new AbortController();
    const checkpoints = await createOutlineCheckpoints({ ...f.options, signal: controller.signal });
    await expect(checkpoints.stage("completed", null, validate, async () => {
      controller.abort();
      return generation();
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(f.read(path("completed"))).toBeUndefined();
    expect((await checkpoints.readFacts(`stage-result:completed:${sha("null")}`)).at(-1)).toEqual(generation());
    const generate = vi.fn(async () => generation());
    await expect(checkpoints.stage("next", null, validate, generate)).rejects.toMatchObject({ name: "AbortError" });
    expect(generate).not.toHaveBeenCalled();
    const restarted = await f.create();
    await restarted.stage("completed", null, validate, generate);
    expect(generate).not.toHaveBeenCalled();
  });

  it("checks abort after asynchronous reads and before construction writes", async () => {
    const f = fixture();
    const controller = new AbortController();
    const checkpoints = await createOutlineCheckpoints({ ...f.options, signal: controller.signal });
    f.persistence.readFile.mockImplementationOnce(async () => { controller.abort(); return null; });
    const generate = vi.fn(async () => generation());
    await expect(checkpoints.stage("next", null, validate, generate)).rejects.toMatchObject({ name: "AbortError" });
    expect(generate).not.toHaveBeenCalled();
    f.persistence.putFile.mockClear();
    await expect(createOutlineCheckpoints({ ...f.options, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(f.persistence.putFile).not.toHaveBeenCalled();
  });

  it("serializes overlapping calls for the same key and deduplicates unpriced usage", async () => {
    const f = fixture();
    const checkpoints = await f.create();
    const generate = vi.fn(async () => ({ output: "saved", usage: { tokens: 5, costUsd: 0, costStatus: "unpriced" as const, unpricedCostReasons: ["test model"] } }));
    await Promise.all([
      checkpoints.stage("unit", null, validate, generate),
      checkpoints.stage("unit", null, validate, generate),
    ]);
    await checkpoints.stage("second", null, validate, generate);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(checkpoints.totalUsage()).toEqual({ tokens: 10, costUsd: 0, costStatus: "unpriced", unpricedCostReasons: ["test model"] });
  });

  it("does not retry fatal provider errors or persist raw dependencies and errors", async () => {
    const f = fixture();
    const checkpoints = await f.create();
    const generate = vi.fn(async () => { throw new Error("api-key-secret"); });
    await expect(checkpoints.stage("unit", { secret: "dependency-secret" }, validate, generate)).rejects.toThrow("api-key-secret");
    expect(generate).toHaveBeenCalledTimes(1);
    await checkpoints.stage("unit", { secret: "dependency-secret" }, validate, async () => generation());
    expect([...f.files.values()].join("\n")).not.toMatch(/api-key-secret|dependency-secret/);
  });

  it("uses getBookPersistence by default and isolates book, build and hashed stage keys", async () => {
    const options = { bookId: "book", buildKey: "build", model: "test", metadata: {} };
    const checkpoints = await createOutlineCheckpoints(options);
    const generate = vi.fn(async () => generation());
    await checkpoints.stage("../unsafe/unit", null, validate, generate);
    expect(await getBookPersistence().readFile("book", path("../unsafe/unit"))).not.toBeNull();
    for (const other of [{ ...options, bookId: "other" }, { ...options, buildKey: "other" }]) {
      const instance = await createOutlineCheckpoints(other);
      await instance.stage("../unsafe/unit", null, validate, generate);
    }
    expect(generate).toHaveBeenCalledTimes(3);
    await expect(createOutlineCheckpoints({ ...options, buildKey: "../../escape" })).rejects.toThrow("buildKey");
  });
});
