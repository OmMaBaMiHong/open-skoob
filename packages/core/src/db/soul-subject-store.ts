import type { Pool as MemoryDatabase, PoolClient as MemoryDatabaseClient } from "pg";
import type { SoulConfiguration, SoulPromotion, SoulSubject, SoulSubjectRef, SoulPreferences, SoulPreferencesView } from "@skoob/engine-contracts";
import type { MemoryScope } from "@skoob/memory/contracts";
import { GeneralAgentError } from "./general-agent-events.js";

type LivingOverlay = { emotion: unknown; dreaming: unknown };
function dreamScopeKey(scope: MemoryScope): string {
  return JSON.stringify([scope.ownerId, scope.domain, scope.domainId, scope.branchKey]);
}

const columns = `id::text,owner_id,subject_namespace,subject_uid,name,sequence_id,sequence_version,
  evolution_stage,bot_status,enabled,revision,memory_revision,configuration`;
function subject(row: Record<string, any>): SoulSubject {
  return { id: row.id, ownerId: row.owner_id, subject: { namespace: row.subject_namespace, uid: row.subject_uid },
    name: row.name, sequenceId: row.sequence_id, sequenceVersion: row.sequence_version, stage: row.evolution_stage,
    botStatus: row.bot_status, enabled: row.enabled, revision: Number(row.revision),
    memoryRevision: row.memory_revision, configuration: row.configuration };
}
export class SoulSubjectStore {
  constructor(readonly pool: MemoryDatabase) {}
  private async transaction<T>(action: (db: MemoryDatabaseClient) => Promise<T>, readOnly = false): Promise<T> {
    const db = await this.pool.connect();
    try { await db.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
      const result = await action(db); await db.query("COMMIT"); return result;
    } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  }
  private async lockPreferences(db: MemoryDatabaseClient, ownerId: string) {
    await db.query("INSERT INTO soul_preferences(owner_id) VALUES($1) ON CONFLICT(owner_id) DO NOTHING", [ownerId]);
    await db.query("SELECT id FROM soul_preferences WHERE owner_id=$1 FOR UPDATE", [ownerId]);
  }
  private async selection(db: MemoryDatabaseClient, ownerId: string): Promise<SoulPreferencesView> {
    const preference = (await db.query<{ default_subject_id: string | null; revision: string }>(
      "SELECT default_subject_id::text,revision::text FROM soul_preferences WHERE owner_id=$1", [ownerId])).rows[0];
    const result = await db.query(`SELECT id::text,name,subject_namespace,subject_uid,sequence_id,sequence_version,enabled,
      configuration->'sequence'->>'name' AS sequence_name,configuration->'sequence'->'stages'->3->>'label' AS stage_label,
      configuration->'promotion' AS promotion
      FROM soul_subject WHERE owner_id=$1 AND evolution_stage=4 AND bot_status='ready' ORDER BY id`, [ownerId]);
    // 对外以 subject uid 为稳定标识；数字行号只留在库内（行号会变，uid 不会）。
    const numericToUid = new Map(result.rows.map(row => [row.id as string, row.subject_uid as string]));
    const bots = result.rows.map(row => ({ id: row.subject_uid as string, name: row.name as string,
      subject: { namespace: row.subject_namespace, uid: row.subject_uid }, sequenceId: row.sequence_id,
      sequenceVersion: row.sequence_version, sequenceName: row.sequence_name, stageLabel: row.stage_label, enabled: row.enabled,
      stage: 4 as const, promotion: (row.promotion ?? { source: "previous" }) as SoulPromotion }));
    const chosen = preference?.default_subject_id != null ? numericToUid.get(preference.default_subject_id) ?? null : null;
    return { revision: Number(preference?.revision ?? 0), preferences: { defaultSubjectId: bots.some(bot => bot.id === chosen && bot.enabled) ? chosen : null,
      enabledSubjectIds: bots.filter(bot => bot.enabled).map(bot => bot.id) }, bots };
  }
  preferences(ownerId: string) { return this.transaction(db => this.selection(db, ownerId), true); }
  async defaultSubjectId(ownerId: string): Promise<string | null> {
    const result = await this.pool.query<{ id: string | null }>("SELECT default_subject_id::text AS id FROM soul_preferences WHERE owner_id=$1", [ownerId]);
    return result.rows[0]?.id ?? null;
  }
  async savePreferences(ownerId: string, input: SoulPreferences): Promise<SoulPreferencesView> {
    const ids = [...new Set([...input.enabledSubjectIds, ...(input.defaultSubjectId ? [input.defaultSubjectId] : [])])];
    return this.transaction(async db => {
      await this.lockPreferences(db, ownerId);
      // 输入是 uid（或历史数字行号）——先解析成行号再校验与写入。
      const selected = await db.query(`SELECT id::text,evolution_stage,bot_status,subject_uid FROM soul_subject
        WHERE owner_id=$1 AND (subject_uid=ANY($2::text[]) OR id::text=ANY($2::text[])) ORDER BY id FOR UPDATE`, [ownerId, ids]);
      if (selected.rows.length !== ids.length) throw new GeneralAgentError("SOUL_NOT_FOUND", "所选Bot不存在或不属于当前工作台", 404);
      if (selected.rows.some(row => row.evolution_stage !== 4 || row.bot_status !== "ready")) {
        throw new GeneralAgentError("SOUL_BOT_NOT_READY", "所选主体尚未完成Bot装配", 409);
      }
      const numericIds = selected.rows.map(row => row.id);
      const defaultRow = input.defaultSubjectId ? selected.rows.find(row => row.subject_uid === input.defaultSubjectId || row.id === input.defaultSubjectId) : undefined;
      await db.query(`UPDATE soul_subject SET enabled=(id=ANY($2::bigint[])),revision=revision+1,updated_at=now()
        WHERE owner_id=$1 AND enabled IS DISTINCT FROM (id=ANY($2::bigint[]))`, [ownerId, numericIds]);
      await db.query(`UPDATE soul_preferences SET default_subject_id=$2,revision=revision+1,updated_at=now() WHERE owner_id=$1`,
        [ownerId, defaultRow?.id ?? null]);
      return this.selection(db, ownerId);
    });
  }
  async get(ownerId: string, ref: SoulSubjectRef): Promise<SoulSubject | null> {
    const result = await this.pool.query(`SELECT ${columns} FROM soul_subject
      WHERE owner_id=$1 AND subject_namespace=$2 AND subject_uid=$3`, [ownerId, ref.namespace, ref.uid]);
    return result.rows[0] ? subject(result.rows[0]) : null;
  }
  async byUid(ownerId: string, uid: string): Promise<SoulSubject | null> {
    return await this.get(ownerId, { namespace: "agent", uid }) ?? this.get(ownerId, { namespace: "user_assistant", uid });
  }
  async byId(ownerId: string, id: string): Promise<SoulSubject | null> {
    const result = await this.pool.query(`SELECT ${columns} FROM soul_subject WHERE owner_id=$1 AND id=$2`, [ownerId, id]);
    return result.rows[0] ? subject(result.rows[0]) : null;
  }
  async list(ownerId: string, filter: { enabled?: boolean; sequenceId?: string; stage?: number; botStatus?: SoulSubject["botStatus"] } = {}): Promise<Array<Omit<SoulSubject, "configuration">>> {
    const args: unknown[] = [ownerId], where = ["owner_id=$1"];
    for (const [column, value] of [["enabled", filter.enabled], ["sequence_id", filter.sequenceId],
      ["evolution_stage", filter.stage], ["bot_status", filter.botStatus]] as const) {
      if (value === undefined) continue;
      args.push(value); where.push(`${column}=$${args.length}`);
    }
    const result = await this.pool.query(`SELECT ${columns.replace(",configuration", "")} FROM soul_subject WHERE ${where.join(" AND ")} ORDER BY id`, args);
    return result.rows.map(row => { const { configuration: _configuration, ...state } = subject(row); return state; });
  }
  /** Accepted memory is the configuration history. Activation remains a separate, immediate user choice. */
  async project(ownerId: string, ref: SoulSubjectRef, configuration: SoulConfiguration, memoryRevision: string, memoryOrder: string): Promise<SoulSubject> {
    return this.transaction(async db => {
      await this.lockPreferences(db, ownerId);
      const result = await db.query(`INSERT INTO soul_subject(owner_id,subject_namespace,subject_uid,name,
        sequence_id,sequence_version,evolution_stage,bot_status,configuration,memory_revision,memory_order)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT(owner_id,subject_namespace,subject_uid) DO UPDATE SET name=EXCLUDED.name,
        sequence_id=EXCLUDED.sequence_id,sequence_version=EXCLUDED.sequence_version,
        evolution_stage=EXCLUDED.evolution_stage,bot_status=EXCLUDED.bot_status,configuration=EXCLUDED.configuration,
        memory_revision=EXCLUDED.memory_revision,memory_order=EXCLUDED.memory_order,enabled=CASE WHEN EXCLUDED.bot_status='ready' THEN soul_subject.enabled ELSE false END,
        revision=soul_subject.revision+1,updated_at=now()
        WHERE soul_subject.memory_order < EXCLUDED.memory_order RETURNING ${columns}`,
      [ownerId, ref.namespace, ref.uid, configuration.identity.name, configuration.sequence.id, configuration.sequence.version,
        configuration.stage, configuration.botStatus, configuration, memoryRevision, memoryOrder]);
      const current = result.rows[0] ?? (await db.query(`SELECT ${columns} FROM soul_subject
        WHERE owner_id=$1 AND subject_namespace=$2 AND subject_uid=$3`, [ownerId, ref.namespace, ref.uid])).rows[0];
      const state = subject(current);
      const ready = state.stage === 4 && state.botStatus === "ready";
      if (result.rowCount || !ready) await db.query(`UPDATE soul_preferences SET
        default_subject_id=CASE WHEN NOT $3 AND default_subject_id=$2 THEN NULL ELSE default_subject_id END,
        revision=revision+1,updated_at=now() WHERE owner_id=$1 AND ($4 OR default_subject_id=$2)`, [ownerId, state.id, ready, Boolean(result.rowCount)]);
      return state;
    });
  }
  async activate(ownerId: string, id: string, enabled: boolean): Promise<SoulSubject | null> {
    return this.transaction(async db => {
      await this.lockPreferences(db, ownerId);
      const result = await db.query(`UPDATE soul_subject SET enabled=$3,revision=revision+1,updated_at=now()
        WHERE owner_id=$1 AND id=$2 AND (NOT $3 OR (evolution_stage=4 AND bot_status='ready')) RETURNING ${columns}`,
      [ownerId, id, enabled]);
      if (result.rowCount) await db.query(`UPDATE soul_preferences SET
        default_subject_id=CASE WHEN NOT $3 AND default_subject_id=$2 THEN NULL ELSE default_subject_id END,
        revision=revision+1,updated_at=now() WHERE owner_id=$1`, [ownerId, id, enabled]);
      return result.rows[0] ? subject(result.rows[0]) : null;
    });
  }
  /** Layer 2 Living Soul state per (ownerId, subject), cleanly decoupled from Layer 1 canonical `agent` rows. */
  async readLivingState(ownerId: string, ref: SoulSubjectRef): Promise<Record<string, unknown>> {
    const result = await this.pool.query<{ living_state: Record<string, unknown> | null }>(
      `SELECT living_state - 'dreaming' - 'dreamsByScope' AS living_state
       FROM soul_subject WHERE owner_id=$1 AND subject_namespace=$2 AND subject_uid=$3`,
      [ownerId, ref.namespace, ref.uid],
    ).catch(() => ({ rows: [] }));
    const raw = result.rows[0]?.living_state;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }
  /** Old subject-wide dream excerpts carry no scope and cannot be replayed. Their source revisions remain available. */
  async readLivingOverlay(ownerId: string, ref: SoulSubjectRef, scope: MemoryScope): Promise<LivingOverlay | null> {
    const result = await this.pool.query<LivingOverlay>(
      `SELECT living_state->'emotion' AS emotion, living_state->'dreamsByScope'->($4::text) AS dreaming
         FROM soul_subject WHERE owner_id=$1 AND subject_namespace=$2 AND subject_uid=$3`,
      [ownerId, ref.namespace, ref.uid, dreamScopeKey(scope)],
    );
    return result.rows[0] ?? null;
  }

  /** Compare only the two values used to compute this update. Concurrent writes to other scope keys stay intact. */
  async saveLivingOverlay(ownerId: string, ref: SoulSubjectRef, scope: MemoryScope, previous: LivingOverlay,
    emotion: unknown, dream: unknown): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE soul_subject SET living_state = living_state || jsonb_build_object('emotion', $7::jsonb)
          || CASE WHEN $8::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('dreamsByScope',
             COALESCE(living_state->'dreamsByScope', '{}'::jsonb) || jsonb_build_object($4::text, $8::jsonb)) END,
          updated_at=now()
       WHERE owner_id=$1 AND subject_namespace=$2 AND subject_uid=$3
         AND living_state->'emotion' IS NOT DISTINCT FROM $5::jsonb
         AND living_state->'dreamsByScope'->($4::text) IS NOT DISTINCT FROM $6::jsonb`,
      [ownerId, ref.namespace, ref.uid, dreamScopeKey(scope), previous.emotion == null ? null : JSON.stringify(previous.emotion),
        previous.dreaming == null ? null : JSON.stringify(previous.dreaming), JSON.stringify(emotion), dream == null ? null : JSON.stringify(dream)],
    );
    return Boolean(result.rowCount);
  }
}
