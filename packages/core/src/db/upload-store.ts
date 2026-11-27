/**
 * 母本上传 —— 断点续传的登记（Postgres）+ 分片（S3 / MinIO 多段上传）。
 *
 * 替代 `.skoob/tianwang/source-library.sqlite`。老形状是「SQLite 记哪些分片到了
 * ＋ 分片文件躺在本机磁盘」，这两半是一个整体：只把索引搬走就会出现「库里说第
 * 7 片到了，而这台机器的磁盘上没有」。所以一起搬。
 *
 * 换成对象存储的原生多段上传之后，顺带解决了两件老实现做不到的事：
 *   1. **断点续传变成真的** —— 分片不在某台机器的磁盘上，换台机器接着传也认；
 *   2. **收尾不再把整本读进内存** —— 拼接由对象存储在服务端做，我们只回传 ETag。
 *
 * 保留的那条硬保证：收尾后**从头到尾重算一遍整文件 sha256**，与调用方声明的
 * `expectedSha256` 核对，对不上就把对象删掉。逐片校验加上分片严丝合缝地铺满
 * [0, byteLength) 只能推出「拼出来的东西是确定的」，推不出「它就是你要传的那个」。
 */
import { createHash } from "node:crypto";
import {
  CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand,
} from "@aws-sdk/client-s3";
import { queryStrict } from "./pool.js";
import { getS3, bucketName } from "./source-store.js";
import { currentUserId } from "../llm/credential-port.js";

/** 对象存储的多段上传要求：除最后一片外，每片至少 5 MiB。 */
export const MIN_PART_SIZE = 5 * 1024 * 1024;

export interface UploadRecord {
  readonly id: string;
  readonly sourceId: string;
  readonly title: string;
  readonly author: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly partSize: number;
  readonly status: "uploading" | "completed";
  readonly receivedParts: ReadonlyArray<number>;
  /** 谁建的在途上传。NULL = 038 迁移前的存量。 */
  readonly ownerUserId?: string | null;
}

export interface OriginalSourceRecord {
  readonly sourceId: string;
  readonly title: string;
  readonly author: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly storagePath: string;
}

export interface CreateUploadInput {
  readonly sourceId: string;
  readonly title: string;
  readonly author: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly partSize: number;
}

export interface UploadPartInput {
  readonly partNumber: number;
  readonly start: number;
  readonly endExclusive: number;
  readonly total: number;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

/* ── 校验 ── */

const num = (v: string | number): number => Number(v);
const digestOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function assertSourceId(value: string): void {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(value)) throw new Error(`sourceId is invalid: ${value}`);
}
function assertUploadId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) throw new Error(`uploadId is invalid: ${value}`);
}
function required(value: string, name: string): void {
  if (!value.trim()) throw new Error(`${name} is required.`);
}
/** 只收纯文件名：带路径分隔符或 `..` 的一律拒，别让它拼出对象键去写别处。 */
function safeFileName(value: string): string {
  const fileName = value.trim();
  if (!fileName || fileName === "." || fileName === ".." || /[/\\]/u.test(fileName)) {
    throw new Error("fileName is invalid.");
  }
  return fileName;
}

function requireS3() {
  const s3 = getS3();
  if (!s3) {
    throw new Error(
      "母本上传需要对象存储：请配 SKOOB_S3_ENDPOINT / SKOOB_S3_ACCESS_KEY / SKOOB_S3_SECRET_KEY"
      + "（本地起 MinIO：docker compose up -d minio）。",
    );
  }
  return s3;
}

/** 母本的最终对象键。 */
export function originalObjectKey(sourceId: string, fileName: string): string {
  return `tianwang/sources/${sourceId}/original/${fileName}`;
}

/* ── 读 ── */

interface UploadRow {
  id: string; source_id: string; title: string; author: string; file_name: string;
  byte_length: string | number; part_size: string | number;
  status: "uploading" | "completed"; s3_upload_id: string; object_key: string;
  original_sha256: string | null; owner_user_id: string | null;
}

