import { PGlite } from "@electric-sql/pglite";
import { DEFAULT_SOUL_SEQUENCE, personaAssessmentBasis, personaStageLabel, PERSONA_CAPABILITIES } from "@skoob/engine-contracts";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readAgentExperience, retainAgentExperience } from "../agent-memory/experience.js";
import { recordSimulationMemory } from "../agent-memory/sink.js";
import { __setPoolForTest } from "../db/pool.js";
import * as agents from "../db/agent-store.js";
import * as avatars from "../db/user-store.js";
import { SoulEngine, type SoulIdentity } from "../agent-memory/soul.js";
import { assertBotBookAccess, runWithBotBooks } from "../db/bot-book-access.js";

let database: PGlite;
let pool: Pool;

beforeAll(async () => {
  database = await PGlite.create({ dataDir: "memory://" });
  await database.exec(`CREATE TABLE book (id BIGSERIAL PRIMARY KEY, slug TEXT UNIQUE, owner_user_id TEXT);
    CREATE TABLE agent_run (id BIGSERIAL PRIMARY KEY, status TEXT, checkpoint JSONB);`);
  for (const name of ["106_agent_memory", "111_agent_memory_index_worker", "194_soul_subject", "195_soul_preferences"]) {
    await database.exec(await readFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), "utf8"));
  }
  await database.exec("ALTER TABLE soul_subject ADD COLUMN living_state JSONB NOT NULL DEFAULT '{}'");
  const query = async (sql: string, parameters?: unknown[]) => {
    const result = await database.query(sql, parameters);
    return { rows: result.rows, rowCount: result.rows.length || result.affectedRows || 0 };
  };
  pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
});
afterAll(async () => { await database?.close(); });

function fixture(automaticPromotion = false) {
  const owner = randomUUID();
  const ref = { namespace: "user_assistant" as const, uid: randomUUID() };
  const identity: SoulIdentity = { name: "原个人智能体", persona: "先读回依据", kind: "user", profile: {} };
  const sequences = { list: async () => [DEFAULT_SOUL_SEQUENCE] };
  const runtime = { engine: "pi" as const, scheduler: "pi-worker" as const, host: "Pi",
    tools: ["read_attachment"], durableTasks: true, feedback: true };
  const host = {
    automaticPromotion,
    async identity(ownerId: string) {
      if (ownerId !== owner) throw new Error("原身份仅当前账号可见");
      return identity;
    },
    async inspect() { return runtime; },
  };
  return { owner, ref, identity, runtime, host, sequences, soul: new SoulEngine(pool, sequences, host) };
}

