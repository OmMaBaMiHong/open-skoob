/**
 * 把「标着已拆、实际没有产出」的母本状态清回未拆。
 *
 * 症状：tianwang_source.state = 'deconstructed'，但 book_catalog 里没有对应
 * 记录、图谱里也没有产出——业务数据清过一轮，母本的状态位没跟着清。结果是
 * 想重新拆时被「已拆过」挡住，而实际上什么都没有。
 *
 * 判据是**事实**而不是时间：只看 book_catalog 里有没有这一条。有记录说明拆过
 * 且产出还在，不动；没有记录却标着已拆，就是脏状态。
 *
 * 用法：npx tsx scripts/reset-deconstruction-state.mts [--dry]
 */
import { queryStrict } from "../packages/core/dist/db/index.js";

const dry = process.argv.includes("--dry");

const stale = await queryStrict<{ source_id: string; title: string }>(
  `SELECT s.source_id, s.title
     FROM tianwang_source s
    WHERE s.state = 'deconstructed'
      AND NOT EXISTS (SELECT 1 FROM book_catalog c WHERE c.slug = s.source_id)
    ORDER BY s.created_at`,
  [],
);

if (stale.length === 0) {
  console.log("没有脏状态：所有标着已拆的母本都能在拆书目录里找到。");
  process.exit(0);
}

console.log(`${dry ? "[试运行] " : ""}${stale.length} 个母本标着已拆但目录里没有，回退为未拆：`);
for (const s of stale) console.log(`  ${s.source_id}  《${s.title}》`);

if (dry) {
  console.log("\n加 --dry 只看不改。去掉它才会真的写。");
  process.exit(0);
}

const reset = await queryStrict<{ source_id: string }>(
  `UPDATE tianwang_source SET state = 'undeconstructed', updated_at = now()
    WHERE state = 'deconstructed'
      AND NOT EXISTS (SELECT 1 FROM book_catalog c WHERE c.slug = tianwang_source.source_id)
    RETURNING source_id`,
  [],
);
console.log(`\n已回退 ${reset.length} 个，可以重新走拆书流程了。`);
process.exit(0);
