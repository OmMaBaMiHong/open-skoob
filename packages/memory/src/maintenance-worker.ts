import { randomUUID } from "node:crypto";
import type { AgentMemoryStore } from "./storage/agent-memory-store.js";
import type { MemoryJobLease } from "./contracts.js";
import type { TianwangMemoryRetrieval } from "@skoob/engine-contracts";

type IndexStore = Pick<AgentMemoryStore,
  "claimNextIndexJob" | "renewIndexJob" | "prepareIndexJob" | "finishIndexJob" | "failJob">
  & Partial<Pick<AgentMemoryStore, "reconcileSourceJobs">>;

/** Consumes the PG outbox in Studio; indexing uses existing embeddings, without generating or saving business content. */
export class MemoryMaintenanceWorker {
  private readonly worker = `memory-index:${randomUUID()}`;
  private timer?: ReturnType<typeof setTimeout>;
  private active?: Promise<boolean>;
  private stopped = false;

  constructor(private readonly store: IndexStore, private readonly index: TianwangMemoryRetrieval,
    private readonly onError: (error: unknown) => void = error => console.warn("[memory-index]", error)) {}

  start(): void {
    if (this.stopped || this.timer || this.active) return;
    this.schedule(0);
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick().then(worked => this.schedule(worked ? 0 : 5000), error => {
        this.onError(error); this.schedule(5000);
      });
    }, delay);
    this.timer.unref();
  }

  /** Also exposed for deterministic local verification; overlapping ticks share one attempt. */
  tick(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (this.active) return this.active;
    const action = this.runOne();
    this.active = action;
    void action.finally(() => { if (this.active === action) this.active = undefined; }).catch(() => {});
    return action;
  }

  private async runOne(): Promise<boolean> {
    let claimed = await this.store.claimNextIndexJob(this.worker);
    if (!claimed && this.store.reconcileSourceJobs) {
      await this.store.reconcileSourceJobs();
      claimed = await this.store.claimNextIndexJob(this.worker);
    }
    const lease = claimed;
    if (!lease) return false;
    let lost: unknown;
    let renewal: Promise<unknown> = Promise.resolve();
    const renew = () => {
      renewal = renewal.then(() => this.store.renewIndexJob(lease)).catch(error => { lost = error; });
      return renewal;
    };
    const heartbeat = setInterval(() => { if (!this.stopped && !lost) void renew(); }, 15_000);
    heartbeat.unref();
    const check = async () => {
      if (this.stopped) throw new Error("MEMORY_INDEX_STOPPED");
      await renew();
      if (lost) throw lost;
    };
    try {
      await check();
      const work = await this.store.prepareIndexJob(lease);
      await check();
      let projection: { digest: string; chunkIds: string[] } | undefined;
      if (lease.kind === "scope_purged") {
        await this.index.purge(work.collectionKey);
      } else {
        if (work.invalidateRevisionIds.length) await this.index.invalidate(work.collectionKey, work.invalidateRevisionIds);
        await check();
        if (work.current && work.projection) {
          const written = await this.index.upsert(work.projection);
          projection = { digest: written.digest, chunkIds: [...written.chunkIds] };
        }
      }
      await check();
      await this.store.finishIndexJob(lease, work, {
        ...(projection ? { projection } : {}), invalidatedRevisionIds: work.invalidateRevisionIds,
        purged: lease.kind === "scope_purged",
      });
    } catch (error) {
      // Do not persist source text or provider credentials from an external error message.
      const code = error instanceof Error && /^MEMORY_[A-Z_]+$/u.test(error.message)
        ? error.message : "MEMORY_INDEX_ATTEMPT_FAILED";
      // 重试预算：epoch 达 10 次落 failed 终态（不带 retryAt），不许毒任务每分钟永久空转；
      // 源变更时 reconcileSourceJobs 会重建任务重新入队。
      if (lease.epoch >= 10) await this.retry(lease, code, -1);
      else {
        const delay = Math.min(60_000, 1000 * 2 ** Math.min(lease.epoch, 6));
        await this.retry(lease, code, delay);
      }
      if (!this.stopped) this.onError(new Error(code));
    } finally {
      clearInterval(heartbeat);
      await renewal;
    }
    return true;
  }

  private async retry(lease: MemoryJobLease, code: string, delay: number): Promise<void> {
    try { await this.store.failJob(lease, code, delay >= 0 ? new Date(Date.now() + delay) : null); }
    catch (error) {
      // A deleted scope or reclaimed epoch is already owned by the durable cleanup/new attempt.
      if (!(error instanceof Error && ["MEMORY_JOB_INACTIVE", "MEMORY_SCOPE_NOT_FOUND"].includes(error.message))) throw error;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.active;
  }
}
