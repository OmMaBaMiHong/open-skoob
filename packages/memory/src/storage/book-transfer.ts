import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";

type Row = Record<string, unknown>;
/** Version-one portable field names remain stable; only this module knows their storage layout. */
export const MEMORY_TRANSFER_TABLES = [
  "memory_fact", "memory_summary", "memory_hook", "agent_memory_source_revisions", "agent_memory_sources", "agent_memory_items",
  "agent_memory_revisions", "agent_memory_evidence", "agent_memory_access", "agent_memory_events", "agent_memory_index_scopes",
] as const;
export type MemoryTransferTable = typeof MEMORY_TRANSFER_TABLES[number];
export type MemoryTransferTables = Record<MemoryTransferTable, Row[]>;
export const MEMORY_TRANSFER_ROW_KEYS: Record<MemoryTransferTable, readonly string[]> = {
  memory_fact: ["sync_key"], memory_summary: ["domain", "domain_id", "chapter"], memory_hook: ["domain", "domain_id", "hook_id"],
  agent_memory_source_revisions: ["slug"], agent_memory_sources: ["owner_id", "scope_key", "source_ref"], agent_memory_items: ["owner_id", "scope_key", "logical_key"],
  agent_memory_revisions: ["slug"], agent_memory_evidence: ["owner_id", "scope_key", "revision_id", "kind", "target_key"],
  agent_memory_access: ["owner_id", "scope_key", "revision_id", "audience"], agent_memory_events: ["slug"], agent_memory_index_scopes: ["owner_id", "scope_key"],
};
const importOrder: readonly MemoryTransferTable[] = [
  "agent_memory_source_revisions", "agent_memory_sources", "agent_memory_items", "agent_memory_revisions", "agent_memory_evidence",
  "agent_memory_access", "agent_memory_events", "agent_memory_index_scopes", "memory_fact", "memory_summary", "memory_hook",
];
const canonical = (value: unknown): string => value instanceof Date ? JSON.stringify(value.toISOString())
  : Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : value && typeof value === "object"
    ? `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`
    : JSON.stringify(value);
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const scopedRows = (tables: MemoryTransferTables) => [...tables.agent_memory_index_scopes, ...tables.agent_memory_sources, ...tables.agent_memory_items];

/** Caller owns the repeatable-read transaction so the memory and workflow snapshots agree. */
export async function exportBookMemoryTransfer(db: Pick<PoolClient, "query">, bookId: string, ownerId: string): Promise<MemoryTransferTables> {
  const tables = Object.fromEntries(MEMORY_TRANSFER_TABLES.map(table => [table, [] as Row[]])) as MemoryTransferTables;
  const collect = async (table: MemoryTransferTable, where: string, params: unknown[]) => {
    tables[table] = (await db.query<Row>(`SELECT * FROM ${table} WHERE ${where}`, params)).rows;
  };
  for (const table of ["memory_fact", "memory_summary", "memory_hook"] as const) await collect(table, "domain='book' AND domain_id=$1", [bookId]);
  for (const table of ["agent_memory_index_scopes", "agent_memory_sources", "agent_memory_items"] as const) {
    await collect(table, "owner_id=$1 AND scope->>'domain'='book' AND scope->>'domainId'=$2", [ownerId, bookId]);
  }
  const scopes = [...memoryTransferScopeKeys(tables)];
  for (const table of ["agent_memory_source_revisions", "agent_memory_sources", "agent_memory_items", "agent_memory_revisions", "agent_memory_evidence", "agent_memory_access", "agent_memory_events"] as const) {
    await collect(table, "owner_id=$1 AND scope_key=ANY($2::text[])", [ownerId, scopes]);
  }
  return tables;
}

export function memoryTransferObjects(tables: MemoryTransferTables, prefix: string): Array<{ key: string; sha256: string }> {
  return tables.agent_memory_source_revisions.filter(row => row.content_ref).map(row => ({ key: prefix + row.content_ref, sha256: String(row.content_hash) }));
}

