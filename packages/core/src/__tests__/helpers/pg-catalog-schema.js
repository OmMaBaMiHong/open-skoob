/**
 * 书目 / 资产 / 拆书状态机的测试 schema。
 *
 * 与 {@link createPgTestSchema}（工作流三张表）的区别：这里**直接跑真实迁移
 * 文件**，因为要测的正是迁移里那几条 CHECK 约束——
 * 「专家团 0 却标记 ready」能不能被数据库拦下，只有用真实 DDL 才测得出来。
 * 自己在测试里手写一份简化 DDL，等于测了一个不存在的数据库。
 */
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Pool } from "pg";
import { __setPoolForTest } from "../../db/pool.js";
import { withTestMigrationLock } from "./test-migration-lock.js";
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "db", "migrations");
/** 连接串（去掉全局 setup 钉上的 search_path，见 pg-test-store.ts 同款说明）。 */
const URL = (() => {
    const raw = process.env.SKOOB_DATABASE_URL?.trim();
    if (!raw)
        return undefined;
    const url = new globalThis.URL(raw);
    url.searchParams.delete("options");
    return url.toString();
})();
export const hasCatalogDatabase = Boolean(URL);
let counter = 0;
/**
 * 建一个独立 schema，把 001–006 全套迁移跑进去，并把 `getPool()` 指过来。
 *
 * 迁移里有 `UPDATE book_catalog … WHERE deconstruction_status='ready'` 这类
 * 历史回填语句——空表上是 no-op，不影响用例。
 */
export async function createPgCatalogSchema(label = "catalog") {
    if (!URL)
        throw new Error("createPgCatalogSchema requires SKOOB_DATABASE_URL.");
    counter += 1;
    const schema = `cattest_${process.pid}_${counter}_${label}`
        .toLowerCase().replace(/[^a-z0-9_]/gu, "_").slice(0, 60);
    const bootstrap = new Pool({ connectionString: URL, max: 1 });
    try {
        await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    }
    finally {
        await bootstrap.end();
    }
    const pool = new Pool({
        connectionString: URL, max: 4, options: `-c search_path=${schema}`,
    });
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
        const apply = async () => pool.query(await readFile(join(MIGRATIONS_DIR, file), "utf-8"));
        // Only 110 mutates the cluster-wide role catalog. Keep unrelated schema-local
        // migrations parallel so dozens of test schemas do not queue behind one lock.
        if (file === "110_agent_memory_sessions.sql")
            await withTestMigrationLock(apply, URL);
        else
            await apply();
    }
    __setPoolForTest(pool);
    return {
        pool,
        schema,
        async truncateAll() {
            const { rows } = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = $1", [schema]);
            if (rows.length === 0)
                return;
            const list = rows.map((r) => `"${schema}"."${r.tablename}"`).join(", ");
            // RESTART IDENTITY：自增序列也要回到起点，否则用例会依赖上一条的 id。
            await pool.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
        },
        async cleanup() {
            __setPoolForTest(null);
            await pool.end().catch(() => undefined);
            const drop = new Pool({ connectionString: URL, max: 1 });
            try {
                await drop.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            }
            finally {
                await drop.end();
            }
        },
    };
}
//# sourceMappingURL=pg-catalog-schema.js.map
