import { invalidateAssetCache, getPool, queryStrict, SkillLoader, GeneralAgentError } from "@skoob/core/db";
import { readAgentSkillAssetIds } from "@skoob/engine-contracts";
import {
  TemplateResourceBundleSchema,
  canonicalTemplateResourceJson,
  templateResourceDigest,
  templateResourceGraphId,
  templateResourceReadiness,
  templateResourceEvolution,
  templateResourceSecurityIssue,
  templateResourceSlug,
  type TemplateResourceBundle,
  type TemplateResourceType,
} from "./template-resource-bundle.js";

interface TemplatePgClient {
  query<T = unknown>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[] }>;
  release(): void;
}

async function connect(pool: NonNullable<ReturnType<typeof getPool>>): Promise<TemplatePgClient> {
  // Studio consumes @skoob/core's declarations without depending on pg types.
  return (pool as unknown as { connect(): Promise<TemplatePgClient> }).connect();
}

export interface TemplateResourceGraph {
  executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]>;
  executeWrite(cypher: string, params?: Record<string, unknown>): Promise<unknown>;
}

export type TemplateResourceState = "draft" | "ingesting" | "ready" | "failed";
export type TemplateResourceVisibility = "private" | "public";

export interface TemplateResource {
  assetId: string;
  slug: string;
  type: TemplateResourceType;
  name: string;
  summary: string;
  tags: string[];
  version: number;
  currentVersion: number | null;
  revision: string;
  state: TemplateResourceState;
  visibility: string;
  reviewStatus: string;
  reviewReason?: string;
  ownerId: string;
  official: boolean;
  bundle: TemplateResourceBundle;
  evolution?: import("@skoob/engine-contracts").PersonaEvolution;
  originalText?: string;
  error?: string;
  versions?: number[];
}

export interface ResolvedTemplateResource extends TemplateResource {
  requiredEntitlement: string | null;
  graphId: string;
}

export interface SaveTemplateResourceOptions {
  ownerId: string;
  creatorName?: string;
  official?: boolean;
  draft?: boolean;
  assetId?: string;
  originalText?: string;
  expectedLatestRevision?: string;
  graph?: TemplateResourceGraph | (() => Promise<TemplateResourceGraph>);
  /** Narrow seam for exercising post-commit response readback failures. */
  postPromoteReadback?: (assetId: string, ownerId: string, version: number) => Promise<TemplateResource | null>;
}

export type SaveTemplateResourceResult =
  | { ok: true; resource: TemplateResource; duplicate: boolean }
  | { ok: false; status: 404 | 409 | 422 | 503; code: string; message: string; resource?: TemplateResource };

interface CandidateRow {
  asset_id: string;
  owner_id: string;
  source_id: string;
  resource_type: TemplateResourceType;
  slug: string;
  revision: string;
  graph_id: string;
  bundle: TemplateResourceBundle;
  original_text: string | null;
  official: boolean;
  state: TemplateResourceState;
  error: string | null;
  version: number | null;
}

interface AssetRow {
  id: string;
  type: TemplateResourceType;
  slug: string;
  title: string;
  summary: string;
  tags: string[];
  creator_user_id: string | null;
  visibility: string;
  review_status: string;
  review_reason: string | null;
  version: number;
  required_entitlement: string | null;
}

function toResource(candidate: CandidateRow, asset?: AssetRow | null, versions?: number[], assessment?: unknown): TemplateResource {
  const version = candidate.version ?? asset?.version ?? 0;
  return {
    assetId: candidate.asset_id,
    slug: candidate.slug,
    type: candidate.resource_type,
    name: candidate.bundle.name,
    summary: candidate.bundle.summary,
    tags: [...candidate.bundle.tags],
    version,
    currentVersion: asset?.version ?? null,
    revision: candidate.revision,
    state: candidate.state,
    visibility: asset?.visibility ?? "private",
    reviewStatus: asset?.review_status ?? "pending",
    ...(asset?.review_reason ? { reviewReason: asset.review_reason } : {}),
    ownerId: candidate.owner_id,
    official: candidate.official,
    bundle: candidate.bundle,
    evolution: templateResourceEvolution(candidate.bundle, assessment),
    ...(candidate.original_text !== null ? { originalText: candidate.original_text } : {}),
    ...(candidate.error ? { error: candidate.error } : {}),
    ...(versions ? { versions } : {}),
  };
}