async function readRow(uploadId: string): Promise<UploadRow> {
  assertUploadId(uploadId);
  const rows = await queryStrict<UploadRow>(
    `SELECT slug AS id, source_id, title, author, file_name, byte_length, part_size,
       status, s3_upload_id, object_key, original_sha256, owner_user_id
     FROM tianwang_upload WHERE slug = $1`,
    [uploadId],
  );
  if (!rows[0]) throw new Error(`Tianwang upload ${uploadId} not found.`);
  return rows[0];
}

export async function readUpload(uploadId: string): Promise<UploadRecord> {
  const row = await readRow(uploadId);
  const parts = await queryStrict<{ part_number: number }>(
    "SELECT part_number FROM tianwang_upload_part WHERE upload_id = $1 ORDER BY part_number ASC",
    [uploadId],
  );
  return {
    id: row.id, sourceId: row.source_id, title: row.title, author: row.author,
    fileName: row.file_name, byteLength: num(row.byte_length), partSize: num(row.part_size),
    status: row.status, receivedParts: parts.map((p) => p.part_number),
    ownerUserId: row.owner_user_id,
  };
}

/**
 * 这个人能不能动这个在途上传（续传分片 / 收尾）。
 * 无主的（038 之前的存量）放行；有主的只有主人能动。
 */
