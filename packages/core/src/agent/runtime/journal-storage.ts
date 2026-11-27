import { MemoryStorage, type Id, type Seq, type StorageWrite } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";

/** Native commits embedded in an existing lease-fenced host checkpoint. */
export type DurableJournalRecord = { type: "id"; id: number } | { type: "commit"; seq: number; writes: StorageWrite[] };

/** Reuse Pi's record/task/document semantics, with the existing host as the durable writer. */
export class JournalDurableStorage extends MemoryStorage {
  private candidate = 2;
  private line: Promise<unknown> = Promise.resolve();
  private failed?: unknown;
  private ended = false;
  constructor(records: readonly DurableJournalRecord[], private readonly append: (record: DurableJournalRecord) => Promise<void>) {
    super();
    for (const record of records) {
      if (record.type === "id") this.candidate = Math.max(this.candidate, record.id + 1);
      else { this.prepareCommit(record.writes, record.seq as Seq).apply(); this.observeIds(record.writes); }
    }
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    if (this.ended) return Promise.reject(new Error("Storage is closed"));
    const result = this.line.then(async () => {
      if (this.failed) throw this.failed;
      return operation();
    });
    this.line = result.catch(() => undefined);
    return result;
  }
  private observeIds(writes: readonly StorageWrite[]): void {
    for (const write of writes) {
      const id = "value" in write ? write.value.id : "record" in write ? write.record.id : undefined;
      if (id !== undefined) this.candidate = Math.max(this.candidate, id + 1);
    }
  }
  private async persist(record: DurableJournalRecord): Promise<void> {
    try { await this.append(record); } catch (error) { this.failed = error; throw error; }
  }
  override mintId<I extends Id<string>>(): Promise<I> {
    return this.serial(async () => {
      if (!Number.isSafeInteger(this.candidate)) throw new Error("ID space is exhausted");
      const id = this.candidate++;
      await this.persist({ type: "id", id });
      return id as I;
    });
  }
  override commit(writes: readonly StorageWrite[], context: Context): Promise<Seq> {
    return this.serial(async () => {
      context.abortSignal?.throwIfAborted();
      const prepared = this.prepareCommit(writes);
      await this.persist({ type: "commit", seq: prepared.seq, writes: [...prepared.writes] });
      this.observeIds(prepared.writes);
      return prepared.apply();
    });
  }
  override async close(context: Context): Promise<void> { this.ended = true; await this.line; await super.close(context); }
}
