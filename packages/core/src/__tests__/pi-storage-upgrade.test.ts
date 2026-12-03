import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const migration = (file: string) => readFile(new URL(`../db/migrations/${file}`, import.meta.url), "utf8");

it("preserves the Pi WAL, physical session file, storage role and old checkpoint through the upgrade", async () => {
  const db = new PGlite();
  try {
    await db.exec("CREATE TABLE agent_subtasks(slug text PRIMARY KEY)");
    await db.exec(await migration("110_agent_memory_sessions.sql"));
    await db.exec(await migration("156_pi_durable.sql"));
    await db.exec(`
      INSERT INTO agent_subtasks VALUES ('task');
      INSERT INTO agent_memory_session_logicals(owner_id,logical_session_id) VALUES ('owner','logical');
      INSERT INTO agent_memory_session_bindings(id,owner_id,logical_session_id,task_id,attempt,lease_epoch,lease_owner,epoch,path,packet_digest,input_digest,model_binding_id)
        VALUES ('binding','owner','logical','task',1,1,'worker',1,'/skoob-sessions/logical/binding-1.jsonl',repeat('a',64),repeat('b',64),'model');
      INSERT INTO omp_session_files(path,content,mtime_ms,owner_id,binding_id,epoch)
        VALUES ('/skoob-sessions/logical/binding-1.jsonl','working bytes',1,'owner','binding',1);
      INSERT INTO agent_memory_session_checkpoints(reference,owner_id,logical_session_id,binding_id,task_id,attempt,input_digest,packet_digest,model_binding_id,native_session_id,content,content_hash)
        VALUES ('omp-pg:00000000-0000-0000-0000-000000000001','owner','logical','binding','task',1,repeat('b',64),repeat('a',64),'model','native','checkpoint bytes',repeat('c',64));
      INSERT INTO agent_durable_runtime(scope,revision) VALUES ('historical-scope',1);
      INSERT INTO agent_durable_commit(runtime_id,seq,writes) VALUES (1,1,'original Pi bytes');
    `);
    const snapshot = () => db.query(`SELECT 'omp_session_files'::regclass::oid::text AS oid,
      (SELECT content FROM omp_session_files) AS file, (SELECT reference FROM agent_memory_session_checkpoints) AS ref,
      (SELECT content FROM agent_memory_session_checkpoints) AS checkpoint,
      (SELECT writes FROM agent_durable_commit) AS writes, (SELECT revision FROM agent_durable_runtime) AS revision`);
    const before = (await snapshot()).rows;
    await db.exec(await migration("214_agent_runtime_state.sql"));
    await db.exec(await migration("216_cleanup_retired_durable_and_omp_names.sql"));
    const reconcile = await migration("217_reconcile_pi_storage.sql");
    await db.exec(reconcile);
    expect((await snapshot()).rows).toEqual(before);
    // Rehearse the earlier local 214/216 shapes. Their existing JSON and the
    // renamed table's OID and RLS policy must also survive reconciliation.
    await db.exec(`ALTER TABLE omp_session_files RENAME TO agent_delegation_session_files;
      ALTER TABLE agent_runtime_state DROP COLUMN id CASCADE;
      ALTER TABLE agent_runtime_state DROP CONSTRAINT agent_runtime_state_scope_key, ADD PRIMARY KEY (scope);
      INSERT INTO agent_runtime_state(scope,state) VALUES ('new-scope','{"revision":4}')`);
    await db.exec(reconcile);
    expect((await snapshot()).rows).toEqual(before);
    expect((await db.query("SELECT id,state FROM agent_runtime_state")).rows).toEqual([{ id: 1, state: { revision: 4 } }]);
    await db.exec(`BEGIN;
      SELECT set_config('skoob.owner_id','owner',true),set_config('skoob.binding_id','binding',true),
        set_config('skoob.epoch','1',true),set_config('skoob.primary_path','/skoob-sessions/logical/binding-1.jsonl',true);
      SET LOCAL ROLE skoob_omp_session_storage;
      UPDATE omp_session_files SET content=content || '+rollback-write' WHERE path='/skoob-sessions/logical/binding-1.jsonl';
      COMMIT`);
    expect((await db.query("SELECT content FROM omp_session_files")).rows).toEqual([{ content: "working bytes+rollback-write" }]);
    await db.exec("CREATE TABLE agent_run(checkpoint jsonb NOT NULL)");
    await db.exec(`INSERT INTO agent_run VALUES ('{"piDurableVersion":1,"messages":["saved"]}')`);
    const retire = await migration("218_retire_pi_execution_log.sql");
    await expect(db.exec(retire)).rejects.toThrow("Migrate the Pi execution log");
    await db.exec("BEGIN; CREATE TEMP TABLE pi_converted_scopes AS SELECT scope, revision FROM agent_durable_runtime");
    await db.exec(retire);
    await db.exec("COMMIT");
    expect((await db.query(`SELECT to_regclass('agent_durable_runtime') AS runtime,
      to_regclass('agent_durable_commit') AS commits, (SELECT state FROM agent_runtime_state) AS state,
      (SELECT checkpoint FROM agent_run) AS checkpoint`)).rows).toEqual([{
      runtime: null, commits: null, state: { revision: 4 }, checkpoint: { messages: ["saved"] },
    }]);
  } finally {
    await db.close();
  }
});

