import { query } from "@skoob/core/db";
const n = async (sql: string) => (await query<{n:string}>(sql,[]).catch(()=>[{n:"—"}]))[0]?.n ?? "0";
console.log("磁盘上的东西 → 库里有没有对应：\n");
const rows: Array<[string,string,string]> = [
  ["books/*/book.json（书配置）", "book 表", await n("SELECT count(*) n FROM book")],
  ["books/*/chapters/*.md（正文）", "book_chapter 表", await n("SELECT count(*) n FROM book_chapter")],
  [".skoob/sessions/*（会话）", "chat_session 表", await n("SELECT count(*) n FROM chat_session")],
  ["  同上（消息）", "chat_message 表", await n("SELECT count(*) n FROM chat_message")],
  [".skoob/skills/*（技能）", "asset type=skill", await n("SELECT count(*) n FROM asset WHERE type='skill'")],
  [".skoob/workflows/*（编排）", "workflow_events 表", await n("SELECT count(*) n FROM workflow_events")],
  [".skoob/tianyan-runs/*（仿真）", "（没有对应表）", "—"],
  [".skoob/workflow-artifacts/*", "（没有对应表）", "—"],
  [".skoob/deai-scorer.json", "（没有对应表）", "—"],
];
for (const [a,b,c] of rows) console.log(`  ${a.padEnd(34)} ${b.padEnd(22)} ${c}`);
process.exit(0);
