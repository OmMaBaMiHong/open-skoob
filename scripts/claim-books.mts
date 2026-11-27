/**
 * 一次性认领：把**无主**的书归到某个用户名下。
 *
 * 028 给 book 加了 owner_user_id，但没给历史数据硬塞一个 id——这台机器上的
 * 书是谁的，只有人知道。无主的书（owner_user_id IS NULL）在作品库里对谁都
 * 不显示，跑一次这个脚本认领即可。
 *
 * 只动无主的：已经有主人的书不碰，避免手滑把别人的书划走。
 *
 * 用法：npm run books:claim -- <userId> [--dry]
 */
import { queryStrict, readUser } from "../packages/core/dist/db/index.js";

const args = process.argv.slice(2);
const userId = args.find((a) => !a.startsWith("--"));
const dry = args.includes("--dry");

if (!userId) {
  console.error("用法：npm run books:claim -- <userId> [--dry]");
  process.exit(1);
}

const user = await readUser(userId).catch(() => null);
if (!user) {
  console.error(`app_user 里没有 id=${userId}。先登录一次让账号同步进来。`);
  process.exit(1);
}

const orphans = await queryStrict<{ id: string; title: string }>(
  "SELECT id, title FROM book WHERE owner_user_id IS NULL ORDER BY updated_at DESC",
  [],
);

if (orphans.length === 0) {
  console.log("没有无主的书。");
  process.exit(0);
}

console.log(`${dry ? "[试运行] " : ""}把 ${orphans.length} 本无主的书归到 ${user.email || user.username || userId}：`);
for (const b of orphans) console.log(`  ${b.id}  ${b.title}`);

if (dry) {
  console.log("\n加 --dry 只看不改。去掉它才会真的写。");
  process.exit(0);
}

const updated = await queryStrict<{ id: string }>(
  "UPDATE book SET owner_user_id = $1 WHERE owner_user_id IS NULL RETURNING id",
  [userId],
);
console.log(`\n已认领 ${updated.length} 本。`);
process.exit(0);