export async function canWriteUpload(uploadId: string, userId: string | null): Promise<boolean> {
  assertUploadId(uploadId);
  const rows = await queryStrict<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM tianwang_upload WHERE slug = $1`, [uploadId],
  );
  if (!rows[0]) return false;
  const owner = rows[0].owner_user_id;
  return owner === null || owner === userId;
}

/* ── 建 ── */

export async function createUpload(
  input: CreateUploadInput,
  idFactory: () => string,
): Promise<UploadRecord> {
  assertSourceId(input.sourceId);
  required(input.title, "title");
  required(input.author, "author");
  const fileName = safeFileName(input.fileName);
  if (!Number.isInteger(input.byteLength) || input.byteLength < 1) {
    throw new Error("byteLength must be a positive integer.");
  }
  if (!Number.isInteger(input.partSize) || input.partSize < 1 || input.partSize > input.byteLength) {
    throw new Error("partSize must be a positive integer no larger than byteLength.");
  }
  /* 多段上传只允许**最后一片**小于 5 MiB。只有一片时那一片就是最后一片，随意。
     这条限制是对象存储的，不是我们加的 —— 说清楚，别让调用方对着 S3 的报错猜。 */
  const partCount = Math.ceil(input.byteLength / input.partSize);
  if (partCount > 1 && input.partSize < MIN_PART_SIZE) {
    throw new Error(
      `partSize must be at least ${MIN_PART_SIZE} bytes when the upload has more than one part `
      + `(object storage requires it); got ${input.partSize} for ${partCount} parts.`,
    );
  }

  const existing = await queryStrict<{ id: string }>(
    "SELECT slug AS id FROM tianwang_upload WHERE source_id = $1", [input.sourceId],
  );
  if (existing[0]) throw new Error(`Tianwang source ${input.sourceId} already exists.`);

  const id = idFactory();
  assertUploadId(id);
  const key = originalObjectKey(input.sourceId, fileName);
  const s3 = requireS3();
  const created = await s3.send(new CreateMultipartUploadCommand({
    Bucket: bucketName(), Key: key, ContentType: "application/octet-stream",
  }));
  if (!created.UploadId) throw new Error("Object storage did not return a multipart upload id.");

  try {
    await queryStrict(
      `INSERT INTO tianwang_upload
         (slug, source_id, title, author, file_name, byte_length, part_size, status, s3_upload_id, object_key, owner_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'uploading',$8,$9,$10)`,
      [id, input.sourceId, input.title.trim(), input.author.trim(), fileName,
        input.byteLength, input.partSize, created.UploadId, key, currentUserId()],
    );
  } catch (error) {
    // 登记失败就把对象存储那半也收掉，别留一个没人认领的在途上传（S3 会一直计费）。
    await s3.send(new AbortMultipartUploadCommand({
      Bucket: bucketName(), Key: key, UploadId: created.UploadId,
    })).catch(() => undefined);
    throw error;
  }
  return readUpload(id);
}

/* ── 写一片 ── */

function validatePart(upload: UploadRecord, part: UploadPartInput): void {
  if (!Number.isInteger(part.partNumber) || part.partNumber < 0) {
    throw new Error("partNumber must be a non-negative integer.");
  }
  const expectedStart = part.partNumber * upload.partSize;
  const expectedEnd = Math.min(upload.byteLength, expectedStart + upload.partSize);
  if (part.total !== upload.byteLength || part.start !== expectedStart || part.endExclusive !== expectedEnd) {
    throw new Error(`Tianwang upload part ${part.partNumber} range is invalid.`);
  }
  if (part.bytes.length !== expectedEnd - expectedStart) {
    throw new Error(`Tianwang upload part ${part.partNumber} byte length is invalid.`);
  }
}

export async function writeUploadPart(uploadId: string, part: UploadPartInput): Promise<void> {
  const row = await readRow(uploadId);
  const upload = await readUpload(uploadId);
  if (upload.status !== "uploading") throw new Error(`Tianwang upload ${uploadId} is already completed.`);
  validatePart(upload, part);
  if (part.sha256 !== digestOf(part.bytes)) {
    throw new Error(`Tianwang upload part ${part.partNumber} digest mismatch.`);
  }

  const existing = await queryStrict<{ start_offset: string | number; end_offset: string | number; sha256: string }>(
    "SELECT start_offset, end_offset, sha256 FROM tianwang_upload_part WHERE upload_id = $1 AND part_number = $2",
    [uploadId, part.partNumber],
  );
  if (existing[0]) {
    // 重传同一片：内容一致就当已完成（断点续传会重发边界那片），不一致才是错。
    const same = num(existing[0].start_offset) === part.start
      && num(existing[0].end_offset) === part.endExclusive
      && existing[0].sha256 === part.sha256;
    if (same) return;
    throw new Error(`Tianwang upload part ${part.partNumber} already exists with different content.`);
  }

  // 对象存储的分片号从 1 开始，我们对外是 0 开始 —— 只在这一层换算。
  const uploaded = await requireS3().send(new UploadPartCommand({
    Bucket: bucketName(), Key: row.object_key, UploadId: row.s3_upload_id,
    PartNumber: part.partNumber + 1, Body: part.bytes,
  }));
  if (!uploaded.ETag) throw new Error(`Object storage did not return an ETag for part ${part.partNumber}.`);

  await queryStrict(
    `INSERT INTO tianwang_upload_part (upload_id, part_number, start_offset, end_offset, sha256, etag)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (upload_id, part_number) DO NOTHING`,
    [uploadId, part.partNumber, part.start, part.endExclusive, part.sha256, uploaded.ETag],
  );
}

/* ── 收尾 ── */

interface PartRow {
  part_number: number; start_offset: string | number; end_offset: string | number; etag: string;
}

/** 分片必须严丝合缝地铺满 [0, byteLength)，缺一片、错一位都不许收尾。 */
async function completeParts(upload: UploadRecord): Promise<ReadonlyArray<PartRow>> {
  const partCount = Math.ceil(upload.byteLength / upload.partSize);
  const parts = await queryStrict<PartRow>(
    `SELECT part_number, start_offset, end_offset, etag
     FROM tianwang_upload_part WHERE upload_id = $1 ORDER BY part_number ASC`,
    [upload.id],
  );
  if (parts.length !== partCount) throw new Error(`Tianwang upload ${upload.id} is incomplete.`);
  for (const [index, part] of parts.entries()) {
    const start = index * upload.partSize;
    const end = Math.min(upload.byteLength, start + upload.partSize);
    if (part.part_number !== index || num(part.start_offset) !== start || num(part.end_offset) !== end) {
      throw new Error(`Tianwang upload ${upload.id} has a non-contiguous part manifest.`);
    }
  }
  return parts;
}

/** 把对象整个读一遍算 sha256。流式，内存是常数，不落盘。 */
async function objectSha256(key: string): Promise<{ sha256: string; byteLength: number }> {
  const res = await requireS3().send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
  const hash = createHash("sha256");
  let byteLength = 0;
  const body = res.Body as AsyncIterable<Uint8Array> | undefined;
  if (!body) throw new Error(`Object ${key} has no body.`);
  for await (const chunk of body) {
    hash.update(chunk);
    byteLength += chunk.length;
  }
  return { sha256: hash.digest("hex"), byteLength };
}

/**
 * 收尾。
 *
 * `expectedSha256` 可省：**续传时省**。多段上传的分片一旦交给对象存储就读不回来，
 * 所以续传的那一端算不出「整份文件应该是什么摘要」。老实现在这种情况下是读回
 * 自己存的分片算一个摘要、再拿它跟自己比 —— 那是重言式，attest 不了任何东西。
 * 这里不假装：省掉就是「以拼出来的对象为准」，逐片摘要在写入时已经校过。
 * 一次性下完（没断过）时照旧传进来，那才是真正的端到端校验。
 */
export async function completeUpload(
  uploadId: string, expectedSha256?: string,
): Promise<OriginalSourceRecord> {
  if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(expectedSha256)) {
    throw new Error("expectedSha256 is invalid.");
  }
  const row = await readRow(uploadId);
  const upload = await readUpload(uploadId);

  // 已收尾过：幂等返回，但摘要对不上要报 —— 那说明调用方拿的不是同一份文件。
  if (row.status === "completed" && row.original_sha256) {
    if (expectedSha256 !== undefined && row.original_sha256 !== expectedSha256) {
      throw new Error("Completed upload digest does not match expectedSha256.");
    }
    return {
      sourceId: upload.sourceId, title: upload.title, author: upload.author,
      fileName: upload.fileName, byteLength: upload.byteLength,
      sha256: row.original_sha256, storagePath: `s3://${bucketName()}/${row.object_key}`,
    };
  }

  const parts = await completeParts(upload);
  await requireS3().send(new CompleteMultipartUploadCommand({
    Bucket: bucketName(), Key: row.object_key, UploadId: row.s3_upload_id,
    MultipartUpload: {
      Parts: parts.map((p) => ({ PartNumber: p.part_number + 1, ETag: p.etag })),
    },
  }));

  const actual = await objectSha256(row.object_key);
  if (actual.byteLength !== upload.byteLength
    || (expectedSha256 !== undefined && actual.sha256 !== expectedSha256)) {
    /* 对不上就把对象删掉：留着一个内容不对的「母本」比没有更危险 ——
       溯源链会一路指向它，而没人会再去核对一遍。 */
    await requireS3().send(new DeleteObjectCommand({ Bucket: bucketName(), Key: row.object_key }))
      .catch(() => undefined);
    throw new Error(
      actual.byteLength !== upload.byteLength
        ? `Tianwang upload ${uploadId} final byte length mismatch.`
        : `Tianwang upload ${uploadId} final digest mismatch.`,
    );
  }

  await queryStrict(
    "UPDATE tianwang_upload SET status = 'completed', original_sha256 = $2 WHERE slug = $1",
    [uploadId, actual.sha256],
  );
  return {
    sourceId: upload.sourceId, title: upload.title, author: upload.author,
    fileName: upload.fileName, byteLength: upload.byteLength,
    sha256: actual.sha256, storagePath: `s3://${bucketName()}/${row.object_key}`,
  };
}

