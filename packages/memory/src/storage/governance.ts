import type { MemoryQuery } from "./narrative-store.js";

/** Administrative aggregate only: no story/session content and no automatic deletion. */
export async function inspectMemoryStorage(query: MemoryQuery) {
  const relations = await query<{ table: string; bytes: string | null; estimatedRows: string | null }>(`
    SELECT name AS "table", pg_total_relation_size(to_regclass(name))::text AS bytes,
      (SELECT CASE WHEN reltuples >= 0 THEN reltuples::bigint::text END FROM pg_class WHERE oid=to_regclass(name)) AS "estimatedRows"
    FROM unnest(ARRAY['memory_fact','memory_summary','memory_hook','agent_memory_sources',
      'agent_memory_revisions','agent_memory_events','agent_memory_jobs','agent_memory_access',
      'agent_memory_session_checkpoints','omp_session_files']) AS name`);
  const sessions = await query<{
    checkpoints: string; checkpointBytes: string; repeatedCheckpointBytes: string;
    workingCopiesRestrictedByRls: boolean; workingCopies: string; workingBytes: string; releasedCopiesWithIdenticalCheckpoint: string;
  }>(`SELECT
    row_security_active('omp_session_files'::regclass) AS "workingCopiesRestrictedByRls",
    (SELECT count(*)::text FROM agent_memory_session_checkpoints) AS checkpoints,
    (SELECT COALESCE(sum(octet_length(content)),0)::text FROM agent_memory_session_checkpoints) AS "checkpointBytes",
    (SELECT COALESCE(sum(bytes-largest),0)::text FROM (
      SELECT sum(octet_length(content)) bytes, max(octet_length(content)) largest
      FROM agent_memory_session_checkpoints GROUP BY owner_id,logical_session_id,content_hash
    ) duplicates) AS "repeatedCheckpointBytes",
    (SELECT count(*)::text FROM omp_session_files) AS "workingCopies",
    (SELECT COALESCE(sum(octet_length(content)),0)::text FROM omp_session_files) AS "workingBytes",
    (SELECT count(*)::text FROM omp_session_files f
      JOIN agent_memory_session_bindings b ON b.id=f.binding_id AND b.owner_id=f.owner_id
      JOIN agent_memory_session_checkpoints c ON c.binding_id=b.id AND c.owner_id=b.owner_id
      WHERE b.released_at IS NOT NULL AND c.content=f.content) AS "releasedCopiesWithIdenticalCheckpoint"`);
  const jobs = await query<{ kind: string; status: string; count: string }>(`
    SELECT kind,status,count(*)::text AS count FROM agent_memory_jobs GROUP BY kind,status ORDER BY kind,status`);
  return {
    measuredAt: new Date().toISOString(), relations, sessions: sessions[0], jobs,
    policy: {
      knowledgeAge: "ranking signal only; no age-based exclusion or deletion",
      sessions: "retain checkpoints and original history; measure duplicate copies before archive work",
      visibility: "working-copy counts are partial when workingCopiesRestrictedByRls is true",
      cleanup: "report only; released duplicate is not permission to delete a referenced record",
    },
  };
}
