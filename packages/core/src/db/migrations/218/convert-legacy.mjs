// The only Pi WAL import in the shipping application is the 1.2.0 read-only
// storage decoder bundled for this migration. No scheduler or model is loaded.
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { convertDomain } from "./convert-domain.mjs";

const root = 1; // ROOT_CONVERSATION_ID in the 1.2.0 on-disk format
const continuation = "Continue exactly where the previous response stopped. Preserve completed text and tool results; do not repeat them. Reissue a truncated tool call with complete arguments.";

async function* pages(read) {
  let cursor;
  do {
    const page = await read(cursor);
    yield* page.items;
    cursor = page.next;
  } while (cursor != null);
}

// The outgoing runtime's head marker, edits and Skoob history entries are
// projections. Reading raw model messages would revive omitted tool requests.
async function readGeneral(storage) {
  const head = await storage.findLatestHeadMarker(root);
  const entries = head ? [head] : [];
  const edits = new Map();
  for await (const entry of pages(cursor => storage.scanEntries({ conversationId: root, order: "ascending", minEntryId: head?.head }, 256, cursor))) {
    for (const edit of entry.edits ?? []) edits.set(edit.target, edit);
    if (entry.head === undefined) entries.push(entry);
  }
  return entries.flatMap(entry => {
    const edit = edits.get(entry.id);
    if (edit?.action === "omit") return [];
    if (edit?.action === "replace") return edit.messages;
    if (["skoob.history", "skoob.input"].includes(entry.kind) && entry.data?.message) return [entry.data.message];
    if (entry.kind === "pi.user" && entry.model?.[0]?.content === continuation) return [{ role: "system", content: "", sections: { skoob_continuation: continuation }, timestamp: entry.model[0].timestamp }];
    return entry.model ?? [];
  });
}

function covered(message, stored) {
  if (isDeepStrictEqual(message, stored)) return true;
  if (message.role !== "assistant" || !message.responseId || stored.responseId !== message.responseId) return false;
  const { content, ...rest } = message;
  const { content: later, ...laterRest } = stored;
  return Array.isArray(content) && Array.isArray(later) && isDeepStrictEqual(rest, laterRest)
    && isDeepStrictEqual(content, later.slice(0, content.length));
}

async function migrateGeneral(db, scope, storage) {
  const messages = await readGeneral(storage);
  if (!messages.length) return;
  const { rows: runs } = await db.query(`SELECT slug,status,checkpoint,created_at,updated_at FROM agent_run
    WHERE 'general:' || owner_id || ':' || session_id=$1 FOR UPDATE`, [scope]);
  const { rows: inputs } = await db.query(`SELECT message_id,run_id FROM agent_input
    WHERE 'general:' || owner_id || ':' || session_id=$1`, [scope]);
  const histories = runs.flatMap(r => [...(r.checkpoint.messages ?? []), ...(r.checkpoint.historyAppend?.messages ?? [])]);
  let run;
  const tails = new Map();
  for (const [index, m] of messages.entries()) {
    if (m.role === "system") continue;
    if (m.role === "user" && (m.generalRunId || m.generalMessageId)) {
      const input = inputs.find(i => i.message_id === m.generalMessageId);
      if (input && m.generalRunId && input.run_id !== m.generalRunId) throw new Error("Pi input ownership changed: " + scope);
      run = runs.find(r => r.slug === (m.generalRunId || input?.run_id));
    }
    if (histories.some(stored => covered(m, stored))) continue;
    if (run && m.role === "toolResult" && m.details?.status === "waiting_external") {
      const stepKey = "call-sha256:" + createHash("sha256").update(m.toolCallId).digest("hex");
      const { rows } = await db.query(`SELECT receipt FROM agent_tool_call WHERE run_id=$1 AND tool=$2
        AND (logical_step_key IN ($3,$4) OR slug=$3) AND status IN ('succeeded','failed','cancelled')`, [run.slug,m.toolName,m.toolCallId,stepKey]);
      if (rows.some(r => r.receipt && histories.some(h => h.toolCallId === m.toolCallId && h.toolName === m.toolName
        && isDeepStrictEqual(h.content, r.receipt.content) && isDeepStrictEqual(h.details, r.receipt.details)))) continue;
    }
    const history = run?.checkpoint.messages ?? [];
    const lastUser = history.findLast(h => h.role === "user" && h.generalRunId);
    const canRestore = run?.status === "cancelled" && lastUser?.generalRunId === run.slug
      && inputs.some(i => i.run_id === run.slug && i.message_id === lastUser.generalMessageId)
      && m.role === "assistant" && m.stopReason === "aborted" && m.content?.length
      && m.content.every(p => p.type === "text" || p.type === "thinking")
      && m.timestamp >= new Date(run.created_at).getTime() && m.timestamp <= new Date(run.updated_at).getTime();
    if (!canRestore) throw new Error("旧 Pi 会话存在未对账消息，原记录已保留：" + scope + " #" + index);
    if (!tails.has(run)) {
      let matched = 0;
      for (const earlier of messages.slice(0,index)) if (isDeepStrictEqual(earlier,history[matched])) matched++;
      if (matched !== history.length) throw new Error("Pi checkpoint order changed: " + scope);
      tails.set(run, []);
    }
    tails.get(run).push(m);
  }
  for (const [r,tail] of tails) {
    const merged = [...(r.checkpoint.messages ?? []), ...tail];
    await db.query(`UPDATE agent_run SET checkpoint=jsonb_set(checkpoint,'{messages}',$2::jsonb), revision=revision+1 WHERE slug=$1`, [r.slug, JSON.stringify(merged)]);
  }
}