describe("Pi Soul sequence and original evidence store", () => {
  it("reevaluates original evidence through stages 1–3 and promotes a 90-point character to a quiet fourth stage", async () => {
    const { owner, ref, identity, soul } = fixture(true);
    identity.novelPlotWeight = 89;
    expect(await soul.refreshGrowth(owner, ref)).toMatchObject({ stage: 1, botStatus: "candidate", enabled: false,
      configuration: { promotion: { source: "evidence", plotWeight: 89 } } });
    const basis = personaAssessmentBasis({ ...identity.profile, name: identity.name, persona: identity.persona });
    const assess = (checks: string[]) => {
      identity.profile = { capabilityAssessment: { basis, checks, evidenceRef: "real-work-fixture", assessedAt: new Date().toISOString() } };
    };
    assess(["task", "context"]);
    expect(await soul.refreshGrowth(owner, ref)).toMatchObject({ stage: 2, enabled: false });
    assess(Object.keys(PERSONA_CAPABILITIES));
    expect(await soul.refreshGrowth(owner, ref)).toMatchObject({ stage: 3, enabled: false });
    identity.novelPlotWeight = 90;
    expect(await soul.refreshGrowth(owner, ref)).toMatchObject({ stage: 4, botStatus: "ready", enabled: false,
      configuration: { promotion: { source: "plot_weight", plotWeight: 90 } } });
    await soul.savePreferences(owner, { defaultSubjectId: ref.uid, enabledSubjectIds: [] });
    identity.novelPlotWeight = 89;
    expect(await soul.context(owner, ref.uid)).toMatchObject({ silent: true, state: { stage: 3, enabled: false } });
    expect((await soul.preferences(owner)).preferences.defaultSubjectId).toBeNull();
  });

  it("promotes builtin expert Bots straight to Stage 4 ready while preserving manual revoke semantics", async () => {
    const { owner, ref, identity, soul } = fixture(true);
    identity.builtinExpert = true;
    const ready = await soul.refreshGrowth(owner, ref);
    expect(ready).toMatchObject({
      stage: 4,
      botStatus: "ready",
      enabled: false,
      configuration: { promotion: { source: "builtin_expert" } },
    });
    const revoked = await soul.assemble(owner, ref, { authorizeStageFour: false });
    expect(revoked).toMatchObject({
      stage: 1,
      botStatus: "candidate",
      configuration: { promotion: { source: "evidence" } },
    });
  });

  it("keeps a manual fourth-stage grant over an automatic pass until the owner explicitly revokes it", async () => {
    const { owner, ref, identity, runtime, soul } = fixture(true);
    identity.novelPlotWeight = 65;
    runtime.feedback = false;
    expect(await soul.assemble(owner, ref, { authorizeStageFour: true })).toMatchObject({ stage: 1,
      configuration: { promotion: { source: "manual", manualGrant: { actorId: owner } }, missing: ["经历与反馈回写"] } });
    runtime.feedback = true;
    expect(await soul.refreshGrowth(owner, ref)).toMatchObject({ stage: 4, enabled: false });
    expect(await soul.assemble(owner, ref, { authorizeStageFour: false })).toMatchObject({ stage: 1, botStatus: "candidate",
      configuration: { promotion: { source: "evidence" } } });
    expect(await soul.refreshGrowth(owner, ref)).toMatchObject({ stage: 1, enabled: false });
  });

  it("preserves the original capability stage until the Pi host can actually run a Bot", async () => {
    const { owner, ref, runtime, soul } = fixture();
    expect(DEFAULT_SOUL_SEQUENCE.stages.map(stage => personaStageLabel(stage.stage)))
      .toEqual(["原型体", "觉醒者", "破界者", "终结者（Bot）"]);
    runtime.feedback = false;
    const candidate = await soul.assemble(owner, ref);
    expect(candidate).toMatchObject({ stage: 1, botStatus: "candidate", enabled: false, subject: ref });
    await expect(soul.enable(owner, ref.uid, true)).rejects.toThrow("尚未完成Bot装配");
    runtime.feedback = true;
    expect(await soul.assemble(owner, ref)).toMatchObject({ id: candidate.id, stage: 4, enabled: false, subject: ref });
    expect(await soul.context(owner, ref.uid)).toMatchObject({ silent: true });
  });

  it("persists activation and the default across engine instances without copying the original identity", async () => {
    const { owner, ref, soul, sequences, host } = fixture();
    await soul.assemble(owner, ref);
    const selected = await soul.savePreferences(owner, { defaultSubjectId: ref.uid, enabledSubjectIds: [] });
    expect(selected.preferences).toEqual({ defaultSubjectId: ref.uid, enabledSubjectIds: [ref.uid] });
    const reopened = new SoulEngine(pool, sequences, host);
    expect(await reopened.preferences(owner)).toEqual(selected);
    expect(await reopened.read(owner, ref.uid)).toMatchObject({ subject: ref, enabled: true });
    await expect(reopened.read("another-account", ref.uid)).rejects.toThrow("灵魂实例不存在");
    await reopened.enable(owner, ref.uid, false);
    expect((await reopened.preferences(owner)).preferences).toEqual({ defaultSubjectId: null, enabledSubjectIds: [] });
  });

  it("freezes the original working notes, retains the report exactly once, and recalls only the selected subject", async () => {
    const { owner, ref, identity, soul } = fixture();
    await soul.assemble(owner, ref);
    await soul.enable(owner, ref.uid, true);
    const first = await soul.writeBlock(owner, ref, "working-notes", { expectedRevision: null, content: "本轮先检查稿件来源" });
    const frozen = await soul.assembleContext(owner, ref);
    const next = await soul.writeBlock(owner, ref, "working-notes", { expectedRevision: first.revisionId, content: "新任务先检查分镜" });
    const history = await soul.blockHistory(owner, ref, "working-notes");
    expect(history.revisions.map(revision => revision.revisionId)).toEqual([next.revisionId, first.revisionId]);
    expect((await soul.assembleContext(owner, ref, { frozen })).stableText).toContain("本轮先检查稿件来源");
    expect((await soul.assembleContext(owner, ref, { frozen, includeLongTermMemory: false })).text).not.toContain("稿件来源");
    expect(await soul.retainSubject(owner, ref, "work-1", "已比对第一版分镜")).toMatchObject({ accepted: true });
    expect(await soul.retainSubject(owner, ref, "work-1", "已比对第一版分镜")).toMatchObject({ accepted: true });
    await soul.retainSubject(owner, { ...ref, uid: "peer-subject" }, "work-1", "另一个主体的私人经历");
    identity.name = "重新命名";
    const context = await soul.context(owner, ref.uid);
    expect(context.silent).toBe(false);
    if (context.silent) throw new Error("expected enabled Bot");
    expect(context.persona.systemPrompt).toContain("重新命名");
    expect(context.persona.systemPrompt).toContain("已比对第一版分镜");
    expect(context.persona.systemPrompt).not.toContain("另一个主体的私人经历");
    expect(context.experienceRevisions).toHaveLength(1);
  });

  it("sinks a participant avatar's theater DM into its own account and grants only public character reports to the book", async () => {
    const { owner, soul } = fixture();
    const bookId = `theater-${owner}`, participant = "participant", avatarUid = "avatar-uid", role = "role-uid";
    await database.query("INSERT INTO book(slug,owner_user_id) VALUES($1,$2)", [bookId, owner]);
    const bookScope = { ownerId: owner, domain: "book" as const, domainId: bookId, branchKey: "theater" };
    const roleContext = { ownerId: owner, bookId, branchKey: "theater", agentUid: role, taskId: "theater:legacy" };
    await retainAgentExperience(pool, roleContext, { ticketId: "legacy", title: "old", report: "legacy-mixed-dm" });
    __setPoolForTest(pool);
    vi.spyOn(avatars, "listBookParticipantAvatars").mockResolvedValue([{ uid: avatarUid, userId: participant, name: "avatar", plotWeight: 40 }] as never);
    vi.spyOn(agents, "listBookCast").mockResolvedValue([{ uid: role, name: "actor", plotWeight: 50, ownerUserId: "role-owner" }] as never);
    try {
      const result = await recordSimulationMemory({ bookId, runId: "room1", stage: "theater", llm: { chatJson: async () => ({}) },
        trajectory: { agent_configs: [{ agent_uid: role, name: "actor" }, { agent_uid: avatarUid, name: "avatar" }],
          actions: [{ agent_uid: role, action_type: "create_post", action_args: { content: "public-line" } }],
          dm_log: { messages: [
            { sender_uid: avatarUid, receiver_uid: role, content: "avatar-private-dm" },
            { sender_uid: role, receiver_uid: avatarUid, content: "role-private-dm" },
          ] } } });
      expect(result.memoryItems).toBe(3);
      expect((await readAgentExperience(pool, { ...roleContext, ownerId: "role-owner", memoryScope: {
        ownerId: "role-owner", domain:"user", domainId:"role-owner", branchKey:`theater:${bookId}`,
      } })).recall).toContain("role-private-dm");
      const avatarContext = { ownerId: participant, taskId: "recall", bookId, branchKey: "theater", namespace: "user_assistant" as const, agentUid: avatarUid };
      const privateRead = await readAgentExperience(pool, avatarContext);
      expect(privateRead.scope).toMatchObject({ ownerId: participant, domain: "user", domainId: participant });
      expect(privateRead.recall).toContain("avatar-private-dm");
      expect((await readAgentExperience(pool, { ...avatarContext, ownerId: owner })).recall).toBe("");
      const bookRead = await readAgentExperience(pool, roleContext);
      expect(bookRead.recall).toContain("public-line");
      expect(bookRead.recall).not.toContain("private-dm");
      expect(bookRead.recall).not.toContain("legacy-mixed-dm");
      expect(await soul.memory.listSources(bookScope, undefined, "avatar-task:")).toEqual([]);
      const series = await soul.memory.readRevisionSeries(bookScope, [`agent:${role}:experience`]);
      expect(series.some(item => item.content.includes("public-line"))).toBe(true);
      expect(JSON.stringify(series)).not.toContain("legacy-mixed-dm");
      const oldKey = (await database.query<{logical_key: string}>(`SELECT logical_key FROM agent_memory_items
        WHERE accepted_revision=(SELECT slug FROM agent_memory_revisions WHERE content LIKE '%legacy-mixed-dm%')`)).rows[0]!.logical_key;
      expect((await soul.memory.snapshot(bookScope, [oldKey])).memories).toEqual([]);
      expect(await soul.memory.history(bookScope, oldKey)).toEqual([]);
    } finally {
      __setPoolForTest(null);
      vi.restoreAllMocks();
    }
  });

  it("projects only the current scope's dreams and ignores unscoped legacy summaries and checkpoints", async () => {
    const { owner, ref, sequences, host } = fixture();
    const book = { kind: "book" as const, bookId: `story-${owner}` };
    const personal = { ownerId: owner, domain: "user" as const, domainId: owner, branchKey: "main" };
    const bookScope = { ownerId: owner, domain: "book" as const, domainId: book.bookId, branchKey: "main" };
    let bound = true;
    const soul = new SoulEngine(pool, sequences, { ...host, bookBindings: async () => bound ? [book.bookId] : [],
      memoryScope: async (_owner, _ref, ctx) => ctx?.kind === "book" ? bookScope : personal });
    await database.query("INSERT INTO book(slug,owner_user_id) VALUES($1,$2)", [book.bookId, owner]);
    await soul.assemble(owner, ref);
    await database.query("UPDATE soul_subject SET living_state=$2 WHERE owner_id=$1", [owner, { dreaming: { summary: "legacy-secret" } }]);
    const before = await soul.assembleContext(owner, ref);
    expect(before.text).not.toContain("legacy-secret");
    const legacyFrozen = { ...before, variableText: "earlier\n活体记忆巩固摘要（增量沉淀，不覆盖原著正史）：\nlegacy-secret", text: "legacy-secret" };
    expect((await soul.assembleContext(owner, ref, { frozen: legacyFrozen })).text).not.toContain("legacy-secret");
    await soul.retainSubject(owner, ref, "story-work", "book-only-report", "ticket", false, book);
    const inBook = await soul.assembleContext(owner, ref, { contextRef: book });
    expect(inBook.dreamScope).toEqual(bookScope);
    expect((await soul.subjects.readLivingOverlay(owner, ref, bookScope))?.dreaming).toMatchObject({ consolidatedCount: 1 });
    expect((await soul.assembleContext(owner, ref)).text).not.toContain("book-only-report");
    await soul.retainSubject(owner, ref, "personal-work", "personal-only-report");
    const personalView = await soul.assembleContext(owner, ref);
    expect(personalView.dreamScope).toEqual(personal);
    expect(personalView.text).not.toContain("book-only-report");
    const bookView = await soul.assembleContext(owner, ref, { contextRef: book });
    expect(bookView.text).not.toContain("personal-only-report");
    bound = false;
    expect((await soul.assembleContext(owner, ref)).text).not.toContain("book-only-report");
    expect((await soul.assembleContext(owner, ref, { contextRef: book })).dreamScope).toBeUndefined();
  });

  it("narrows nested Bot work to bound books and leaves ordinary Pi access unchanged", () => {
    runWithBotBooks(["first"], () => {
      expect(() => assertBotBookAccess("first")).not.toThrow();
      expect(() => assertBotBookAccess("second")).toThrow("未绑定");
      runWithBotBooks(["first", "second"], () => expect(() => assertBotBookAccess("second")).toThrow("未绑定"));
    });
    expect(() => assertBotBookAccess("second")).not.toThrow();
  });
});
