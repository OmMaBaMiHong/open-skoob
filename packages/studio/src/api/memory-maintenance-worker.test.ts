import { describe, expect, it, vi } from "vitest";
import type { AgentMemoryStore, MemoryJobLease } from "@skoob/core/db";
import type { TianwangMemoryRetrieval } from "@skoob/tianwang";
import { MemoryMaintenanceWorker } from "./memory-maintenance-worker.js";

function fixture(kind: MemoryJobLease["kind"] = "memory_accepted") {
  const lease = { id: "job", scope: { ownerId: "owner", domain: "book", domainId: "book", branchKey: "main" },
    worker: "worker", epoch: 1, kind, targetKey: "fact", revisionId: "revision" } as MemoryJobLease;
  const projection = { collectionKey: "scope", revisionId: "revision", contentHash: "hash", compilerVersion: "v1",
    digest: "digest", chunks: [{ id: "chunk", title: "fact", text: "accepted fact", chunkIndex: 0 }] };
  const work = { collectionKey: "scope", current: true, invalidateRevisionIds: kind === "scope_purged" ? [] : ["old"],
    ...(kind === "memory_accepted" ? { projection } : {}) };
  const store = {
    claimNextIndexJob: vi.fn(async () => lease), renewIndexJob: vi.fn(async () => lease),
    prepareIndexJob: vi.fn(async () => work), finishIndexJob: vi.fn(async () => "applied" as const), failJob: vi.fn(async () => {}),
  };
  const index = {
    upsert: vi.fn(async () => ({ digest: "digest", chunkIds: ["chunk"] })),
    invalidate: vi.fn(async () => {}), purge: vi.fn(async () => {}), search: vi.fn(async () => []),
  } satisfies TianwangMemoryRetrieval;
  const errors = vi.fn();
  const worker = new MemoryMaintenanceWorker(store as unknown as AgentMemoryStore, index, errors);
  return { worker, store, index, errors, lease, work };
}

describe("persistent memory index worker", () => {
  it("publishes only the actual external receipt after invalidation and lease checks", async () => {
    const f = fixture();
    expect(await f.worker.tick()).toBe(true);
    expect(f.index.invalidate).toHaveBeenCalledWith("scope", ["old"]);
    expect(f.index.upsert).toHaveBeenCalledWith(f.work.projection);
    expect(f.store.finishIndexJob).toHaveBeenCalledWith(f.lease, f.work, {
      projection: { digest: "digest", chunkIds: ["chunk"] }, invalidatedRevisionIds: ["old"], purged: false,
    });
    expect(f.store.renewIndexJob).toHaveBeenCalledTimes(4);
    expect(f.store.failJob).not.toHaveBeenCalled();
    await f.worker.stop();
  });

  it("retries external failures without recording provider secrets or successful indexing", async () => {
    const f = fixture();
    f.index.upsert.mockRejectedValueOnce(new Error("provider token=secret; private body"));
    await f.worker.tick();
    expect(f.store.finishIndexJob).not.toHaveBeenCalled();
    expect(f.store.failJob).toHaveBeenCalledWith(f.lease, "MEMORY_INDEX_ATTEMPT_FAILED", expect.any(Date));
    expect(String(f.errors.mock.calls)).not.toContain("secret");
    await f.worker.tick();
    expect(f.store.finishIndexJob).toHaveBeenCalledTimes(1);
    await f.worker.stop();
  });

  it("does no external work after a lost lease", async () => {
    const f = fixture();
    f.store.renewIndexJob.mockRejectedValueOnce(new Error("MEMORY_JOB_INACTIVE"));
    f.store.failJob.mockRejectedValueOnce(new Error("MEMORY_JOB_INACTIVE"));
    await f.worker.tick();
    expect(f.store.prepareIndexJob).not.toHaveBeenCalled();
    expect(f.index.upsert).not.toHaveBeenCalled();
    expect(f.store.finishIndexJob).not.toHaveBeenCalled();
    await f.worker.stop();
  });

  it("shares concurrent ticks and drains an in-flight write without publishing after stop", async () => {
    const f = fixture();
    let release!: () => void;
    let entered!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    f.index.upsert.mockImplementationOnce(async () => {
      entered(); await new Promise<void>(resolve => { release = resolve; });
      return { digest: "digest", chunkIds: ["chunk"] };
    });
    const first = f.worker.tick();
    expect(f.worker.tick()).toBe(first);
    await writing;
    const stopped = f.worker.stop();
    release();
    await stopped;
    expect(f.store.claimNextIndexJob).toHaveBeenCalledTimes(1);
    expect(f.store.finishIndexJob).not.toHaveBeenCalled();
    expect(f.store.failJob).toHaveBeenCalledWith(f.lease, "MEMORY_INDEX_STOPPED", expect.any(Date));
    expect(await f.worker.tick()).toBe(false);
  });

  it("consumes a deletion job through tombstone purge without rebuilding content", async () => {
    const f = fixture("scope_purged");
    await f.worker.tick();
    expect(f.index.purge).toHaveBeenCalledWith("scope");
    expect(f.index.upsert).not.toHaveBeenCalled();
    expect(f.index.invalidate).not.toHaveBeenCalled();
    expect(f.store.finishIndexJob).toHaveBeenCalledWith(f.lease, f.work, { invalidatedRevisionIds: [], purged: true });
    await f.worker.stop();
  });
});
