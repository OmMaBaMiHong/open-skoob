import { Pool } from "pg";
export declare const hasCatalogDatabase: boolean;
export interface PgCatalogSchema {
    readonly pool: Pool;
    readonly schema: string;
    /**
     * 清空全部业务表，回到刚建好的样子。
     *
     * 用来在**用例之间**复位：建 schema 要跑十几个迁移，每个用例建一次的话
     * 一个文件就是分钟级（实测 22 个用例跑不完 120s）。改成一个文件建一次、
     * 用例之间 TRUNCATE —— 隔离性一样，代价差一个数量级。
     */
    truncateAll(): Promise<void>;
    cleanup(): Promise<void>;
}
/**
 * 建一个独立 schema，把 001–006 全套迁移跑进去，并把 `getPool()` 指过来。
 *
 * 迁移里有 `UPDATE book_catalog … WHERE deconstruction_status='ready'` 这类
 * 历史回填语句——空表上是 no-op，不影响用例。
 */
export declare function createPgCatalogSchema(label?: string): Promise<PgCatalogSchema>;
//# sourceMappingURL=pg-catalog-schema.d.ts.map