/**
 * studio 用例的存储夹具：在隔离 schema 上创建存储。
 *
 * 与 core 用例的区别只在 import —— 这里通过 `@skoob/core` 拿构建产物，
 * 与 studio 生产代码走同一份模块实例。混用源码版会让
 * `instanceof WorkflowVersionConflictError` 失配：「重复创建工作流」
 * 就会从「已存在」退化成一个原始的版本冲突错误漏给调用方。
 */
import { PgWorkflowEventStore } from "@skoob/core";
import {
  createPgTestSchema, type PgTestSchema,
} from "../../../../core/src/__tests__/helpers/pg-test-store.js";

export { hasTestDatabase } from "../../../../core/src/__tests__/helpers/pg-test-store.js";

export interface PgTestStore {
  readonly schema: PgTestSchema;
  readonly store: PgWorkflowEventStore;
  reopen(): PgWorkflowEventStore;
  cleanup(): Promise<void>;
}

export async function createPgTestStore(_label = "studio"): Promise<PgTestStore> {
  const schema = await createPgTestSchema();
  const make = (): PgWorkflowEventStore => new PgWorkflowEventStore({ pool: schema.pool });
  return {
    schema,
    store: make(),
    reopen: make,
    cleanup: () => schema.cleanup(),
  };
}

/**
 * 跑全套迁移的 schema —— 给那些要碰业务表（热榜、聊天、名册…）的 studio 用例。
 *
 * 与上面那个只建工作流三张表的不同：这里直接跑真实迁移文件，所以路由测到的
 * 是真的 DDL，而不是测试里手抄的一份简化版。
 */
export {
  createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema,
} from "../../../../core/src/__tests__/helpers/pg-catalog-schema.js";