export function assertMemoryTransferObjects(tables: MemoryTransferTables, objects: ReadonlyMap<string, { sha256: string }>, prefix: string): void {
  for (const object of memoryTransferObjects(tables, prefix)) if (objects.get(object.key)?.sha256 !== object.sha256) throw new Error("TRANSFER_MEMORY_MISSING");
}

export function memoryTransferScopeKeys(tables: MemoryTransferTables): Set<unknown> {
  return new Set(scopedRows(tables).map(row => row.scope_key));
}

function rekeyScopes(tables: MemoryTransferTables): void {
  const scopes = new Map(scopedRows(tables).map(row => [String(row.scope_key), hash(row.scope)]));
  for (const rows of Object.values(tables)) for (const row of rows) if (row.scope_key) row.scope_key = scopes.get(String(row.scope_key)) ?? row.scope_key;
}

/** Book identity fields have already been remapped by the enclosing portable document. */
export function normalizeMemoryTransfer(tables: MemoryTransferTables): void {
  rekeyScopes(tables);
  // Other portable rows can carry an explicit scope too; retain the original
  // workspace normalization rule while keeping scope hashing in its owner.
  for (const rows of Object.values(tables)) for (const row of rows) {
    if (row.scope && typeof row.scope === "object") row.scope_key = hash(row.scope);
  }
  for (const table of MEMORY_TRANSFER_TABLES) for (const row of tables[table]) delete row.id;
  tables.agent_memory_index_scopes = [...new Map(scopedRows(tables).map(row => [String(row.scope_key), {
    owner_id: row.owner_id, scope_key: row.scope_key, scope: row.scope,
  }])).values()];
}

/** Import creates fresh local projections and never copies remote index leases or acknowledgements. */
export function prepareMemoryTransferImport(tables: MemoryTransferTables, ownerId: string): void {
  rekeyScopes(tables);
  tables.agent_memory_index_scopes = [...new Map(scopedRows(tables).map(row => [String(row.scope_key), {
    owner_id: ownerId, scope_key: row.scope_key, scope: row.scope, collection_key: `skoob-memory-${randomUUID()}`,
  }])).values()];
}

/** Reuses the existing workspace scope boundary, including references in other exported rows. */
export function assertMemoryTransferScope(tables: MemoryTransferTables, ownerId: string, bookId: string): void {
  const scopes = memoryTransferScopeKeys(tables);
  for (const rows of Object.values(tables)) for (const row of rows) {
    if (row.domain !== undefined && (row.domain !== "book" || row.domain_id !== bookId)) throw new Error("WORKSPACE_SCOPE_INVALID");
    if (row.scope && typeof row.scope === "object") {
      const scope = row.scope as Row;
      if (scope.ownerId !== ownerId || scope.domain !== "book" || scope.domainId !== bookId || hash(scope) !== row.scope_key) throw new Error("WORKSPACE_SCOPE_INVALID");
    }
    if (row.scope_key && !scopes.has(row.scope_key)) throw new Error("WORKSPACE_SCOPE_INVALID");
  }
}

export interface MemoryTransferImportOptions {
  merge?: boolean;
  removed?: Partial<Record<MemoryTransferTable, Row[]>>;
  existingKeys?: Partial<Record<MemoryTransferTable, Set<string>>>;
}

