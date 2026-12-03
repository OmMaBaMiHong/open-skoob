import { invalidateProfileReads, mergePersonaWorkAssessment, personaEvidenceHash, projectPersonaWorkEvidence } from "@skoob/core";
import type { DatabaseConnection, DatabasePool } from "@skoob/core/db";
import { personaAssessmentBasis, readAgentSkillAssetIds, SoulSubjectRefSchema, type PersonaAssessment, type SoulSubjectRef } from "@skoob/engine-contracts";
import { invalidateCatalogResponseCache } from "../catalog-response-cache.js";

export interface PiPersonaGrowthTarget {
  basis: string;
  skillAssetIds: string[];
}

type SubjectRow = Record<string, unknown> & { row_id: string };
type WorkTool = { slug: string; tool: string; input: unknown; receipt: unknown };

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function profile(row: SubjectRow, subject: SoulSubjectRef) {
  const extra = object(row.profile_extra);
  return subject.namespace === "user_assistant" ? { ...object(extra.evolvedProfile),
    name: row.name, persona: row.persona, bio: row.bio, behavior: row.behavior,
    skillAssetIds: extra.skillAssetIds, capabilityAssessment: extra.capabilityAssessment,
  } : { ...extra, ...row, skillAssetIds: extra.skillAssetIds, capabilityAssessment: extra.capabilityAssessment };
}

async function ownedSubject(pool: DatabasePool | DatabaseConnection, ownerId: string, subject: SoulSubjectRef, lock = false) {
  const table = subject.namespace === "agent" ? "agent" : "user_assistant";
  return (await pool.query<SubjectRow>(`SELECT *,id::text AS row_id FROM ${table}
    WHERE uid=$1 AND owner_user_id=$2${lock ? " FOR UPDATE" : ""}`, [subject.uid, ownerId])).rows[0];
}

/** The accepted run records the original profile and bound method set used for this work. */
export async function freezePiPersonaGrowth(pool: DatabasePool, ownerId: string, subject: SoulSubjectRef): Promise<PiPersonaGrowthTarget | undefined> {
  const source = await ownedSubject(pool, ownerId, subject);
  if (!source) return undefined;
  const current = profile(source, subject);
  return { basis: personaAssessmentBasis(current), skillAssetIds: readAgentSkillAssetIds(current) };
}

function methodVersions(tools: readonly WorkTool[], bound: Set<string>): Record<string, number> {
  const versions: Record<string, number> = {};
  for (const tool of tools) {
    if (tool.tool !== "load_skill" && tool.tool !== "read_skill_resource") continue;
    const details = object(object(tool.receipt).details);
    const { assetId, version } = details;
    if (typeof assetId === "string" && bound.has(assetId) && typeof version === "number" && Number.isInteger(version) && version > 0) {
      versions[assetId] = version;
    }
  }
  return versions;
}