async function assetById(assetId: string): Promise<AssetRow | null> {
  const rows = await queryStrict<AssetRow>(
    `SELECT id::text, type, slug, title, summary, tags, creator_user_id,
            visibility, review_status, review_reason, version, required_entitlement
       FROM asset WHERE id::text=$1 AND type IN ('genre','agent','setting')`, [assetId],
  );
  return rows[0] ?? null;
}

async function candidateByIdentity(client: TemplatePgClient, ownerId: string, sourceId: string, revision: string): Promise<CandidateRow | null> {
  const result = await client.query<CandidateRow>(
    `SELECT asset_id::text, owner_id, source_id, resource_type, slug, revision, graph_id,
            bundle, original_text, official, state, error, version
       FROM template_resource_revision
      WHERE owner_id=$1 AND source_id=$2 AND revision=$3
      FOR UPDATE`, [ownerId, sourceId, revision],
  );
  return result.rows[0] ?? null;
}

async function latestCandidate(assetId: string, ownerId?: string): Promise<CandidateRow | null> {
  const rows = await queryStrict<CandidateRow>(
    `SELECT asset_id::text, owner_id, source_id, resource_type, slug, revision, graph_id,
            bundle, original_text, official, state, error, version
       FROM template_resource_revision
      WHERE asset_id::text=$1 ${ownerId ? "AND owner_id=$2" : ""}
      ORDER BY updated_at DESC, id DESC LIMIT 1`, ownerId ? [assetId, ownerId] : [assetId],
  );
  return rows[0] ?? null;
}

async function updateCandidateFailure(client: TemplatePgClient, candidate: CandidateRow, error: unknown): Promise<void> {
  const detail = error instanceof Error ? error.message : "template graph import failed";
  await client.query(
    `UPDATE template_resource_revision SET state='failed', error=$4, updated_at=now()
      WHERE owner_id=$1 AND source_id=$2 AND revision=$3`,
    [candidate.owner_id, candidate.source_id, candidate.revision, detail.slice(0, 500)],
  );
}

async function persistGraph(graph: TemplateResourceGraph, candidate: CandidateRow): Promise<void> {
  const params = {
    revisionId: candidate.graph_id,
    namespace: candidate.graph_id,
    assetId: candidate.asset_id,
    ownerId: candidate.owner_id,
    sourceId: candidate.source_id,
    resourceType: candidate.resource_type,
    revision: candidate.revision,
    bundleJson: canonicalTemplateResourceJson(candidate.bundle),
  };
  await graph.executeWrite(
    `MERGE (n:TemplateResourceRevision {revision_id:$revisionId})
     ON CREATE SET n.namespace=$namespace, n.asset_id=$assetId, n.owner_id=$ownerId,
                   n.source_id=$sourceId, n.resource_type=$resourceType,
                   n.revision=$revision, n.bundle_json=$bundleJson, n.created_at=datetime()
     RETURN n.revision_id AS revisionId`, params,
  );
  const rows = await graph.executeRead<{ revisionId: string; namespace: string; revision: string; bundleJson: string }>(
    `MATCH (n:TemplateResourceRevision {revision_id:$revisionId})
     RETURN n.revision_id AS revisionId, n.namespace AS namespace,
            n.revision AS revision, n.bundle_json AS bundleJson`, params,
  );
  const stored = rows[0];
  if (!stored || stored.revisionId !== candidate.graph_id || stored.namespace !== candidate.graph_id || stored.revision !== candidate.revision) {
    throw new Error("Graph revision readback did not match the requested revision");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(stored.bundleJson); } catch { throw new Error("Graph revision readback was not valid JSON"); }
  const readback = TemplateResourceBundleSchema.safeParse(parsed);
  if (!readback.success || templateResourceDigest(readback.data) !== candidate.revision) {
    throw new Error("Graph revision readback digest did not match the candidate");
  }
}

