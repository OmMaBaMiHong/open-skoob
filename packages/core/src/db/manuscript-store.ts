/**
 * 书稿备份 —— 用户核心产出的保护。
 *
 * `books/<id>/` 是用户写出来的东西：正文、大纲、世界观、角色卡。此前它**只存在
 * 本地磁盘**，换台机器就没了、误删就没了（现在整个项目只有一份手动备份）。
 * 这跟「没有母本这本书意义不大」是同一个道理——书稿丢了，什么资产都无从谈起。
 *
 * 与母本（{@link uploadSource}）的区别：
 *   母本  第三方作品，一次性入库，按 sourceRevision 分目录，**受版权约束**
 *   书稿  用户自己写的，持续变化，按快照时间分目录，**属于用户本人**
 * 所以书稿不进公共资产库，也不参与分发——它只是备份与跨设备同步。
 */
import { createHash } from "node:crypto";
import {
  PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
import { getS3 } from "./source-store.js";

function bucket(): string {
  return process.env.SKOOB_S3_MANUSCRIPT_BUCKET?.trim()
    || process.env.SKOOB_S3_BUCKET?.trim()
    || "skoob-sources";
}

/** 书稿快照保留份数：够回滚，又不至于无限堆积。 */
const KEEP_SNAPSHOTS = 10;

export interface ManuscriptFile {
  /** 相对 books/<id>/ 的路径，如 `chapters/0001.md`。 */
  readonly path: string;
  readonly content: string;
}

export interface SnapshotResult {
  readonly key: string;
  readonly files: number;
  readonly bytes: number;
  /** 内容指纹：与上一次相同则跳过，不产生无意义的快照。 */
  readonly digest: string;
}

/** 快照前缀：`manuscripts/<bookId>/<timestamp>/`。 */
export function manuscriptPrefix(bookId: string, stamp: string): string {
  return `manuscripts/${bookId}/${stamp}/`;
}

/** 整份书稿的内容指纹（路径 + 内容，顺序无关）。 */
export function manuscriptDigest(files: ReadonlyArray<ManuscriptFile>): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    h.update(f.path).update("\0").update(f.content).update("\0");
  }
  return h.digest("hex");
}

/** 最近一次快照的指纹（用于判重）。 */
export async function latestDigest(bookId: string): Promise<string | null> {
  const s3 = getS3();
  if (!s3) return null;
  try {
    const list = await s3.send(new ListObjectsV2Command({
      Bucket: bucket(), Prefix: `manuscripts/${bookId}/`, Delimiter: "/",
    }));
    const stamps = (list.CommonPrefixes ?? [])
      .map((p) => p.Prefix ?? "")
      .filter(Boolean)
      .sort();
    const last = stamps.at(-1);
    if (!last) return null;
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: `${last}manifest.json` }));
    const raw = await res.Body?.transformToString("utf-8");
    return raw ? (JSON.parse(raw) as { digest?: string }).digest ?? null : null;
  } catch {
    return null;
  }
}

/**
 * 备份一份书稿快照。
 *
 * 内容没变就**跳过**——写作过程中会频繁触发，每次都传等于把同一份书稿
 * 存十几遍，快照位很快被占满，真正需要回滚时反而没有历史可选。
 */
export async function snapshotManuscript(input: {
  readonly bookId: string;
  readonly files: ReadonlyArray<ManuscriptFile>;
  /** 时间戳注入，便于测试可重复。 */
  readonly stamp?: string;
}): Promise<SnapshotResult | null> {
  const s3 = getS3();
  if (!s3 || input.files.length === 0) return null;

  const digest = manuscriptDigest(input.files);
  if (await latestDigest(input.bookId) === digest) return null;   // 没变，不传

  const stamp = input.stamp ?? new Date().toISOString().replace(/[:.]/g, "-");
  const prefix = manuscriptPrefix(input.bookId, stamp);
  let bytes = 0;

  for (const f of input.files) {
    bytes += Buffer.byteLength(f.content, "utf-8");
    await s3.send(new PutObjectCommand({
      Bucket: bucket(), Key: `${prefix}${f.path}`, Body: f.content,
      ContentType: f.path.endsWith(".json") ? "application/json" : "text/markdown; charset=utf-8",
    }));
  }

  await s3.send(new PutObjectCommand({
    Bucket: bucket(), Key: `${prefix}manifest.json`,
    Body: JSON.stringify({
      bookId: input.bookId, stamp, digest,
      files: input.files.map((f) => f.path), bytes,
    }, null, 2),
    ContentType: "application/json",
  }));

  void pruneSnapshots(input.bookId).catch(() => undefined);
  return { key: `s3://${bucket()}/${prefix}`, files: input.files.length, bytes, digest };
}

/** 列出某本书的快照（新→旧）。 */
export async function listSnapshots(bookId: string): Promise<ReadonlyArray<string>> {
  const s3 = getS3();
  if (!s3) return [];
  try {
    const list = await s3.send(new ListObjectsV2Command({
      Bucket: bucket(), Prefix: `manuscripts/${bookId}/`, Delimiter: "/",
    }));
    return (list.CommonPrefixes ?? [])
      .map((p) => (p.Prefix ?? "").split("/").at(-2) ?? "")
      .filter(Boolean)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** 取回某个快照的全部文件（跨设备恢复用）。 */
export async function restoreSnapshot(
  bookId: string, stamp: string,
): Promise<ReadonlyArray<ManuscriptFile>> {
  const s3 = getS3();
  if (!s3) return [];
  const prefix = manuscriptPrefix(bookId, stamp);
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: `${prefix}manifest.json` }));
    const raw = await res.Body?.transformToString("utf-8");
    const manifest = raw ? JSON.parse(raw) as { files?: string[] } : null;
    const out: ManuscriptFile[] = [];
    for (const path of manifest?.files ?? []) {
      const obj = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: `${prefix}${path}` }));
      const content = await obj.Body?.transformToString("utf-8");
      if (content !== undefined) out.push({ path, content });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 清理超出保留数的旧快照。
 *
 * 不做的话，一本长篇写下来会攒出成百上千份全量快照。
 */
async function pruneSnapshots(bookId: string): Promise<void> {
  const s3 = getS3();
  if (!s3) return;
  const stamps = await listSnapshots(bookId);
  const stale = stamps.slice(KEEP_SNAPSHOTS);
  for (const stamp of stale) {
    const prefix = manuscriptPrefix(bookId, stamp);
    const list = await s3.send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix }));
    const keys = (list.Contents ?? []).map((o) => ({ Key: o.Key! })).filter((k) => k.Key);
    if (keys.length === 0) continue;
    await s3.send(new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: keys } }));
  }
}