/** Read only original applied inputs, successful receipts and stored artifacts; update the owned original profile. */
export async function recordPiPersonaGrowth(pool: DatabasePool, ownerId: string, runId: string): Promise<SoulSubjectRef | undefined> {
  const run = (await pool.query<{ checkpoint: Record<string, unknown>; created_at: Date | string }>(
    "SELECT checkpoint,created_at FROM agent_run WHERE owner_id=$1 AND slug=$2 AND status='succeeded'", [ownerId, runId])).rows[0];
  if (!run) return undefined;
  const frozen = object(run.checkpoint.soulAssembly ?? run.checkpoint.personaGrowth);
  const parsed = SoulSubjectRefSchema.safeParse(frozen.subject);
  const growth = object(frozen.growth);
  if (!parsed.success || typeof growth.basis !== "string" || !Array.isArray(growth.skillAssetIds)) return undefined;
  const { data: subject } = parsed;
  const [inputs, calls, artifacts] = await Promise.all([
    pool.query<{ message_id: string }>("SELECT message_id FROM agent_input WHERE owner_id=$1 AND run_id=$2 AND state='applied' ORDER BY id", [ownerId, runId]),
    pool.query<WorkTool>("SELECT slug,tool,input,receipt FROM agent_tool_call WHERE run_id=$1 AND status='succeeded' ORDER BY id", [runId]),
    pool.query("SELECT slug,revision,storage_ref FROM agent_artifact WHERE owner_id=$1 AND run_id=$2 ORDER BY id", [ownerId, runId]),
  ]);
  const appliedInputs = inputs.rows.map(input => ({ messageId: input.message_id }));
  const originalInputIds = new Set(appliedInputs.map(input => input.messageId));
  const allMessages = Array.isArray(run.checkpoint.messages) ? run.checkpoint.messages.map(object) : [];
  const firstInput = allMessages.findIndex(message => message.role === "user" && typeof message.generalMessageId === "string"
    && originalInputIds.has(message.generalMessageId) && (message.generalRunId === undefined || message.generalRunId === runId));
  const successfulTools = calls.rows.filter(tool => tool.receipt != null && object(tool.receipt).isError !== true);
  const versions = methodVersions(successfulTools, new Set(growth.skillAssetIds));
  const assessedAt = new Date(run.created_at).toISOString();
  const workEvidence = projectPersonaWorkEvidence({ runId, occurredAt: assessedAt, appliedInputs, successfulTools, methodVersions: versions,
    artifacts: artifacts.rows.filter(row => row.storage_ref != null),
    checkpoint: { ...run.checkpoint, messages: firstInput === -1 ? [] : allMessages.slice(firstInput) } });
  if (!workEvidence.length) return undefined;

  const incoming: PersonaAssessment = { basis: growth.basis, assessedAt, checks: workEvidence.map(item => item.capability),
    evidenceRef: `general-work:${personaEvidenceHash(workEvidence)}`, methodVersions: versions, workEvidence };
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const owned = await ownedSubject(db, ownerId, subject, true);
    if (!owned || personaAssessmentBasis(profile(owned, subject)) !== incoming.basis) {
      await db.query("COMMIT");
      return undefined;
    }
    const current = profile(owned, subject);
    const livingRow = (await db.query<{ living_state: Record<string, unknown> | null }>(
      "SELECT living_state FROM soul_subject WHERE owner_id=$1 AND subject_namespace=$2 AND subject_uid=$3 FOR UPDATE",
      [ownerId, subject.namespace, subject.uid],
    ).catch(() => ({ rows: [] }))).rows[0];
    const currentWithLiving = livingRow?.living_state?.capabilityAssessment
      ? { ...current, capabilityAssessment: livingRow.living_state.capabilityAssessment }
      : current;
    const next = mergePersonaWorkAssessment(currentWithLiving, incoming);
    const changed = personaEvidenceHash(currentWithLiving.capabilityAssessment) !== personaEvidenceHash(next);
    if (changed) {
      // Layer 2 Living Soul state: persist per-owner Bot growth on soul_subject.living_state.
      await db.query(
        `UPDATE soul_subject SET living_state=jsonb_set(COALESCE(living_state,'{}'),'{capabilityAssessment}',$4::jsonb),
           updated_at=now()
         WHERE owner_id=$1 AND subject_namespace=$2 AND subject_uid=$3`,
        [ownerId, subject.namespace, subject.uid, JSON.stringify(next)],
      ).catch(() => undefined);
      // Mirror onto profile_extra WITHOUT bumping agent.updated_at so reconcilePromotions does not churn re-assembly.
      const table = subject.namespace === "agent" ? "agent" : "user_assistant";
      await db.query(`UPDATE ${table} SET profile_extra=jsonb_set(COALESCE(profile_extra,'{}'),'{capabilityAssessment}',$2::jsonb)
        WHERE id=$1`, [owned.row_id, JSON.stringify(next)]);
    }
    await db.query("COMMIT");
    if (changed) {
      invalidateCatalogResponseCache();
      invalidateProfileReads({ uid: subject.uid, projection: "pg" });
    }
    return subject;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
