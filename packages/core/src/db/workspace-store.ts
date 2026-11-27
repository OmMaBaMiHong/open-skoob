/**
 * 工作区文件存储 —— uploads / translations / interactive-films / worlds /
 * shorts / covers / dramas / storyboards 这些「书之外的产物树」。
 *
 * 原来它们整棵整棵地裸写本机磁盘（`<projectRoot>/translations/<id>/…` 等），
 * 平台上换台机器啥都没有，而且所有用户的项目混在同一个目录里。现在：
 * 平台模式（配了 S3）登记进 PG + 内容进对象存储；本地开发/测试没配 S3 时
 * 由门面回落真实磁盘——行为与迁移前完全一致，测试不用改。
 *
 * 归属：首次写入时登记 owner_user_id（COALESCE，后来者不能把项目「拿走」）。
 * 列表按人过滤；「无主」= 旧数据/平台产物，保持可见。
 */
import { PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { getS3, bucketName, isSourceStoreEnabled } from "./source-store.js";
import { queryStrict } from "./pool.js";
import { currentUserId } from "../llm/credential-port.js";

/** 认这些顶层路径段的工作区文件（book-fs 门面据此路由）。 */
export const WORKSPACE_SEGMENTS = [
  "uploads", "translations", "interactive-films", "worlds",
  "shorts", "covers", "dramas", "storyboards",
  "materials", "tasks", "theater-shares", "genres", "radar",
] as const;

export type WorkspaceSegment = (typeof WORKSPACE_SEGMENTS)[number];

export function isWorkspaceSegment(value: string): value is WorkspaceSegment {
  return (WORKSPACE_SEGMENTS as readonly string[]).includes(value);
}

export function isWorkspaceStorageEnabled(): boolean {
  return isSourceStoreEnabled();
}

function objectKey(segment: WorkspaceSegment, id: string, rel: string): string {
  return `${segment}/${id}/${rel}`;
}

/* ── 登记（PG） ── */

export interface WorkspaceRootRow {
  readonly domain: WorkspaceSegment;
  readonly id: string;
  readonly ownerUserId: string | null;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 首写即登记：owner 是第一个写的人；标题默认用 id，路由层可改名。 */
async function ensureWorkspaceRoot(domain: WorkspaceSegment, id: string): Promise<void> {
  await queryStrict(
    `INSERT INTO workspace_root (domain, domain_id, owner_user_id, title)
     VALUES ($1, $2, $3, $2)
     ON CONFLICT (domain, domain_id) DO UPDATE SET
       owner_user_id = COALESCE(workspace_root.owner_user_id, EXCLUDED.owner_user_id),
       updated_at = now()`,
    [domain, id, currentUserId()],
  );
}

export async function touchWorkspaceRoot(domain: WorkspaceSegment, id: string): Promise<void> {
  await queryStrict(
    `UPDATE workspace_root SET updated_at = now() WHERE domain = $1 AND domain_id = $2`,
    [domain, id],
  ).catch(() => undefined);
}

export async function workspaceOwnerId(
  domain: WorkspaceSegment, id: string,
): Promise<string | null | undefined> {
  const rows = await queryStrict<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM workspace_root WHERE domain = $1 AND domain_id = $2`,
    [domain, id],
  );
  return rows[0]?.owner_user_id ?? null;
}

/** 这个人能看/能动这个工作区吗。无主（本地开发或旧数据）放行。 */
export async function canAccessWorkspace(
  domain: WorkspaceSegment, id: string, userId: string | null,
): Promise<boolean> {
  const owner = await workspaceOwnerId(domain, id).catch(() => undefined);
  if (owner === undefined || owner === null) return true;
  return owner === userId;
}

/** 这个人的工作区列表（别人的不出现在列表里）。 */
export async function listWorkspaceRoots(
  domain: WorkspaceSegment, userId: string | null,
): Promise<ReadonlyArray<WorkspaceRootRow>> {
  const rows = await queryStrict<{
    domain_id: string; owner_user_id: string | null; title: string;
    created_at: Date; updated_at: Date;
  }>(
    `SELECT domain_id, owner_user_id, title, created_at, updated_at
       FROM workspace_root
      WHERE domain = $1 AND (owner_user_id IS NULL OR owner_user_id = $2)
      ORDER BY updated_at DESC`,
    [domain, userId],
  );
  return rows.map((r) => ({
    domain, id: r.domain_id, ownerUserId: r.owner_user_id, title: r.title,
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
  }));
}

/* ── 内容（对象存储） ── */

export async function putWorkspaceFile(
  segment: WorkspaceSegment, id: string, rel: string, content: string | Uint8Array,
): Promise<void> {
  const s3 = getS3();
  if (!s3) throw new Error("workspace storage requires S3/MinIO (SKOOB_S3_*)");
  await ensureWorkspaceRoot(segment, id);
  const body = typeof content === "string" ? Buffer.from(content, "utf-8") : Buffer.from(content);
  await s3.send(new PutObjectCommand({
    Bucket: bucketName(), Key: objectKey(segment, id, rel), Body: body,
    ContentType: "application/octet-stream",
  }));
}

export async function readWorkspaceFile(
  segment: WorkspaceSegment, id: string, rel: string,
): Promise<string | null> {
  const s3 = getS3();
  if (!s3) return null;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: objectKey(segment, id, rel) }));
    return await res.Body?.transformToString("utf-8") ?? null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).name;
    if (code === "NoSuchKey" || code === "404") return null;
    throw error;
  }
}

export async function readWorkspaceBinary(
  segment: WorkspaceSegment, id: string, rel: string,
): Promise<Uint8Array | null> {
  const s3 = getS3();
  if (!s3) return null;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: objectKey(segment, id, rel) }));
    const bytes = await res.Body?.transformToByteArray();
    return bytes ?? null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).name;
    if (code === "NoSuchKey" || code === "404") return null;
    throw error;
  }
}

/** 这棵树下的所有键（相对 id 根），按前缀过滤。 */
export async function listWorkspaceFiles(segment: WorkspaceSegment, id: string, prefix = ""): Promise<string[]> {
  const s3 = getS3();
  if (!s3) return [];
  const root = `${segment}/${id}/`;
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: bucketName(), Prefix: root + prefix, MaxKeys: 1000,
      ...(token ? { ContinuationToken: token } : {}),
    }));
    for (const item of res.Contents ?? []) {
      if (item.Key) keys.push(item.Key.slice(root.length));
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

export async function deleteWorkspaceFile(segment: WorkspaceSegment, id: string, rel: string): Promise<void> {
  const s3 = getS3();
  if (!s3) return;
  await s3.send(new DeleteObjectsCommand({
    Bucket: bucketName(), Delete: { Objects: [{ Key: objectKey(segment, id, rel) }] },
  })).catch(() => undefined);
}

export async function deleteWorkspaceRootRow(segment: WorkspaceSegment, id: string): Promise<void> {
  await queryStrict(
    `DELETE FROM workspace_root WHERE domain = $1 AND domain_id = $2`,
    [segment, id],
  ).catch(() => undefined);
}

export async function renameWorkspaceRoot(
  segment: WorkspaceSegment, oldId: string, newId: string,
): Promise<void> {
  await queryStrict(
    `UPDATE workspace_root SET domain_id = $3, updated_at = now()
      WHERE domain = $1 AND domain_id = $2`,
    [segment, oldId, newId],
  ).catch(() => undefined);
}

export async function deleteWorkspaceTree(segment: WorkspaceSegment, id: string): Promise<void> {
  const s3 = getS3();
  if (!s3) return;
  const keys = await listWorkspaceFiles(segment, id);
  if (keys.length === 0) return;
  await s3.send(new DeleteObjectsCommand({
    Bucket: bucketName(),
    Delete: { Objects: keys.map((rel) => ({ Key: `${segment}/${id}/${rel}` })) },
  })).catch(() => undefined);
}