async function promoteCandidate(client: TemplatePgClient, candidate: CandidateRow, creatorName?: string): Promise<number> {
  const reviewStatus = candidate.official ? "approved" : "pending";
  const source = candidate.official ? "builtin" : "user";
  const asset = await client.query<{ id: string; version: number }>(
    `INSERT INTO asset(id, type, slug, title, creator_user_id, creator_name, visibility,
                       review_status, graph_id, summary, tags, subtype, source)
     VALUES($1,$2,$3,$4,$5,$6,'private',$7,$8,$9,$10,'',$11)
     ON CONFLICT (type, slug, creator_user_id) DO UPDATE SET
       title=EXCLUDED.title, creator_name=COALESCE(EXCLUDED.creator_name,asset.creator_name),
       graph_id=EXCLUDED.graph_id, summary=EXCLUDED.summary, tags=EXCLUDED.tags,
       source=EXCLUDED.source, review_status=CASE WHEN EXCLUDED.source='user' THEN 'pending' ELSE asset.review_status END,
       review_reason=CASE WHEN EXCLUDED.source='user' THEN NULL ELSE asset.review_reason END,
       version=asset.version+1
     RETURNING id::text, version`,
    [candidate.asset_id, candidate.resource_type, candidate.slug, candidate.bundle.name,
      candidate.owner_id, creatorName ?? null, reviewStatus, candidate.graph_id,
      candidate.bundle.summary, candidate.bundle.tags, source],
  );
  const row = asset.rows[0];
  if (!row || row.id !== candidate.asset_id) throw new Error("Asset identity collision during promotion");
  const snapshot = JSON.stringify({
    bundle: candidate.bundle,
    revision: candidate.revision,
    graphId: candidate.graph_id,
    official: candidate.official,
  });
  await client.query(
    `INSERT INTO asset_version(asset_id, version, content, changelog, created_by)
     VALUES($1,$2,$3::jsonb,$4,$5)`,
    [candidate.asset_id, row.version, snapshot, "Template resource revision", candidate.owner_id],
  );
  await client.query(
    `INSERT INTO asset_content(asset_id, path, content) VALUES($1,'template.md',$2)
     ON CONFLICT(asset_id,path) DO UPDATE SET content=EXCLUDED.content, updated_at=now()`,
    [candidate.asset_id, candidate.bundle.content],
  );
  await client.query(
    `INSERT INTO asset_content(asset_id, path, content) VALUES($1,'template-resource.json',$2)
     ON CONFLICT(asset_id,path) DO UPDATE SET content=EXCLUDED.content, updated_at=now()`,
    [candidate.asset_id, JSON.stringify(candidate.bundle)],
  );
  await client.query(
    `UPDATE template_resource_revision SET state='ready', error=NULL, version=$4, updated_at=now()
      WHERE owner_id=$1 AND source_id=$2 AND revision=$3`,
    [candidate.owner_id, candidate.source_id, candidate.revision, row.version],
  );
  const evaluation = candidate.resource_type !== "genre" ? (await client.query<{ assessment: unknown }>("SELECT audit_report->'capabilityAssessment' AS assessment FROM agent_catalog WHERE asset_id=$1", [candidate.asset_id])).rows[0]?.assessment : undefined;
  if (candidate.resource_type !== "genre") await client.query(
    `UPDATE agent_catalog SET status='ready',evolution_stage=$2,skill_asset_ids=$3::jsonb,
      resource_version=$4,audit_report=COALESCE(audit_report,'{}') || jsonb_build_object('purpose',$5::text),updated_at=now() WHERE asset_id=$1`,
    [candidate.asset_id, templateResourceEvolution(candidate.bundle, evaluation).stage,
      JSON.stringify(readAgentSkillAssetIds(candidate.bundle.profile)), row.version, candidate.bundle.profile?.purpose === "advisor" ? "advisor" : "character"],
  );
  return row.version;
}

/**
 * Save or retry one versioned template. The caller must pass an owner resolved
 * from the authenticated request; bundle ownership and privileges are ignored.
 */