/**
 * 把已收尾的母本整个读回来。
 *
 * 入库（`ingestTianwangSource`）要拿到全部字节做编码归一与分章 —— 它原来是
 * `readFile(storagePath)`，母本进对象存储之后那个假设不成立了。
 */
export async function readOriginalBytes(sourceId: string): Promise<Uint8Array> {
  const source = await readOriginalSource(sourceId);
  if (!source) throw new Error(`Tianwang source ${sourceId} has no completed original.`);
  const key = originalObjectKey(source.sourceId, source.fileName);
  const res = await requireS3().send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
  const body = res.Body as AsyncIterable<Uint8Array> | undefined;
  if (!body) throw new Error(`Object ${key} has no body.`);
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

/** 已收尾母本的整文件摘要（收尾时算过一次，这里直接取，不再重读对象）。 */
export async function uploadDigest(uploadId: string): Promise<string> {
  const row = await readRow(uploadId);
  if (row.status !== "completed" || !row.original_sha256) {
    throw new Error(`Tianwang upload ${uploadId} is incomplete.`);
  }
  return row.original_sha256;
}

/**
 * 删掉一个母本：**对象与登记一起删**。
 *
 * 分开删会留下半截 —— 只删登记，对象在存储里永远没人认领（还一直计费）；
 * 只删对象，登记指着一个不存在的键，读的时候才炸。
 * 在途的上传也一并中止，否则那份多段上传会一直挂着。
 */
export async function deleteOriginalSource(sourceId: string): Promise<void> {
  assertSourceId(sourceId);
  const rows = await queryStrict<UploadRow>(
    `SELECT slug AS id, source_id, title, author, file_name, byte_length, part_size,
       status, s3_upload_id, object_key, original_sha256
     FROM tianwang_upload WHERE source_id = $1`,
    [sourceId],
  );
  const row = rows[0];
  if (!row) return;
  const s3 = getS3();
  if (s3) {
    if (row.status === "completed") {
      await s3.send(new DeleteObjectCommand({ Bucket: bucketName(), Key: row.object_key }))
        .catch(() => undefined);
    } else {
      await s3.send(new AbortMultipartUploadCommand({
        Bucket: bucketName(), Key: row.object_key, UploadId: row.s3_upload_id,
      })).catch(() => undefined);
    }
  }
  // 全库禁用外键（049）：分片行按 upload id 显式删，不再依赖级联。
  const uploads = await queryStrict<{ id: string }>(
    "SELECT slug AS id FROM tianwang_upload WHERE source_id = $1",
    [sourceId],
  );
  if (uploads.length > 0) {
    await queryStrict(
      "DELETE FROM tianwang_upload_part WHERE upload_id = ANY($1::text[])",
      [uploads.map((row) => row.id)],
    );
    await queryStrict(
      "DELETE FROM tianwang_upload WHERE source_id = $1",
      [sourceId],
    );
  }
}

/** 列已登记的母本。 */
export async function listOriginalSources(): Promise<ReadonlyArray<OriginalSourceRecord>> {
  const rows = await queryStrict<UploadRow>(
    `SELECT slug AS id, source_id, title, author, file_name, byte_length, part_size,
       status, s3_upload_id, object_key, original_sha256
     FROM tianwang_upload WHERE status = 'completed' ORDER BY created_at DESC`,
    [],
  );
  return rows.map((r) => ({
    sourceId: r.source_id, title: r.title, author: r.author, fileName: r.file_name,
    byteLength: num(r.byte_length), sha256: r.original_sha256!,
    storagePath: `s3://${bucketName()}/${r.object_key}`,
  }));
}

export async function readOriginalSource(sourceId: string): Promise<OriginalSourceRecord | null> {
  assertSourceId(sourceId);
  const rows = await queryStrict<UploadRow>(
    `SELECT slug AS id, source_id, title, author, file_name, byte_length, part_size,
       status, s3_upload_id, object_key, original_sha256
     FROM tianwang_upload WHERE source_id = $1 AND status = 'completed'`,
    [sourceId],
  );
  const r = rows[0];
  return r ? {
    sourceId: r.source_id, title: r.title, author: r.author, fileName: r.file_name,
    byteLength: num(r.byte_length), sha256: r.original_sha256!,
    storagePath: `s3://${bucketName()}/${r.object_key}`,
  } : null;
}
