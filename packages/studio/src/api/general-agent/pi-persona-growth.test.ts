import type { DatabasePool } from "@skoob/core/db";
import { describe, expect, it, vi } from "vitest";
import { freezePiPersonaGrowth, recordPiPersonaGrowth } from "./pi-persona-growth.js";

const subject = { namespace: "agent" as const, uid: "original-agent" };

async function fixture() {
  const profile = { row_id: "501", name: "原智能体", persona: "依据材料行动", profile_extra: { skillAssetIds: ["241"] } };
  let checkpoint: Record<string, unknown> = {};
  let runExists = true;
  const write = vi.fn(async (_sql: string, _args: unknown[]) => ({ rows: [] }));
  const query = vi.fn(async (sql: string, args: unknown[]) => {
    if (sql.startsWith("SELECT *,id")) {
      return { rows: args[0] === subject.uid && args[1] === "owner-one" ? [profile] : [] };
    }
    if (sql.includes("FROM agent_run")) {
      return { rows: runExists && args[0] === "owner-one" ? [{ checkpoint, created_at: "2026-11-21T07:00:00.000Z" }] : [] };
    }
    if (sql.includes("FROM agent_input")) return { rows: [{ message_id: "actual-input" }] };
    if (sql.includes("FROM agent_tool_call")) return { rows: [
      { slug: "method", tool: "load_skill", receipt: { details: { assetId: "241", version: 2 } } },
      { slug: "source", tool: "read_attachment", receipt: { details: { revision: 4 } } },
    ] };
    if (sql.includes("FROM agent_artifact")) return { rows: [] };
    if (sql.startsWith("UPDATE agent SET")) return write(sql, args);
    return { rows: [] };
  });
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as DatabasePool;
  const growth = await freezePiPersonaGrowth(pool, "owner-one", subject);
  checkpoint = { soulAssembly: { subject, growth }, messages: [
    { role: "assistant", content: "过去会话的答复" },
    { role: "user", content: "过去会话的反馈", generalMessageId: "unrelated-input" },
    { role: "assistant", content: "过去会话的修订答复" },
    { role: "user", content: "现在的任务", generalMessageId: "actual-input" },
    { role: "assistant", content: "已按引用文件检查" },
  ] };
  return { pool, profile, write, closeRun: () => { runExists = false; } };
}

describe("Pi completion growth projection", () => {
  it("writes current applied work and real method versions without crediting old history", async () => {
    const { pool, write } = await fixture();
    expect(await recordPiPersonaGrowth(pool, "owner-one", "real-run")).toEqual(subject);
    const [, [id, value]] = write.mock.calls[0]!;
    expect(id).toEqual("501");
    expect(JSON.parse(String(value))).toMatchObject({ checks: ["retrieval", "task"], methodVersions: { "241": 2 } });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("leaves the original profile intact after edits, for a different owner, or for an unfinished run", async () => {
    const { pool, profile, write, closeRun } = await fixture();
    expect(await recordPiPersonaGrowth(pool, "owner-another", "real-run")).toBeUndefined();
    profile.persona = "原档案已经变化";
    expect(await recordPiPersonaGrowth(pool, "owner-one", "real-run")).toBeUndefined();
    closeRun();
    expect(await recordPiPersonaGrowth(pool, "owner-one", "real-run")).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });
});
