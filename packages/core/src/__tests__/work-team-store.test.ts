import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { WorkTeamStore } from "../db/work-team-store.js";

type QueryResult = { rows: Record<string, unknown>[]; affectedRows?: number };
type QueryTarget = { query(sql: string, params?: unknown[]): Promise<QueryResult> };
let database: PGlite;
let pool: Pool;
let store: WorkTeamStore;
const queries: string[] = [];

/** Real PostgreSQL SQL in memory; transactions are serialized by PGlite, not a service. */
function memoryPool(db: PGlite): Pool {
  const direct = db as unknown as QueryTarget & { transaction<T>(work: (tx: QueryTarget) => Promise<T>): Promise<T> };
  const query = async (target: QueryTarget, sql: string, params?: unknown[]) => {
    queries.push(sql);
    const value = await target.query(sql, params);
    return { rows: value.rows, rowCount: value.affectedRows ?? value.rows.length };
  };
  return {
    query: (sql: string, params?: unknown[]) => query(direct, sql, params),
    connect: async () => {
      let target: QueryTarget = direct;
      let settle: ((commit: boolean) => void) | undefined;
      let running: Promise<unknown> | undefined;
      return {
        query: async (sql: string, params?: unknown[]) => {
          if (sql === "BEGIN") {
            let ready!: () => void;
            const started = new Promise<void>(resolve => { ready = resolve; });
            const done = new Promise<boolean>(resolve => { settle = resolve; });
            running = direct.transaction(async tx => {
              target = tx;
              ready();
              if (!await done) throw new Error("TEST_ROLLBACK");
            });
            running.catch(() => undefined);
            await started;
            return { rows: [], rowCount: 0 };
          }
          if (sql === "COMMIT" || sql === "ROLLBACK") {
            settle?.(sql === "COMMIT");
            try { await running; } catch (error) { if (sql !== "ROLLBACK") throw error; }
            target = direct;
            return { rows: [], rowCount: 0 };
          }
          return query(target, sql, params);
        },
        release: () => undefined,
      };
    },
  } as unknown as Pool;
}

const teamInput = (sessionId = "session-one") => ({ sessionId, title: "第一集制作", objective: "保持人物和对白连续",
  binding: { kind: "production", id: "4" }, members: [{ agentUid: "original-writer", role: "编剧" }, { agentUid: "original-director", role: "导演" }] });
const makeTeam = () => store.ensureTeam("owner", teamInput());

beforeAll(async () => {
  database = await PGlite.create({ dataDir: "memory://" });
  const migration = await readFile(new URL("../db/migrations/190_agent_work_teams.sql", import.meta.url), "utf8");
  await database.exec(migration);
  pool = memoryPool(database);
});
afterAll(async () => { await database?.close(); });
beforeEach(async () => {
  await database.exec("TRUNCATE agent_work_team_message, agent_work_team_task, agent_work_team RESTART IDENTITY CASCADE");
  store = new WorkTeamStore(pool);
  queries.length = 0;
});

