/**
 * 把 `.skoob/sessions/*.jsonl` 的会话记录搬进库。
 *
 * transcript 不是缓存：agent-session 靠它恢复上下文。所以搬完才能删文件，
 * 顺序反了就是直接丢对话。
 *
 * 幂等：(session_id, seq) 是主键 + ON CONFLICT DO NOTHING，重复跑不会写重。
 *
 * 用法：npm run sessions:migrate [-- --dry] [-- --owner <userId>]
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ensureAgentSession, appendAgentSessionEvents, readAgentSessionEvents,
  type StoredTranscriptEvent,
} from "../packages/core/dist/db/index.js";

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const owner = args.includes("--owner") ? args[args.indexOf("--owner") + 1] ?? null : null;

const dir = join(process.cwd(), ".skoob", "sessions");
let files: string[];
try {
  files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
} catch {
  console.log("没有 .skoob/sessions 目录，无事可做。");
  process.exit(0);
}

console.log(`${dry ? "【试运行】" : ""}找到 ${files.length} 个会话文件${owner ? `，归属 → ${owner}` : "（无主）"}\n`);

let sessions = 0, events = 0, skipped = 0;
for (const file of files) {
  const sessionId = file.replace(/\.jsonl$/u, "");
  const raw = await readFile(join(dir, file), "utf-8");

  const parsed: StoredTranscriptEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as StoredTranscriptEvent;
      // 只要形状对得上的：seq 和 type 是索引与查询要用的
      if (typeof e?.seq === "number" && typeof e?.type === "string") parsed.push(e);
    } catch {
      skipped++;   // 坏行跳过，不让一行脏数据毁掉整个会话
    }
  }
  if (parsed.length === 0) continue;

  // 从 session_created 事件里取元信息——列表页要按书和标题显示。
  const created = parsed.find((e) => e.type === "session_created") as
    { bookId?: string | null; sessionKind?: string; title?: string | null } | undefined;

  if (dry) { sessions++; events += parsed.length; continue; }

  await ensureAgentSession({
    id: sessionId,
    ownerUserId: owner,
    bookId: created?.bookId ?? null,
    sessionKind: created?.sessionKind ?? "",
    title: created?.title ?? "",
  });
  await appendAgentSessionEvents(sessionId, parsed);
  sessions++;
  events += parsed.length;
}

console.log(`会话 ${sessions} 个，事件 ${events} 条${skipped ? `，跳过坏行 ${skipped}` : ""}`);

if (!dry) {
  // 抽查一个，确认真的读得回来——「写进去了」和「读得出来」是两件事。
  const first = files[0]?.replace(/\.jsonl$/u, "");
  if (first) {
    const back = await readAgentSessionEvents(first);
    console.log(`抽查 ${first}：读回 ${back.length} 条事件`);
  }
  console.log("\n数据已进库。确认无误后再删 .skoob/sessions/。");
}
process.exit(0);