export async function saveTemplateResource(
  input: TemplateResourceBundle,
  options: SaveTemplateResourceOptions,
): Promise<SaveTemplateResourceResult> {
  const parsed = TemplateResourceBundleSchema.safeParse(input);
  if (!parsed.success) return { ok: false, status: 422, code: "INVALID_TEMPLATE_BUNDLE", message: parsed.error.issues[0]?.message ?? "Invalid template bundle." };
  const bundle = parsed.data;
  const securityIssue = templateResourceSecurityIssue(bundle);
  if (securityIssue) return { ok: false, status: 422, code: "UNTRUSTED_TEMPLATE_FIELDS", message: securityIssue };
  const ownerId = options.official ? "platform" : options.ownerId;
  if (!ownerId) return { ok: false, status: 422, code: "OWNER_REQUIRED", message: "A verified resource owner is required." };
  const readiness = options.draft ? { ready: true, missing: [] } : templateResourceReadiness(bundle);
  if (!readiness.ready) return {
    ok: false, status: 422, code: "TEMPLATE_NOT_READY",
    message: `Add readable applicability, a useful summary and content, plus two structured fields or sections (${readiness.missing.join(", ")}).`,
  };
  if (!options.draft && !options.graph) return { ok: false, status: 503, code: "GRAPH_UNAVAILABLE", message: "The template graph is unavailable." };

  const pool = getPool();
  if (!pool) return { ok: false, status: 503, code: "STORAGE_UNAVAILABLE", message: "Template storage is unavailable." };
  const skillAssetIds = readAgentSkillAssetIds(bundle.profile);
  if (skillAssetIds.length) {
    try { await new SkillLoader(pool).validateSkillAssetIds(ownerId, skillAssetIds); }
    catch (error) {
      if (error instanceof GeneralAgentError) return { ok: false, status: 422, code: error.code, message: error.message };
      throw error;
    }
  }
  const revision = templateResourceDigest(bundle);
  const slug = templateResourceSlug(ownerId, bundle.sourceId);
  const graphId = templateResourceGraphId(slug, revision);
  const lockKey = `template-resource:${ownerId}:${bundle.sourceId}`;
  const client = await connect(pool);
  let candidate: CandidateRow | null = null;
  let duplicate = false;
  let advisoryLockHeld = false;
  let clientReleased = false;
  const releaseConnection = async () => {
    if (clientReleased) return;
    if (advisoryLockHeld) {
      await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [lockKey]).catch(() => undefined);
      advisoryLockHeld = false;
    }
    clientReleased = true;
    client.release();
  };
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [lockKey]);
    advisoryLockHeld = true;
    await client.query("BEGIN");
    candidate = await candidateByIdentity(client, ownerId, bundle.sourceId, revision);
    duplicate = Boolean(candidate);

    const identityAsset = await client.query<{ id: string; version: number }>(
      "SELECT id::text, version FROM asset WHERE type=$1 AND slug=$2 AND creator_user_id=$3 FOR UPDATE",
      [bundle.type, slug, ownerId],
    );
    const previousCandidate = await client.query<{ asset_id: string; resource_type: TemplateResourceType; revision: string }>(
      `SELECT asset_id::text, resource_type, revision FROM template_resource_revision
        WHERE owner_id=$1 AND source_id=$2 ORDER BY updated_at DESC, id DESC LIMIT 1 FOR UPDATE`,
      [ownerId, bundle.sourceId],
    );
    if (options.expectedLatestRevision !== undefined && previousCandidate.rows[0]?.revision !== options.expectedLatestRevision) {
      await client.query("ROLLBACK");
      return {
        ok: false, status: 409, code: "RESOURCE_RETRY_STALE",
        message: "A newer template revision was saved while this retry was waiting. Refresh the resource before retrying.",
      };
    }
    if (candidate?.state === "ready") {
      duplicate = true;
      await client.query("COMMIT");
      await releaseConnection();
      const resource = await readTemplateResource(candidate.asset_id, ownerId, candidate.version ?? undefined);
      return resource ? { ok: true, resource, duplicate } : { ok: false, status: 503, code: "RESOURCE_READBACK_FAILED", message: "The stored template version could not be verified." };
    }
    if (previousCandidate.rows[0] && previousCandidate.rows[0].resource_type !== bundle.type) {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, code: "RESOURCE_TYPE_CONFLICT", message: "A stable source identity cannot change resource type." };
    }
    const requestedAssetId = identityAsset.rows[0]?.id ?? previousCandidate.rows[0]?.asset_id ?? null;
    if (options.assetId && requestedAssetId && options.assetId !== requestedAssetId) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, code: "RESOURCE_NOT_FOUND", message: "The requested resource does not belong to this owner and source identity." };
    }
    if (options.assetId && !requestedAssetId) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, code: "RESOURCE_NOT_FOUND", message: "The requested resource was not found." };
    }
    const assetId = requestedAssetId ?? (await client.query<{ id: string }>(
      "SELECT nextval(pg_get_serial_sequence('asset','id'))::text AS id",
    )).rows[0]?.id;
    if (!assetId) throw new Error("Unable to reserve a resource id");
    const nextVersion = identityAsset.rows[0]?.version ? Number(identityAsset.rows[0].version) + 1 : 1;
    const state: TemplateResourceState = options.draft ? "draft" : "ingesting";
    const result = await client.query<CandidateRow>(
      `INSERT INTO template_resource_revision(asset_id,owner_id,source_id,resource_type,slug,revision,graph_id,bundle,official,state,error,version,original_text)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,NULL,$11,$12)
       ON CONFLICT(owner_id,source_id,revision) DO UPDATE SET
         bundle=EXCLUDED.bundle, official=EXCLUDED.official,
         original_text=COALESCE(template_resource_revision.original_text,EXCLUDED.original_text),
         state=EXCLUDED.state, error=NULL, version=COALESCE(template_resource_revision.version,EXCLUDED.version), updated_at=now()
       RETURNING asset_id::text,owner_id,source_id,resource_type,slug,revision,graph_id,bundle,original_text,official,state,error,version`,
      [assetId, ownerId, bundle.sourceId, bundle.type, slug, revision, graphId,
        JSON.stringify(bundle), Boolean(options.official), state, nextVersion, options.originalText ?? null],
    );
    candidate = result.rows[0] ?? null;
    await client.query("COMMIT");
    if (!candidate) throw new Error("Candidate persistence returned no row");
    if (options.draft) {
      await releaseConnection();
      const asset = await assetById(candidate.asset_id);
      return { ok: true, resource: toResource(candidate, asset), duplicate };
    }

    let promoted = false;
    try {
      const graph = typeof options.graph === "function" ? await options.graph() : options.graph;
      if (!graph) throw new Error("Template graph is unavailable");
      await persistGraph(graph, candidate);
      await client.query("BEGIN");
      const version = await promoteCandidate(client, candidate, options.creatorName);
      await client.query("COMMIT");
      promoted = true;
      invalidateAssetCache();
      await releaseConnection();
      const resource = await (options.postPromoteReadback ?? readTemplateResource)(candidate.asset_id, ownerId, version);
      if (!resource) throw new Error("Promoted resource could not be read back from the catalog");
      return { ok: true, resource, duplicate };
    } catch (error) {
      if (promoted) {
        await releaseConnection();
        const resource = options.postPromoteReadback
          ? null
          : await getTemplateResourceDetails(candidate.asset_id, ownerId).catch(() => null);
        if (resource?.state === "ready") return { ok: true, resource, duplicate };
        return {
          ok: false, status: 503, code: "RESOURCE_READBACK_FAILED",
          message: "The version was promoted, but its response could not be read. Retrying will reuse the same version.",
          ...(resource ? { resource } : {}),
        };
      }
      await client.query("ROLLBACK").catch(() => undefined);
      await updateCandidateFailure(client, candidate, error).catch(() => undefined);
      await releaseConnection();
      const resource = await getTemplateResourceDetails(candidate.asset_id, ownerId).catch(() => null);
      return {
        ok: false, status: 503, code: "TEMPLATE_INGEST_FAILED",
        message: "The template is saved as a failed candidate and can be retried; no usable version was replaced.",
        ...(resource ? { resource } : {}),
      };
    }
  } catch (error) {
    if (!clientReleased) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (candidate && candidate.state === "ingesting") await updateCandidateFailure(client, candidate, error).catch(() => undefined);
    }
    await releaseConnection();
    const resource = candidate ? await getTemplateResourceDetails(candidate.asset_id, ownerId).catch(() => null) : null;
    return {
      ok: false, status: 503, code: "TEMPLATE_STORAGE_FAILED",
      message: "The template could not be stored completely. Retry after storage is available.",
      ...(resource ? { resource } : {}),
    };
  } finally {
    await releaseConnection();
  }
}