describe("persistent work teams using existing Agent identities", () => {
  it("updates the same owner/session team and preserves an omitted binding", async () => {
    const first = await makeTeam();
    const input = { sessionId: first.sessionId, title: "修改对白", objective: "本次只改第二场", members: [{ agentUid: "original-writer", role: "编剧" }] };
    const reused = await store.ensureTeam("owner", input);
    expect(reused).toMatchObject({ ...input, id: first.id, ownerId: "owner", binding: { kind: "production", id: "4" } });
    expect(reused.createdAt).toBe(first.createdAt);
    expect((await store.listTeams("owner")).map(team => team.id)).toEqual([first.id]);
    expect((await store.ensureTeam("owner", { ...input, binding: null })).binding).toBeNull();
    expect((await store.ensureTeam("another-owner", teamInput())).id).not.toBe(first.id);
    expect((await database.query("SELECT pg_typeof(id)::text AS type FROM agent_work_team LIMIT 1")).rows[0]).toEqual({ type: "bigint" });
  });

  it("scopes team, task and message reads/writes to the owner", async () => {
    const team = await makeTeam();
    const task = await store.createTask("owner", { teamId: team.id, agentUid: "original-writer", instruction: "改第二场", requestKey: "call-one" });
    expect(await store.readTeam("stranger", team.id)).toBeNull();
    expect(await store.readTask("stranger", task.id)).toBeNull();
    expect(await store.listTasks("stranger", team.id)).toEqual([]);
    expect(await store.listMessages("stranger", team.id)).toEqual([]);
    await expect(store.createTask("stranger", { teamId: team.id, agentUid: "original-writer", instruction: "改稿", requestKey: "other" })).rejects.toMatchObject({ code: "TEAM_NOT_FOUND" });
    await expect(store.appendMessage("stranger", { teamId: team.id, kind: "user", content: "偷读工程" })).rejects.toMatchObject({ code: "TEAM_NOT_FOUND" });
    await expect(store.startTask("stranger", task.id, { childSessionId: "child", childRunId: "run" })).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
  });

  it("deduplicates task submissions by owner/request key and retains recovery context", async () => {
    const team = await makeTeam();
    const input = { teamId: team.id, agentUid: "original-writer", instruction: "优化对白", requestKey: "original-tool-call", context: { model: { service: "chosen", model: "original" }, sourceVersion: 2 } };
    const first = await store.createTask("owner", input);
    const retry = await store.createTask("owner", { ...input, instruction: "重复请求不替换原任务", context: { sourceVersion: 99 } });
    expect(retry).toEqual(first);
    expect((await store.listTasks("owner", team.id))).toEqual([first]);
    await expect(new WorkTeamStore(pool).readTask("owner", first.id)).resolves.toMatchObject({ context: input.context });
    const secondTeam = await store.ensureTeam("another-owner", teamInput());
    const other = await store.createTask("another-owner", { ...input, teamId: secondTeam.id });
    expect(other.id).not.toBe(first.id);
  });

  it("persists child execution and commits exactly one report for repeated completion", async () => {
    const team = await makeTeam();
    const task = await store.createTask("owner", { teamId: team.id, agentUid: "original-writer", instruction: "优化对白", requestKey: "finish" });
    await store.startTask("owner", task.id, { childSessionId: "original-child", childRunId: "original-run" });
    const outcome = { status: "completed" as const, summary: "已保存第二场新稿", result: { version: 3 }, artifacts: [{ kind: "screenplay_version", id: "version-3" }] };
    const completed = await store.finishTask("owner", task.id, outcome);
    await store.finishTask("owner", task.id, { ...outcome, summary: "重复结果" });
    await store.startTask("owner", task.id, { childSessionId: "replacement", childRunId: "replacement" });
    expect(await new WorkTeamStore(pool).readTask("owner", task.id)).toEqual(completed);
    expect(completed).toMatchObject({ ...outcome, status: "completed", childSessionId: "original-child", childRunId: "original-run" });
    const messages = await store.listMessages("owner", team.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ teamId: team.id, taskId: task.id, agentUid: "original-writer", kind: "report", content: outcome.summary, metadata: { status: "completed", result: outcome.result, artifacts: outcome.artifacts } });
  });

  it("reserves the queued child session before submission and cannot overwrite its identity", async () => {
    const team = await makeTeam();
    const task = await store.createTask("owner", { teamId: team.id, agentUid: "original-writer", instruction: "实际改稿", requestKey: "reserve" });
    const reserved = await store.prepareTaskSession("owner", task.id, "original-child");
    expect(reserved).toMatchObject({ status: "queued", childSessionId: "original-child", childRunId: null });
    expect(await new WorkTeamStore(pool).readTask("owner", task.id)).toEqual(reserved);
    expect(await store.prepareTaskSession("owner", task.id, "original-child")).toEqual(reserved);
    await expect(store.prepareTaskSession("stranger", task.id, "original-child")).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
    await expect(store.prepareTaskSession("owner", task.id, "other-child")).rejects.toMatchObject({ code: "TASK_SESSION_CONFLICT" });
    await expect(store.startTask("owner", task.id, { childSessionId: "other-child", childRunId: "other-run" })).rejects.toMatchObject({ code: "TASK_SESSION_CONFLICT" });
    const running = await store.startTask("owner", task.id, { childSessionId: "original-child", childRunId: "original-run" });
    expect(running).toMatchObject({ status: "running", childSessionId: "original-child", childRunId: "original-run" });
    expect(await store.prepareTaskSession("owner", task.id, "original-child")).toEqual(running);
  });

  it("rolls back task completion if its member report cannot be persisted", async () => {
    const team = await makeTeam();
    const task = await store.createTask("owner", { teamId: team.id, agentUid: "original-writer", instruction: "优化对白", requestKey: "atomic" });
    await store.startTask("owner", task.id, { childSessionId: "child", childRunId: "run" });
    await database.exec("CREATE FUNCTION reject_work_report() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.content='injected failure' THEN RAISE EXCEPTION 'report failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER reject_work_report BEFORE INSERT ON agent_work_team_message FOR EACH ROW EXECUTE FUNCTION reject_work_report();");
    try {
      await expect(store.finishTask("owner", task.id, { status: "completed", summary: "injected failure", result: null, artifacts: [] })).rejects.toThrow("report failure");
      expect(await store.readTask("owner", task.id)).toMatchObject({ status: "running", summary: "", result: null });
      expect(await store.listMessages("owner", team.id)).toEqual([]);
    } finally { await database.exec("DROP TRIGGER reject_work_report ON agent_work_team_message; DROP FUNCTION reject_work_report();"); }
  });

  it("keeps one task and one member report when submissions and completions race", async () => {
    const team = await makeTeam();
    const input = { teamId: team.id, agentUid: "original-director", instruction: "继续原分镜", requestKey: "concurrent-call" };
    const [first, retry] = await Promise.all([store.createTask("owner", input), new WorkTeamStore(pool).createTask("owner", input)]);
    expect(first.id).toBe(retry.id);
    const outcome = { status: "completed" as const, summary: "已交分镜", result: { shotId: "shot-original" }, artifacts: [] };
    const [completed, completedAgain] = await Promise.all([
      store.finishTask("owner", first.id, outcome), new WorkTeamStore(pool).finishTask("owner", first.id, outcome),
    ]);
    expect(completedAgain).toEqual(completed);
    expect(await store.listTasks("owner", team.id)).toHaveLength(1);
    expect(await store.listMessages("owner", team.id)).toHaveLength(1);
  });

  it("recovers queued/running tasks and keeps ordered group messages and single-table lists", async () => {
    const team = await makeTeam();
    const queued = await store.createTask("owner", { teamId: team.id, agentUid: "original-writer", instruction: "待开始", requestKey: "q" });
    const running = await store.createTask("owner", { teamId: team.id, agentUid: "original-director", instruction: "进行中", requestKey: "r" });
    await store.startTask("owner", running.id, { childSessionId: "child", childRunId: "run" });
    const done = await store.createTask("owner", { teamId: team.id, agentUid: "original-writer", instruction: "已结束", requestKey: "d" });
    await store.finishTask("owner", done.id, { status: "needs_input", summary: "请选择范围", result: { question: "哪场？" }, artifacts: [] });
    await store.appendMessage("owner", { teamId: team.id, taskId: running.id, kind: "user", content: "继续原任务", metadata: { replyTo: "earlier" } });
    expect((await new WorkTeamStore(pool).pendingTasks()).map(task => task.id)).toEqual([queued.id, running.id]);
    expect((await store.listMessages("owner", team.id)).map(message => message.content)).toEqual(["请选择范围", "继续原任务"]);
    queries.length = 0;
    await store.listTeams("owner", team.sessionId);
    await store.listTasks("owner", team.id);
    await store.listMessages("owner", team.id);
    expect(queries).toHaveLength(3);
    expect(queries.every(sql => !/\bJOIN\b/i.test(sql) && /owner_id\s*=\s*\$1/.test(sql))).toBe(true);
  });

  it("serializes dispatch across stores using a separate connection and preserves pool options", async () => {
    const options = { max: 1, database: "existing-db", user: "existing-owner", options: "-c search_path=original_schema", query_timeout: 4321 };
    const connect = vi.fn(() => { throw new Error("must not borrow the single General pool connection"); });
    const singlePool = { options, connect } as unknown as Pool;
    let tail = Promise.resolve();
    const ended = vi.fn();
    const opened = vi.fn(async (config: unknown) => {
      expect(config).toEqual(options);
      expect(config).not.toBe(options);
      let release: (() => void) | undefined;
      return { query: async (sql: string, args?: unknown[]) => {
        expect(args).toEqual([JSON.stringify(["agent-work-team-dispatch", "owner", "task"])]);
        if (sql.includes("pg_advisory_lock(")) {
          const before = tail;
          const held = new Promise<void>(resolve => { release = resolve; });
          tail = before.then(() => held);
          await before;
        } else if (sql.includes("pg_advisory_unlock(")) release?.();
        return { rows: [] };
      }, end: async () => { ended(); } };
    });
    const first = new WorkTeamStore(singlePool, opened), second = new WorkTeamStore(singlePool, opened);
    const order: string[] = [];
    let proceed!: () => void;
    const waiting = new Promise<void>(resolve => { proceed = resolve; });
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const one = first.withTaskDispatch("owner", "task", async () => { order.push("first"); began(); await waiting; order.push("first-done"); return "one"; });
    await started;
    const two = second.withTaskDispatch("owner", "task", async () => { order.push("second"); return "two"; });
    await Promise.resolve();
    expect(order).toEqual(["first"]);
    proceed();
    expect(await Promise.all([one, two])).toEqual(["one", "two"]);
    expect(order).toEqual(["first", "first-done", "second"]);
    expect(ended).toHaveBeenCalledTimes(2);
    expect(connect).not.toHaveBeenCalled();
    expect(singlePool.options).toBe(options);
    expect(options).toEqual({ max: 1, database: "existing-db", user: "existing-owner", options: "-c search_path=original_schema", query_timeout: 4321 });
  });

  it.each(["lock-timeout", "callback-error", "unlock-error"])("closes the dedicated dispatch connection after %s", async failure => {
    const query = vi.fn(async (sql: string) => {
      if (failure === "lock-timeout" && sql.includes("pg_advisory_lock(")) throw new Error("original query timeout");
      if (failure === "unlock-error" && sql.includes("pg_advisory_unlock(")) throw new Error("unlock connection failure");
      return { rows: [] };
    });
    const end = vi.fn(async () => undefined);
    const callback = vi.fn(async () => { if (failure === "callback-error") throw new Error("dispatch failed"); return "submitted"; });
    const locked = new WorkTeamStore({ options: {} } as Pool, async () => ({ query, end }));
    await expect(locked.withTaskDispatch("owner", "task", callback)).rejects.toThrow(
      failure === "lock-timeout" ? "original query timeout" : failure === "callback-error" ? "dispatch failed" : "unlock connection failure");
    expect(end).toHaveBeenCalledTimes(1);
    if (failure === "lock-timeout") expect(callback).not.toHaveBeenCalled();
    else expect(query.mock.calls.some(([sql]) => sql.includes("pg_advisory_unlock("))).toBe(true);
  });
});
