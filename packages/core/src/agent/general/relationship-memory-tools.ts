import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { Type, type TSchema } from "@sinclair/typebox";
import { generalTextResult, type GeneralCapability } from "./tools.js";
import type { GeneralRunLease } from "../../db/general-agent-store.js";

const Entry = z.object({ scope: z.enum(["user", "object", "relationship", "event", "hypothesis"]), subjectId: z.string().min(1).max(80),
  field: z.string().min(1).max(80), value: z.string().min(1).max(200), occurredAt: z.string().max(40).default(""),
  confidence: z.enum(["low", "medium", "high"]), sourceType: z.enum(["user_statement", "user_report", "model_inference", "tool"]),
  quote: z.string().min(1).max(200) }).strict();
type Entry = z.infer<typeof Entry> & { sourceRef: string; updatedAt: string };
type State = { enabled: boolean; paused: boolean; entries: Entry[]; history: { id: string; before: Entry[]; after: Entry[] }[]; commands: string[]; controlQuestionId?: string };
const empty = (): State => ({ enabled: false, paused: false, entries: [], history: [], commands: [] });
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const entryKey = (entry: Entry) => JSON.stringify([entry.scope, entry.subjectId, entry.field, entry.scope === "event" ? entry.occurredAt : ""]);
const view = (state: State) => hash([state.enabled, state.paused, state.entries]);
async function readState(pool: Pool, ownerId: string): Promise<State> {
  const row = (await pool.query("SELECT profile_extra->'relationshipMemory' AS memory FROM user_assistant WHERE owner_user_id=$1", [ownerId])).rows[0];
  return row?.memory ?? empty();
}
export async function relationshipMemoryView(pool: Pool, ownerId: string) { return view(await readState(pool, ownerId)); }
const Control = z.object({ action: z.enum(["enable", "pause", "resume", "undo", "forget", "revoke", "delete", "clear"]),
  subjectId: z.string().min(1).max(80).optional(), operationId: z.string().optional(), questionId: z.string().optional() }).strict()
  .refine(args => args.action !== "forget" || args.subjectId, "忘记对象需要准确代号");
const questionText = (action: string, subjectId?: string) => action === "enable"
  ? "是否允许狗头军师在当前 Skoob 运行环境按你的账号保存精简关系档案？同意后自动更新并提示变化，可查看、暂停、撤销和删除。"
  : `确认${action === "forget" ? `永久忘记对象 ${subjectId}` : action === "clear" ? "清空全部关系档案" : action === "delete" ? "撤回同意并永久删除关系档案" : "撤回关系记忆同意并保留资料"}？`;