export async function readTemplateResource(
  assetId: string,
  userId: string | null,
  version?: number,
): Promise<ResolvedTemplateResource | null> {
  const asset = await assetById(assetId);
  if (!asset) return null;
  const isOwner = Boolean(userId && asset.creator_user_id === userId);
  const isPublic = asset.visibility === "public" && asset.review_status === "approved";
  if (!isOwner && !isPublic) return null;
  const targetVersion = version ?? asset.version;
  const rows = await queryStrict<CandidateRow & { required_entitlement: string | null }>(
    `SELECT r.asset_id::text, r.owner_id, r.source_id, r.resource_type, r.slug, r.revision,
            r.graph_id, av.content->'bundle' AS bundle, r.original_text, r.official, r.state, r.error, r.version,
            a.required_entitlement
       FROM template_resource_revision r
       JOIN asset_version av ON av.asset_id=r.asset_id AND av.version=r.version
       JOIN asset a ON a.id=r.asset_id
      WHERE r.asset_id=$1 AND r.version=$2 AND r.state='ready'
        AND av.content->>'revision'=r.revision`, [assetId, targetVersion],
  );
  const row = rows[0];
  if (!row) return null;
  const bundle = TemplateResourceBundleSchema.safeParse(row.bundle);
  if (!bundle.success || templateResourceDigest(bundle.data) !== row.revision) return null;
  const versions = await queryStrict<{ version: number }>(
    "SELECT version FROM template_resource_revision WHERE asset_id=$1 AND state='ready' ORDER BY version DESC", [assetId],
  );
  const [evaluation] = await queryStrict<{ assessment: unknown }>("SELECT audit_report->'capabilityAssessment' AS assessment FROM agent_catalog WHERE asset_id=$1", [assetId]);
  const resource = toResource({ ...row, bundle: bundle.data }, asset, versions.map((item) => Number(item.version)), evaluation?.assessment);
  if (!isOwner) delete resource.originalText;
  return {
    ...resource,
    requiredEntitlement: row.required_entitlement,
    graphId: row.graph_id,
  };
}

