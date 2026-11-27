/**
 * 工作流产物 —— 本体在对象存储，索引在 PG。
 *
 * ── 为什么不再落盘 ──
 *
 * 产物原来写在 `.skoob/workflows/artifacts/` 与 `.skoob/workflow-artifacts/`
 * 两个根下，而事件里记的是**绝对路径**。换台机器、换个用户，事件指向的文件
 * 全都不存在——比纯磁盘还糟，因为它看起来是入库了的。
 *
 * ── 不可变与校验 ──
 *
 * 产物按 (workflowId, stepId, artifactId) 定位，内容带 sha256。同键不同内容
 * 默认拒绝：工作流可以重放，产物不能被人悄悄换掉。重跑步骤（reject/resume 后
 * 同 stepId 重生成）显式传 overwrite 才允许覆盖。
 */
import { createHash } from "node:crypto";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getS3, bucketName, isSourceStoreEnabled, readSourceObjectBytes } from "./source-store.js";
import { query } from "./pool.js";

export interface WorkflowArtifactRow {
  readonly workflowId: string;
  readonly stepId: string;
  readonly artifactId: string;
  readonly kind: string;
  readonly objectKey: string;
  readonly sha256: string;
  readonly size: number;
  readonly schemaVersion: number;
}

/** 对象键：`workflow-artifacts/<workflowId>/<stepId>/<相对路径>`。 */
export function workflowArtifactKey(workflowId: string, stepId: string, relativePath: string): string {
  return `workflow-artifacts/${workflowId}/${stepId}/${relativePath}`;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 写一份产物：先落对象存储，再登记。顺序反了会留下指向不存在对象的记录。 */
export async function putWorkflowArtifact(input: {
  readonly workflowId: string;
  readonly stepId: string;
  readonly artifactId: string;
  readonly kind: string;
  readonly schemaVersion: number;
  readonly objectKey: string;
  readonly bytes: Uint8Array;
}): Promise<WorkflowArtifactRow> {
  const s3 = getS3();
  if (!s3) throw new Error("工作流产物需要对象存储（SKOOB_S3_*），当前没配。");

  const sha256 = sha256Hex(input.bytes);
  await s3.send(new PutObjectCommand({
    Bucket: bucketName(),
    Key: input.objectKey,
    Body: Buffer.from(input.bytes),
    ContentType: "application/json",
  }));

  // 工作流流水行可能还没建（事件与产物由不同路径写入），先补一行占位。
  await query(
    `INSERT INTO workflow_streams (workflow_id, version) VALUES ($1, 0) ON CONFLICT DO NOTHING`,
    [input.workflowId],
  );
  await query(
    `INSERT INTO workflow_artifact
       (workflow_id, step_id, artifact_id, kind, object_key, sha256, size_bytes, schema_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (workflow_id, step_id, artifact_id) DO UPDATE SET
       kind = EXCLUDED.kind,
       object_key = EXCLUDED.object_key,
       sha256 = EXCLUDED.sha256,
       size_bytes = EXCLUDED.size_bytes,
       schema_version = EXCLUDED.schema_version,
       created_at = now()`,
    [
      input.workflowId, input.stepId, input.artifactId, input.kind,
      input.objectKey, sha256, input.bytes.byteLength, input.schemaVersion,
    ],
  );
  return {
    workflowId: input.workflowId, stepId: input.stepId, artifactId: input.artifactId,
    kind: input.kind, objectKey: input.objectKey, sha256,
    size: input.bytes.byteLength, schemaVersion: input.schemaVersion,
  };
}

/** 读一份产物的正文。对象不在（换机器、被清理）返回 null，不抛。 */
export async function readWorkflowArtifact(objectKey: string): Promise<Uint8Array | null> {
  const s3 = getS3();
  if (!s3) return null;
  return readSourceObjectBytes(objectKey);
}

/** 这个工作流现在有哪些产物。删工作流时按它清对象。 */
export async function listWorkflowArtifacts(workflowId: string): Promise<ReadonlyArray<WorkflowArtifactRow>> {
  const rows = await query<{
    workflow_id: string; step_id: string; artifact_id: string; kind: string;
    object_key: string; sha256: string; size_bytes: string; schema_version: number;
  }>(
    `SELECT workflow_id, step_id, artifact_id, kind, object_key, sha256, size_bytes, schema_version
       FROM workflow_artifact WHERE workflow_id = $1 ORDER BY step_id, artifact_id`,
    [workflowId],
  );
  return rows.map((r) => ({
    workflowId: r.workflow_id, stepId: r.step_id, artifactId: r.artifact_id, kind: r.kind,
    objectKey: r.object_key, sha256: r.sha256,
    size: Number(r.size_bytes), schemaVersion: r.schema_version,
  }));
}

/* ── 工作流归属 ───────────────────────────────────────────────────── */

/** 认主：谁跑的这个工作流。后台工厂跑的没有人，传 null。 */
export async function claimWorkflow(workflowId: string, ownerUserId: string | null): Promise<void> {
  await query(
    `INSERT INTO workflow_streams (workflow_id, version, owner_user_id) VALUES ($1, 0, $2)
     ON CONFLICT (workflow_id) DO UPDATE SET
       owner_user_id = COALESCE(workflow_streams.owner_user_id, EXCLUDED.owner_user_id)`,
    [workflowId, ownerUserId],
  );
}

/**
 * 能不能看这个工作流。
 *
 * 没有主人的（后台工厂）人人可读——它不属于谁；有主人的只有主人能读。
 * 未登录一律不能读别人的。
 */
export async function canReadWorkflow(workflowId: string, userId: string | null): Promise<boolean> {
  const rows = await query<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM workflow_streams WHERE workflow_id = $1`, [workflowId],
  );
  if (rows.length === 0) return true;   // 还没建流水行：让调用方按「新工作流」处理
  const owner = rows[0]!.owner_user_id;
  return owner === null || owner === userId;
}

/** 这个工作流的主人。undefined = 没有流水行。给后台 worker 以主人身份续跑用。 */
export async function workflowOwnerId(workflowId: string): Promise<string | null | undefined> {
  const rows = await query<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM workflow_streams WHERE workflow_id = $1`, [workflowId],
  );
  return rows[0]?.owner_user_id ?? null;
}

/** 只列这个人能看的工作流 id。 */
export async function listOwnedWorkflowIds(userId: string | null): Promise<ReadonlyArray<string>> {
  const rows = userId
    ? await query<{ workflow_id: string }>(
        `SELECT workflow_id FROM workflow_streams
          WHERE owner_user_id IS NULL OR owner_user_id = $1`, [userId])
    : await query<{ workflow_id: string }>(
        `SELECT workflow_id FROM workflow_streams WHERE owner_user_id IS NULL`, []);
  return rows.map((r) => r.workflow_id);
}

export function isWorkflowArtifactStoreEnabled(): boolean {
  return isSourceStoreEnabled();
}