it("converts a previous desktop's journal in the retirement transaction and can retry after conflicts", async () => {
  const { convertLegacyPi } = await import("../db/migrations/218/convert-legacy.mjs");
  const db = new PGlite();
  const scope = JSON.stringify(["chapter-writing", "existing-book", 2, "request"]);
  const draft = { content: "已保存的原稿", revision: 3, complete: true, lastMutation: "", compaction: null };
  const writes = [{ type: "document.create", record: { id: 2, kind: "skoob.chapter-draft",
    scope: { kind: "conversation", conversationId: 1 }, history: "latest", fork: "current" },
    content: { kind: "base", version: 1, value: draft } }];
  try {
    await db.exec(await migration("156_pi_durable.sql"));
    await db.exec(await migration("214_agent_runtime_state.sql"));
    await db.exec("CREATE TABLE agent_run(checkpoint jsonb NOT NULL)");
    await db.query("INSERT INTO agent_durable_runtime(scope,revision) VALUES($1,1)", [scope]);
    await db.query("INSERT INTO agent_durable_commit(runtime_id,seq,writes) VALUES(1,1,$1)", [JSON.stringify(writes)]);
    await db.query("INSERT INTO agent_runtime_state(scope,state) VALUES($1,'{}')", [scope]);
    const retire = await migration("218_retire_pi_execution_log.sql");
    const upgrade = () => db.transaction(async tx => {
      await convertLegacyPi(tx as unknown as Parameters<typeof convertLegacyPi>[0]);
      await tx.exec(retire);
    });
    await expect(upgrade()).rejects.toThrow("不同的 Pi 检查点");
    expect((await db.query("SELECT writes FROM agent_durable_commit")).rows).toEqual([{writes: JSON.stringify(writes)}]);
    await db.query("DELETE FROM agent_runtime_state WHERE scope=$1", [scope]);
    await upgrade();
    expect((await db.query("SELECT scope,state FROM agent_runtime_state")).rows).toEqual([{ scope, state: draft }]);
    expect((await db.query("SELECT to_regclass('agent_durable_runtime') AS retired")).rows).toEqual([{ retired: null }]);
  } finally { await db.close(); }
});

it("retains the authenticated General conversation and restores its interrupted response once", async () => {
  const { convertLegacyPi } = await import("../db/migrations/218/convert-legacy.mjs");
  const db = new PGlite();
  const input = { role: "user", generalRunId: "run", generalMessageId: "submitted", content: "继续", timestamp: 100 };
  const reply = { role: "assistant", stopReason: "aborted", content: [{type:"text",text:"已有片段"}], timestamp: 200 };
  try {
    await db.exec(await migration("156_pi_durable.sql"));
    await db.exec(`CREATE TABLE agent_run(slug text PRIMARY KEY,owner_id text,session_id text,status text,revision bigint,checkpoint jsonb,created_at timestamptz,updated_at timestamptz);
      CREATE TABLE agent_input(message_id text,run_id text,owner_id text,session_id text);
      INSERT INTO agent_input VALUES ('submitted','run','owner','conversation');
      INSERT INTO agent_durable_runtime(scope,revision) VALUES('general:owner:conversation',1);`);
    await db.query("INSERT INTO agent_run VALUES ('run','owner','conversation','cancelled',1,$1,to_timestamp(0),to_timestamp(1))",[JSON.stringify({ messages:[input], piDurableVersion:1 })]);
    const writes = [{ type: "conversation", value: { id: 1 } }, ...[input,reply].map((message,i) => ({type:"entry", value:{ id:2+i,conversationId:1,kind:"skoob.history",data:{message} }}))];
    await db.query("INSERT INTO agent_durable_commit(runtime_id,seq,writes) VALUES(1,1,$1)",[JSON.stringify(writes)]);
    const upgrade = () => db.transaction(async tx => {
      await convertLegacyPi(tx as unknown as Parameters<typeof convertLegacyPi>[0]);
      await tx.exec(await migration("218_retire_pi_execution_log.sql"));
    });
    await upgrade(); await upgrade();
    expect((await db.query("SELECT revision::int,checkpoint FROM agent_run")).rows).toEqual([{revision:2,checkpoint:{messages:[input, reply]}}]);
  } finally { await db.close(); }
});