export async function getTemplateResourceDetails(
  assetId: string,
  userId: string | null,
  options: { admin?: boolean; version?: number } = {},
): Promise<TemplateResource | null> {
  const asset = await assetById(assetId);
  const candidate = await latestCandidate(assetId);
  const isOwner = Boolean(userId && (asset?.creator_user_id === userId || candidate?.owner_id === userId));
  const isPublic = Boolean(asset && asset.visibility === "public" && asset.review_status === "approved");
  if (!isOwner && !isPublic && !options.admin) return null;

  if (options.version !== undefined) {
    if (options.admin) return loadReadyVersion(assetId, options.version);
    const resource = await readTemplateResource(assetId, userId, options.version);
    if (!resource && !options.admin) return null;
    if (resource) return resource;
    if (options.admin) {
      const internal = await loadReadyVersion(assetId, options.version);
      return internal;
    }
    return null;
  }

  if (!candidate) return null;
  // A failed or draft update must not hide the last public, promoted version
  // from non-owners. The private candidate remains visible only to its owner.
  if (!isOwner && isPublic && asset) return readTemplateResource(assetId, userId, asset.version);
  if (candidate.state === "ready" && asset && candidate.version === asset.version) {
    const ready = await readTemplateResource(assetId, asset.creator_user_id ?? userId ?? "", asset.version);
    if (ready) return ready;
  }
  if (!isOwner && !options.admin) return null;
  const versions = await queryStrict<{ version: number }>(
    "SELECT version FROM template_resource_revision WHERE asset_id=$1 AND state='ready' ORDER BY version DESC", [assetId],
  );
  return toResource(candidate, asset, versions.map((item) => Number(item.version)));
}

async function loadReadyVersion(assetId: string, version: number): Promise<TemplateResource | null> {
  const rows = await queryStrict<CandidateRow & { visibility: string; review_status: string; review_reason: string | null; creator_user_id: string | null }>(
    `SELECT r.asset_id::text,r.owner_id,r.source_id,r.resource_type,r.slug,r.revision,r.graph_id,
            av.content->'bundle' AS bundle,r.original_text,r.official,r.state,r.error,r.version,
            a.visibility,a.review_status,a.review_reason,a.creator_user_id
       FROM template_resource_revision r
       JOIN asset_version av ON av.asset_id=r.asset_id AND av.version=r.version
       JOIN asset a ON a.id=r.asset_id
      WHERE r.asset_id=$1 AND r.version=$2 AND r.state='ready' AND av.content->>'revision'=r.revision`, [assetId, version],
  );
  const row = rows[0];
  if (!row) return null;
  const parsed = TemplateResourceBundleSchema.safeParse(row.bundle);
  if (!parsed.success) return null;
  const versions = await queryStrict<{ version: number }>(
    "SELECT version FROM template_resource_revision WHERE asset_id=$1 AND state='ready' ORDER BY version DESC", [assetId],
  );
  return toResource({ ...row, bundle: parsed.data }, {
    id: row.asset_id, type: row.resource_type, slug: row.slug, title: parsed.data.name,
    summary: parsed.data.summary, tags: parsed.data.tags, creator_user_id: row.creator_user_id,
    visibility: row.visibility, review_status: row.review_status, review_reason: row.review_reason,
    version: Number(row.version), required_entitlement: null,
  }, versions.map((item) => Number(item.version)));
}