/** 原版五类关系档案复用个人助手私有行，不创建第二个数据库或共享关系库。 */
export function createRelationshipMemoryTools(pool: Pool, lease: GeneralRunLease, host: {
  assertActive(): Promise<unknown>; question(input: { callId: string; question: string; options: string[] }): Promise<{ questionId: string }>;
}): GeneralCapability[] {
  const tool = (name: string, description: string, parameters: TSchema, schema: z.ZodTypeAny, effect: "read" | "private_write", execute: (args: any, callId: string) => Promise<unknown>): GeneralCapability => ({
    available: true, effect, replaySafe: true, tool: { name, label: description.split("。")[0]!, description,
      parameters,
      execute: async (callId, raw, signal) => { signal?.throwIfAborted(); await host.assertActive(); return generalTextResult(await execute(schema.parse(raw), callId)); } },
  });
  async function read() {
    return readState(pool, lease.ownerId);
  }
  async function change(callId: string, transform: (state: State) => unknown, initialize = false) {
    const command = hash([lease.id, callId]);
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const active = await db.query("SELECT slug FROM agent_run WHERE slug=$1 AND owner_id=$2 AND status='running' AND NOT cancel_requested AND lease_owner=$3 AND lease_epoch=$4 AND lease_until>clock_timestamp() FOR UPDATE", [lease.id, lease.ownerId, lease.worker, lease.epoch]);
      if (!active.rowCount) throw new Error("RELATIONSHIP_MEMORY_RUN_INACTIVE");
      // 首次授权只建立私有存储容器，不生成画像、不启用个人助手；已有设置不覆盖。
      if (initialize) await db.query(`INSERT INTO user_assistant(uid,owner_user_id,name,status)
        VALUES(encode(sha256(('user-avatar:' || $1)::bytea),'hex'),$1,'我的智能体','archived')
        ON CONFLICT(owner_user_id) DO NOTHING`, [lease.ownerId]);
      const row = (await db.query("SELECT id,profile_extra->'relationshipMemory' AS memory FROM user_assistant WHERE owner_user_id=$1 FOR UPDATE", [lease.ownerId])).rows[0];
      if (!row) throw new Error("RELATIONSHIP_MEMORY_DISABLED");
      const state: State = row.memory ?? empty();
      if (state.commands.includes(command)) { await db.query("COMMIT"); return { status: "unchanged", operationId: command, memoryView: view(state) }; }
      const result = transform(state);
      state.commands = [...state.commands, command].slice(-20);
      await db.query("UPDATE user_assistant SET profile_extra=jsonb_set(profile_extra,'{relationshipMemory}',$2::jsonb),updated_at=now() WHERE id=$1", [row.id, JSON.stringify(state)]);
      await db.query("COMMIT");
      return { status: "succeeded", operationId: command, memoryView: view(state), ...result as object };
    } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  }
  return [
    tool("relationship_memory_status", "检查关系记忆状态。默认关闭，首次必须明确同意，存储归当前账号及运行环境。", Type.Object({}, { additionalProperties: false }), z.object({}).strict(), "read", async () => {
      const state = await read(); return { enabled: state.enabled, paused: state.paused, entries: state.entries.length, memoryView: view(state) };
    }),
    tool("read_relationship_memory", "按当前对象读取关系档案。context只返回用户档案、当前对象快照、最近8个事件和5个假设；show用于本人查看。暂停或撤回后停止召回。", Type.Object({ subjectId: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
      mode: Type.Optional(Type.Union([Type.Literal("context"), Type.Literal("show")])), cursor: Type.Optional(Type.Integer({ minimum: 0 })), maxChars: Type.Optional(Type.Integer({ minimum: 500, maximum: 8000 })) }, { additionalProperties: false }), z.object({
      subjectId: z.string().min(1).max(80).optional(), mode: z.enum(["context", "show"]).default("context"), cursor: z.number().int().nonnegative().default(0), maxChars: z.number().int().min(500).max(8000).default(4000),
    }).strict(), "read", async args => {
      const state = await read();
      if (args.mode === "context" && (!state.enabled || state.paused)) return { status: "disabled", entries: [], memoryView: view(state) };
      if (args.mode === "context" && !args.subjectId) return { status: "needs_subject", entries: [] };
      const matching = state.entries.filter(entry => args.mode === "show" ? !args.subjectId || entry.subjectId === args.subjectId
        : entry.scope === "user" || entry.subjectId === args.subjectId);
      const selected = args.mode === "show" ? matching : [...matching.filter(entry => !["event", "hypothesis"].includes(entry.scope)),
        ...matching.filter(entry => entry.scope === "event").slice(-8), ...matching.filter(entry => entry.scope === "hypothesis").slice(-5)];
      const entries: Entry[] = []; let chars = 2;
      for (const entry of selected.slice(args.cursor)) { const size = JSON.stringify(entry).length + 1; if (chars + size > args.maxChars) break; entries.push(entry); chars += size; }
      return { entries, memoryView: view(state), truncated: args.cursor + entries.length < selected.length,
        nextCursor: args.cursor + entries.length < selected.length ? args.cursor + entries.length : null,
        ...(!entries.length && selected[args.cursor] ? { requiredChars: JSON.stringify(selected[args.cursor]).length + 2 } : {}) };
    }),
    tool("update_relationship_memory", "同意后更新一条有依据的关系档案。事实须引用用户原话，材料只能形成事件或假设；模型推断仅可写hypothesis。值最多200字，评分必须是本人给出的0–100，未知不写。成功后告知变化及撤销方式。", Type.Object({
      scope: Type.Union([Type.Literal("user"), Type.Literal("object"), Type.Literal("relationship"), Type.Literal("event"), Type.Literal("hypothesis")]),
      subjectId: Type.String({ minLength: 1, maxLength: 80 }), field: Type.String({ minLength: 1, maxLength: 80 }), value: Type.String({ minLength: 1, maxLength: 200 }),
      occurredAt: Type.Optional(Type.String({ maxLength: 40 })), confidence: Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]),
      sourceType: Type.Union([Type.Literal("user_statement"), Type.Literal("user_report"), Type.Literal("model_inference"), Type.Literal("tool")]), quote: Type.String({ minLength: 1, maxLength: 200 }),
    }, { additionalProperties: false }), Entry, "private_write", async (args, callId) => {
      const rows = (await pool.query("SELECT message_id,payload FROM agent_input WHERE owner_id=$1 AND session_id=$2 ORDER BY created_at DESC", [lease.ownerId, lease.sessionId])).rows;
      const source = rows.find(row => row.payload.parts.some((part: { type: string; text?: string }) => part.type === "text" && part.text?.includes(args.quote)));
      let sourceRef: string;
      if (source) sourceRef = `general-input:${lease.sessionId}:${source.message_id}`;
      else {
        if (!["event", "hypothesis"].includes(args.scope) || !["tool", "model_inference"].includes(args.sourceType)) throw new Error("RELATIONSHIP_MEMORY_EVIDENCE_MISSING");
        const calls = (await pool.query("SELECT slug,receipt FROM agent_tool_call WHERE run_id=$1 AND status='succeeded' AND tool=ANY($2::text[])", [lease.id,
          ["read_attachment", "search_attachment", "analyze_relationship_trend", ...(args.scope === "hypothesis" ? ["read_skill_resource"] : [])]])).rows;
        const quote = JSON.stringify(args.quote).slice(1, -1);
        const call = calls.find(row => JSON.stringify(row.receipt?.details ?? {}).includes(quote) || row.receipt?.content?.some((part: { type: string }) => part.type === "image"));
        if (!call) throw new Error("RELATIONSHIP_MEMORY_EVIDENCE_MISSING");
        sourceRef = `general-tool:${call.slug}`;
      }
      if (args.sourceType === "model_inference" && args.scope !== "hypothesis") throw new Error("RELATIONSHIP_MEMORY_INFERENCE_NOT_FACT");
      if (args.scope === "user" && args.sourceType !== "user_statement") throw new Error("RELATIONSHIP_MEMORY_USER_NOT_EXPLICIT");
      if (args.sourceType === "tool" && !["event", "hypothesis"].includes(args.scope)) throw new Error("RELATIONSHIP_MEMORY_TOOL_NOT_FACT");
      if (args.scope === "hypothesis" && !args.confidence) throw new Error("RELATIONSHIP_MEMORY_CONFIDENCE_MISSING");
      if (["mbti", "subjective_score"].includes(args.field) && (args.sourceType === "model_inference" || !args.quote.toUpperCase().includes(args.value.toUpperCase()))) throw new Error("RELATIONSHIP_MEMORY_FIELD_NOT_STATED");
      if (args.field === "subjective_score" && (!/^\d+(?:\.\d+)?$/.test(args.value) || Number(args.value) > 100)) throw new Error("RELATIONSHIP_MEMORY_SCORE_INVALID");
      return change(callId, state => {
        if (!state.enabled || state.paused) throw new Error("RELATIONSHIP_MEMORY_DISABLED");
        const id = hash([lease.id, callId]), previous = new Map(state.entries.map(entry => [entryKey(entry), entry]));
        state.entries = state.entries.filter(entry => !(entry.scope === args.scope && entry.subjectId === args.subjectId && entry.field === args.field && (args.scope !== "event" || entry.occurredAt === args.occurredAt)));
        state.entries.push({ ...args, sourceRef, updatedAt: new Date().toISOString() });
        for (const [scope, max] of [["event", 20], ["hypothesis", 5]] as const) {
          const matching = state.entries.filter(entry => entry.scope === scope && entry.subjectId === args.subjectId);
          const prune = new Set(matching.slice(0, Math.max(0, matching.length - max))); state.entries = state.entries.filter(entry => !prune.has(entry));
        }
        state.entries = state.entries.slice(-200);
        const current = new Map(state.entries.map(entry => [entryKey(entry), entry]));
        const before = [...previous.values()].filter(entry => JSON.stringify(current.get(entryKey(entry))) !== JSON.stringify(entry));
        const after = state.entries.filter(entry => JSON.stringify(previous.get(entryKey(entry))) !== JSON.stringify(entry));
        state.history = [...state.history, { id, before, after }].slice(-20);
        return { changed: `${args.subjectId} · ${args.field}：${args.value}`, undo: "告诉我撤销刚才的记忆" };
      });
    }),
    tool("control_relationship_memory", "开启、暂停、恢复、撤销、忘记对象、撤回或删除档案。enable/forget/revoke/delete/clear先返回真实确认问题；用户选择确认后以同一action/subjectId和questionId再次调用。不得假装已确认。undo可指定operationId。", Type.Object({
      action: Type.Union(["enable", "pause", "resume", "undo", "forget", "revoke", "delete", "clear"].map(action => Type.Literal(action))),
      subjectId: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })), operationId: Type.Optional(Type.String()), questionId: Type.Optional(Type.String()),
    }, { additionalProperties: false }), Control, "private_write", async (args, callId) => {
      if (["enable", "forget", "revoke", "delete", "clear"].includes(args.action)) {
        const question = questionText(args.action, args.subjectId);
        if (!args.questionId) return { status: "waiting_user", ...await host.question({ callId, question, options: ["确认", "取消"] }), question, options: ["确认", "取消"] };
        const run = (await pool.query("SELECT checkpoint FROM agent_run WHERE slug=$1 AND owner_id=$2", [lease.id, lease.ownerId])).rows[0];
        const approval = run?.checkpoint.question;
        if (approval?.questionId !== args.questionId || approval.question !== question || approval.state !== "answered" || approval.selectedOption !== 0) throw new Error("RELATIONSHIP_MEMORY_NOT_CONFIRMED");
      }
      return change(callId, state => {
        if (args.questionId && state.controlQuestionId === args.questionId) return { replayed: true };
        if (args.questionId) state.controlQuestionId = args.questionId;
        switch (args.action) {
          case "enable": state.enabled = true; state.paused = false; break;
          case "pause": state.paused = true; break;
          case "resume": if (!state.enabled) throw new Error("RELATIONSHIP_MEMORY_CONSENT_REQUIRED"); state.paused = false; break;
          case "revoke": state.enabled = false; break;
          case "delete": state.enabled = false; state.entries = []; state.history = []; break;
          case "clear": state.entries = []; state.history = []; break;
          case "forget": state.entries = state.entries.filter(entry => entry.subjectId !== args.subjectId); state.history = []; break;
          case "undo": {
            const prior = args.operationId ? state.history.find(operation => operation.id === args.operationId) : state.history.at(-1);
            if (!prior) throw new Error("RELATIONSHIP_MEMORY_NOTHING_TO_UNDO");
            const affected = new Set([...prior.before, ...prior.after].map(entryKey));
            state.entries = [...state.entries.filter(entry => !affected.has(entryKey(entry))), ...prior.before];
            state.history = state.history.filter(operation => operation.id !== prior.id); break;
          }
        }
        return { enabled: state.enabled, paused: state.paused, entries: state.entries.length };
      }, args.action === "enable");
    }),
  ];
}