/** Import runs inside the caller's transaction; a later workflow failure rolls back memory and its outbox too. */
export async function importBookMemoryTransfer(db: Pick<PoolClient, "query">, tables: MemoryTransferTables, ownerId: string, options: MemoryTransferImportOptions = {}): Promise<void> {
  const { merge = false, removed = {}, existingKeys } = options;
  const localScopes = (await db.query<Row>("SELECT scope_key,collection_key FROM agent_memory_index_scopes WHERE owner_id=$1", [ownerId])).rows;
  for (const row of tables.agent_memory_index_scopes) {
    const prior = localScopes.find(local => local.scope_key === row.scope_key);
    if (prior) row.collection_key = prior.collection_key;
  }
  const heads: Array<{ slug: unknown; revision: unknown }> = [];
  for (const table of importOrder) {
    const metadata = (await db.query<{ column_name: string; data_type: string }>(
      "SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position", [table])).rows;
    for (const source of tables[table]) {
      const row = { ...source };
      if (table === "agent_memory_items" && row.accepted_revision) { heads.push({ slug: row.slug, revision: row.accepted_revision }); row.accepted_revision = null; }
      if (Object.keys(row).some(key => !metadata.some(column => column.column_name === key))) throw new Error("TRANSFER_SCHEMA_MISMATCH");
      const columns = metadata.filter(column => Object.hasOwn(row, column.column_name) && !(column.column_name === "id" && ["bigint", "integer"].includes(column.data_type))).map(column => column.column_name);
      if (!columns.length || columns.some(column => !/^[a-z_][a-z0-9_]*$/u.test(column))) throw new Error("TRANSFER_SCHEMA_MISMATCH");
      const keys = MEMORY_TRANSFER_ROW_KEYS[table];
      const previous = merge ? (await db.query<Row>(`SELECT * FROM ${table} WHERE ${keys.map((key, index) => `"${key}" IS NOT DISTINCT FROM $${index + 1}`).join(" AND ")}`, keys.map(key => row[key]))).rows[0] : null;
      if (previous) {
        if (existingKeys && !existingKeys[table]?.has(canonical(keys.map(key => source[key])))) throw new Error("WORKSPACE_ID_COLLISION");
        const changes = columns.filter(column => !keys.includes(column));
        if (changes.length) await db.query(`UPDATE ${table} SET (${changes.map(column => `"${column}"`).join(",")})=(SELECT ${changes.map(column => `"${column}"`).join(",")} FROM jsonb_populate_record(NULL::${table},$1::jsonb)) WHERE ${keys.map((key, index) => `"${key}" IS NOT DISTINCT FROM $${index + 2}`).join(" AND ")}`, [JSON.stringify(row), ...keys.map(key => row[key])]);
      } else {
        const names = columns.map(column => `"${column}"`).join(",");
        await db.query(`INSERT INTO ${table} (${names}) SELECT ${names} FROM jsonb_populate_record(NULL::${table},$1::jsonb)`, [JSON.stringify(row)]);
      }
    }
  }
  for (const table of [...importOrder].reverse()) for (const row of removed[table] ?? []) {
    const keys = Object.hasOwn(row, "id") ? ["id"] : MEMORY_TRANSFER_ROW_KEYS[table];
    await db.query(`DELETE FROM ${table} WHERE ${keys.map((key, index) => `"${key}" IS NOT DISTINCT FROM $${index + 1}`).join(" AND ")}`, keys.map(key => row[key]));
  }
  for (const head of heads) await db.query("UPDATE agent_memory_items SET accepted_revision=$2 WHERE slug=$1", [head.slug, head.revision]);
  const scopes = new Map(tables.agent_memory_index_scopes.map(row => [String(row.scope_key), row.collection_key]));
  for (const [kind, rows] of [["source_changed", tables.agent_memory_sources], ["memory_accepted", tables.agent_memory_items]] as const) {
    for (const row of rows) {
      const revision = kind === "source_changed" ? row.head_revision : row.accepted_revision;
      if (!revision) continue;
      await db.query("INSERT INTO agent_memory_jobs(slug,owner_id,scope_key,scope,collection_key,kind,target_key,target_revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(owner_id,scope_key,kind,target_key,target_revision) DO NOTHING",
        [randomUUID(), ownerId, row.scope_key, row.scope, scopes.get(String(row.scope_key)), kind, kind === "source_changed" ? row.source_ref : row.logical_key, revision]);
    }
  }
}