export async function listTemplateResources(input: {
  type: TemplateResourceType;
  scope: "public" | "mine" | "admin";
  userId: string | null;
}): Promise<TemplateResource[]> {
  let rows: CandidateRow[];
  if (input.scope === "public") {
    rows = await queryStrict<CandidateRow>(
      `SELECT r.asset_id::text,r.owner_id,r.source_id,r.resource_type,r.slug,r.revision,r.graph_id,
              av.content->'bundle' AS bundle,r.original_text,r.official,r.state,r.error,r.version
         FROM asset a
         JOIN template_resource_revision r ON r.asset_id=a.id AND r.version=a.version AND r.state='ready'
         JOIN asset_version av ON av.asset_id=r.asset_id AND av.version=r.version AND av.content->>'revision'=r.revision
        WHERE a.type=$1 AND a.visibility='public' AND a.review_status='approved'
        ORDER BY a.updated_at DESC`, [input.type],
    );
  } else {
    rows = await queryStrict<CandidateRow>(
      `WITH latest AS (
         SELECT DISTINCT ON (owner_id,source_id) asset_id,owner_id,source_id,resource_type,slug,
                revision,graph_id,bundle,original_text,official,state,error,version,updated_at,id
           FROM template_resource_revision
          WHERE resource_type=$1 ${input.scope === "mine" ? "AND owner_id=$2" : ""}
          ORDER BY owner_id,source_id,updated_at DESC,id DESC
       )
       SELECT latest.asset_id::text,latest.owner_id,latest.source_id,latest.resource_type,latest.slug,
              latest.revision,latest.graph_id,latest.bundle,latest.original_text,latest.official,latest.state,latest.error,
              latest.version
         FROM latest
        ORDER BY latest.updated_at DESC, latest.id DESC`,
      input.scope === "mine" ? [input.type, input.userId] : [input.type],
    );
  }
  const resources: TemplateResource[] = [];
  for (const candidate of rows) {
    const asset = await assetById(candidate.asset_id);
    const versions = await queryStrict<{ version: number }>(
      "SELECT version FROM template_resource_revision WHERE asset_id=$1 AND state='ready' ORDER BY version DESC", [candidate.asset_id],
    );
    const resource = toResource(candidate, asset, versions.map((item) => Number(item.version)));
    if (input.scope === "public") delete resource.originalText;
    resources.push(resource);
  }
  return resources;
}

export async function listTemplateResourceCards(input: Parameters<typeof listTemplateResources>[0]) {
  const isPublic = input.scope === "public";
  const bundle = isPublic ? "av.content->'bundle'" : "r.bundle";
  return queryStrict<Omit<TemplateResource, "bundle" | "originalText" | "versions">>(
    `WITH cards AS (
       SELECT ${isPublic ? "" : "DISTINCT ON (r.owner_id,r.source_id)"}
              r.asset_id::text AS "assetId",r.slug,r.resource_type AS type,
              (${bundle})->>'name' AS name,(${bundle})->>'summary' AS summary,
              COALESCE((${bundle})->'tags','[]'::jsonb) AS tags,
              COALESCE(r.version,a.version,0) AS version,a.version AS "currentVersion",
              r.revision,r.state,COALESCE(a.visibility,'private') AS visibility,
              COALESCE(a.review_status,'pending') AS "reviewStatus",a.review_reason AS "reviewReason",
              r.owner_id AS "ownerId",r.official,r.error,
              ${isPublic ? "a" : "r"}.updated_at,r.id
         FROM template_resource_revision r
         ${isPublic ? "JOIN" : "LEFT JOIN"} asset a ON a.id=r.asset_id
         ${isPublic ? "JOIN asset_version av ON av.asset_id=r.asset_id AND av.version=r.version AND av.content->>'revision'=r.revision" : ""}
        WHERE r.resource_type=$1
          ${isPublic ? "AND a.visibility='public' AND a.review_status='approved' AND r.state='ready' AND r.version=a.version" : input.scope === "mine" ? "AND r.owner_id=$2" : ""}
        ${isPublic ? "" : "ORDER BY r.owner_id,r.source_id,r.updated_at DESC,r.id DESC"}
     )
     SELECT "assetId",slug,type,name,summary,tags,version,"currentVersion",revision,state,
            visibility,"reviewStatus","reviewReason","ownerId",official,error
       FROM cards ORDER BY updated_at DESC,id DESC`,
    input.scope === "mine" ? [input.type, input.userId] : [input.type],
  );
}

