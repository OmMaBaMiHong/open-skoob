/**
 * core 用例的存储夹具：在隔离 schema 上创建**源码版**的存储。
 *
 * 与 studio 用例的区别只在这一行 import —— core 测源码，studio 通过
 * `@skoob/core` 测构建产物。夹具本体（schema 生命周期）是共用的。
 */
import { PgWorkflowEventStore } from "../../workflow/pg-event-store.js";
import { createPgTestSchema, type PgTestSchema } from "./pg-test-store.js";

export { hasTestDatabase } from "./pg-test-store.js";

export interface PgTestStore {
  readonly schema: PgTestSchema;
  readonly store: PgWorkflowEventStore;
  /** 同一个 schema 上再开一个 store = 进程重启后重新连上同一个库。 */
  reopen(options?: { now?: () => Date }): PgWorkflowEventStore;
  cleanup(): Promise<void>;
}

export async function createPgTestStore(
  _label: string,
  options: { now?: () => Date } = {},
): Promise<PgTestStore> {
  const schema = await createPgTestSchema();
  const make = (o: { now?: () => Date } = {}): PgWorkflowEventStore =>
    new PgWorkflowEventStore({ pool: schema.pool, ...(o.now ? { now: o.now } : {}) });
  return {
    schema,
    store: make(options),
    reopen: (o) => make(o ?? {}),
    cleanup: () => schema.cleanup(),
  };
}