// Called on the same leased connection and transaction as the unmodified SQL 218.
// Every original commit must replay before its scope can authorize retirement.
export async function convertLegacyPi(db) {
  const { rows: exists } = await db.query("SELECT to_regclass(format('%I.agent_durable_runtime',current_schema())) AS source");
  if (!exists[0].source) return;
  await db.query("LOCK TABLE agent_durable_runtime, agent_durable_commit IN ACCESS EXCLUSIVE MODE");
  const { rows: scopes } = await db.query("SELECT id,scope,revision,updated_at FROM agent_durable_runtime ORDER BY id");
  if (!scopes.length) return;
  const invalid = await db.query(`SELECT r.scope FROM agent_durable_runtime r
    LEFT JOIN agent_durable_commit c ON c.runtime_id=r.id GROUP BY r.id HAVING count(c.id)<>r.revision LIMIT 1`);
  if (invalid.rows.length) throw new Error("Pi WAL 提交数与版本不符：" + invalid.rows[0].scope);
  await db.query("CREATE TEMP TABLE pi_converted_scopes(scope text PRIMARY KEY, revision bigint NOT NULL) ON COMMIT DROP");
  for (const item of scopes) {
    const storage = new MemoryStorage();
    try {
      let seq = 0;
      while (seq < Number(item.revision)) {
        const { rows } = await db.query("SELECT seq,writes FROM agent_durable_commit WHERE runtime_id=$1 AND seq>$2 ORDER BY seq LIMIT 256", [item.id,seq]);
        if (!rows.length) throw new Error("Pi WAL 缺少提交：" + item.scope);
        for (const row of rows) {
          if (Number(row.seq) !== ++seq || seq > Number(item.revision)) throw new Error("Pi WAL 版本不连续：" + item.scope);
          storage.prepareCommit(JSON.parse(row.writes), seq).apply();
        }
      }
      if (item.scope.startsWith("general:")) {
        if (seq > 0) await migrateGeneral(db, item.scope, storage);
      }
      else {
        const { state } = await convertDomain({ scope: item.scope, storage, root });
        if (state !== null) {
          const {rows} = await db.query(`INSERT INTO agent_runtime_state(scope,state,updated_at) VALUES($1,$2::jsonb,$3)
            ON CONFLICT(scope) DO UPDATE SET scope=EXCLUDED.scope WHERE agent_runtime_state.state=EXCLUDED.state RETURNING scope`,
          [item.scope, JSON.stringify(state), item.updated_at]);
          if (!rows.length) throw new Error("已存在不同的 Pi 检查点，原记录已保留：" + item.scope);
        }
      }
      await db.query("INSERT INTO pi_converted_scopes VALUES ($1,$2)", [item.scope,item.revision]);
    } finally { await storage.close(); }
  }
}