export async function getLatestTemplateResourceCandidate(assetId: string): Promise<{
  ownerId: string; bundle: TemplateResourceBundle; official: boolean; state: TemplateResourceState;
} | null> {
  const candidate = await latestCandidate(assetId);
  return candidate ? { ownerId: candidate.owner_id, bundle: candidate.bundle, official: candidate.official, state: candidate.state } : null;
}

export async function setTemplateResourceVisibility(assetId: string, visibility: TemplateResourceVisibility): Promise<TemplateResource | null> {
  const pool = getPool();
  if (!pool) throw new Error("Template storage is unavailable.");
  if (visibility === "public") {
    const current = await latestCandidate(assetId);
    if (current && readAgentSkillAssetIds(current.bundle.profile).length) {
      await new SkillLoader(pool).validateSkillAssetIds(current.owner_id, readAgentSkillAssetIds(current.bundle.profile), true);
    }
  }
  const asset = await pool.query<{ id: string }>(
    `UPDATE asset SET visibility=$2,
       review_status=CASE WHEN creator_user_id='platform' AND source='builtin' AND $2='public' THEN 'approved' ELSE review_status END
      WHERE id::text=$1 AND type IN ('genre','agent','setting') RETURNING id::text`, [assetId, visibility],
  );
  if (!asset.rows[0]) return null;
  invalidateAssetCache();
  const latest = await latestCandidate(assetId);
  return latest ? getTemplateResourceDetails(assetId, latest.owner_id) : null;
}

export async function reviewTemplateResource(
  assetId: string,
  reviewStatus: "approved" | "rejected",
  reason?: string,
): Promise<TemplateResource | null> {
  const pool = getPool();
  if (!pool) throw new Error("Template storage is unavailable.");
  if (reviewStatus === "approved") {
    const current = await latestCandidate(assetId);
    const asset = await assetById(assetId);
    if (current && asset?.visibility === "public" && readAgentSkillAssetIds(current.bundle.profile).length) {
      await new SkillLoader(pool).validateSkillAssetIds(current.owner_id, readAgentSkillAssetIds(current.bundle.profile), true);
    }
  }
  const client = await connect(pool);
  try {
    await client.query("BEGIN");
    const asset = await client.query<{ creator_user_id: string | null; version: number }>(
      `SELECT creator_user_id,version FROM asset
        WHERE id::text=$1 AND type IN ('genre','agent','setting') FOR UPDATE`, [assetId],
    );
    const current = asset.rows[0];
    if (!current) {
      await client.query("ROLLBACK");
      return null;
    }
    const ready = await client.query<{ id: string }>(
      `SELECT id::text FROM template_resource_revision
        WHERE asset_id=$1 AND version=$2 AND state='ready' FOR UPDATE`, [assetId, current.version],
    );
    if (!ready.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      "UPDATE asset SET review_status=$2,review_reason=$3 WHERE id::text=$1",
      [assetId, reviewStatus, reviewStatus === "rejected" ? (reason?.trim().slice(0, 2_000) || null) : null],
    );
    await client.query("COMMIT");
    invalidateAssetCache();
    return getTemplateResourceDetails(assetId, current.creator_user_id, { admin: true });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function retryTemplateResource(
  assetId: string,
  ownerId: string,
  graph: TemplateResourceGraph | (() => Promise<TemplateResourceGraph>),
  creatorName?: string,
): Promise<SaveTemplateResourceResult> {
  const candidate = await latestCandidate(assetId, ownerId);
  if (!candidate) return { ok: false, status: 404, code: "RESOURCE_NOT_FOUND", message: "The resource was not found." };
  if (candidate.state === "ready") {
    const resource = await readTemplateResource(assetId, ownerId, candidate.version ?? undefined);
    return resource ? { ok: true, resource, duplicate: true } : { ok: false, status: 503, code: "RESOURCE_READBACK_FAILED", message: "The stored resource version could not be read." };
  }
  if (candidate.state === "draft") return { ok: false, status: 409, code: "DRAFT_NOT_RETRYABLE", message: "Complete this draft before retrying ingestion." };
  return saveTemplateResource(candidate.bundle, {
    ownerId, official: candidate.official, graph, assetId, creatorName, draft: false,
    expectedLatestRevision: candidate.revision,
    originalText: candidate.original_text ?? undefined,
  });
}
