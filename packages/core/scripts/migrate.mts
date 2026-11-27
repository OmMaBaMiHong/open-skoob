/**
 * 迁移 CLI —— 逻辑在 `src/db/migrations.ts`，这里只是入口。
 *
 * 服务启动自检（`assertDatabaseReady`）读的是同一份逻辑、同一张
 * `schema_migration` 表，所以「CLI 说跑完了、服务说没跑」这种事不会发生。
 *
 * 用法：
 *   npm run db:migrate            # 应用未跑过的（根目录）
 *   npm run db:migrate -- --dry   # 只列出待应用的
 *   npm run db:migrate -- --force # 重跑全部——只对空库/重建有意义。
 *                                 # 数据齐全的库上会失败：历史迁移里的旧约束
 *                                 # （如 010 的 asset_type_check）比今天窄。
 *   npm run db:migrate -- --reapply 031_x.sql 044_y.sql
 *                                 # 定点重跑这几个，用来销掉「已应用但文件变过」
 *                                 # 的漂移警告。schema 真变了要新加迁移文件，
 *                                 # 别拿它当「改迁移也能生效」的后门。
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Pool } from "pg";
import { applyMigrations } from "../src/db/migrations.js";

/**
 * 加载仓库根的 .env（与服务端 `loadProjectEnvFile` 同一套语义：
 * 已存在的环境变量不覆盖，文件不存在就跳过）。
 * 不这样做的话，`npm run db:migrate` 得先手工 export 一遍连接串。
 */
function loadRootEnv(): void {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const envPath = join(repoRoot, ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf-8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}
loadRootEnv();

const argv = process.argv.slice(2);
const dry = argv.includes("--dry");
const force = argv.includes("--force");
/** `--reapply` 之后、下一个 `--flag` 之前的都是文件名。 */
const reapply = (() => {
  const at = argv.indexOf("--reapply");
  if (at < 0) return [];
  const names = argv.slice(at + 1).filter((a) => !a.startsWith("--"));
  if (names.length === 0) {
    console.error("--reapply 后面要跟迁移文件名，例如 --reapply 044_asset_category.sql");
    process.exit(1);
  }
  return names;
})();

const url = process.env.SKOOB_DATABASE_URL?.trim();
if (!url) {
  console.error(
    "未配置 SKOOB_DATABASE_URL。\n"
    + "  本地：docker compose up -d postgres，然后把连接串写进 .env",
  );
  process.exit(1);
}

const pool = new Pool({ connectionString: url, max: 2 });

try {
  const ran = await applyMigrations(pool, { dry, force, reapply, log: (l) => console.log(l) });
  console.log(ran === 0 ? "无待应用迁移。" : `${dry ? "待应用" : "已应用"} ${ran} 个迁移。`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  await pool.end().catch(() => undefined);
  process.exit(1);
}
await pool.end();
