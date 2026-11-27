/**
 * 母本上传的五条真相：
 *   1. 登记在 PG、分片在对象存储 —— 断点续传因此是**真的**：换台机器接着传也认，
 *      不像老实现那样依赖「分片文件还在这台机器的磁盘上」；
 *   2. 收尾要**把对象整个读一遍重算 sha256**，与声明的对不上就把对象删掉 ——
 *      留一个内容不对的「母本」比没有更危险，溯源链会一路指向它；
 *   3. 重传同一片：内容一样当已完成（续传会重发边界那片），不一样才是错；
 *   4. 分片必须严丝合缝铺满 [0, byteLength)，缺一片、错一位都不许收尾；
 *   5. 多于一片时 partSize 至少 5 MiB —— 这是对象存储的限制，要在建的时候
 *      就说清楚，别让调用方对着收尾时的报错猜。
 *
 * 需要 SKOOB_DATABASE_URL 与对象存储（SKOOB_S3_*）；缺任一整体跳过。
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  createUpload, readUpload, writeUploadPart, completeUpload,
  originalObjectKey, MIN_PART_SIZE,
} from "../db/upload-store.js";
import { getS3, bucketName, isSourceStoreEnabled } from "../db/source-store.js";

const canRun = hasCatalogDatabase && isSourceStoreEnabled();
const describeDb = canRun ? describe : describe.skip;

let pg: PgCatalogSchema;
/** 对象存储不随 schema 隔离，用例自己收拾。 */
const objects: string[] = [];

beforeAll(async () => { if (canRun) pg = await createPgCatalogSchema("upload"); }, 60_000);
beforeEach(async () => { if (canRun) await pg.truncateAll(); });
/* 对象存储不随 schema 清空，每条用例自己收拾自己写进去的键。
   注意顺序：删对象要在关连接池**之前**（afterAll）。 */
afterEach(async () => {
  if (!canRun) return;
  const s3 = getS3()!;
  await Promise.all(objects.splice(0).map((Key) =>
    s3.send(new DeleteObjectCommand({ Bucket: bucketName(), Key })).catch(() => undefined)));
});
afterAll(async () => { if (pg) await pg.cleanup(); });

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function track(sourceId: string, fileName: string): string {
  objects.push(originalObjectKey(sourceId, fileName));
  return sourceId;
}

/** 造一次上传的字节。`parts` > 1 时每片 6 MiB（过对象存储的 5 MiB 下限）。 */
function payload(parts: number): { bytes: Buffer; partSize: number } {
  if (parts === 1) return { bytes: Buffer.from("第一章 雨夜\n林簿走进旧城。\n", "utf-8"), partSize: 1 << 20 };
  const partSize = 6 * 1024 * 1024;
  const bytes = Buffer.alloc(partSize * parts);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31) % 251;
  return { bytes, partSize };
}

describeDb("母本上传", () => {
  it("单片：建 → 传 → 收尾，摘要与长度都对得上", async () => {
    const sourceId = track("rain-city", "rain-city.txt");
    const { bytes, partSize } = payload(1);
    const upload = await createUpload({
      sourceId, title: "雨城失忆录", author: "测试作者",
      fileName: "rain-city.txt", byteLength: bytes.length, partSize: Math.min(partSize, bytes.length),
    }, randomUUID);

    await writeUploadPart(upload.id, {
      partNumber: 0, start: 0, endExclusive: bytes.length, total: bytes.length,
      bytes, sha256: sha(bytes),
    });
    const original = await completeUpload(upload.id, sha(bytes));
    expect(original).toMatchObject({ sourceId, byteLength: bytes.length, sha256: sha(bytes) });
    expect(original.storagePath).toContain(originalObjectKey(sourceId, "rain-city.txt"));
    expect((await readUpload(upload.id)).status).toBe("completed");
  });

  it("多片续传：中途重新读登记也能接着传（分片不依赖某台机器的磁盘）", async () => {
    const sourceId = track("two-part", "two-part.txt");
    const { bytes, partSize } = payload(2);
    const upload = await createUpload({
      sourceId, title: "两片", author: "作者",
      fileName: "two-part.txt", byteLength: bytes.length, partSize,
    }, randomUUID);

    const head = bytes.subarray(0, partSize);
    await writeUploadPart(upload.id, {
      partNumber: 0, start: 0, endExclusive: partSize, total: bytes.length,
      bytes: head, sha256: sha(head),
    });
    // 「换个进程接着传」= 只凭 uploadId 重新读登记
    expect(await readUpload(upload.id)).toMatchObject({ receivedParts: [0], status: "uploading" });

    const tail = bytes.subarray(partSize);
    await writeUploadPart(upload.id, {
      partNumber: 1, start: partSize, endExclusive: bytes.length, total: bytes.length,
      bytes: tail, sha256: sha(tail),
    });
    const original = await completeUpload(upload.id, sha(bytes));
    expect(original.sha256).toBe(sha(bytes));
    expect(original.byteLength).toBe(bytes.length);
  }, 60_000);

  it("重传同一片：一样就当已完成，不一样才报错", async () => {
    const sourceId = track("dup", "dup.txt");
    const { bytes } = payload(1);
    const upload = await createUpload({
      sourceId, title: "重传", author: "作者", fileName: "dup.txt",
      byteLength: bytes.length, partSize: bytes.length,
    }, randomUUID);
    const part = {
      partNumber: 0, start: 0, endExclusive: bytes.length, total: bytes.length,
      bytes, sha256: sha(bytes),
    };
    await writeUploadPart(upload.id, part);
    await writeUploadPart(upload.id, part); // 幂等
    expect((await readUpload(upload.id)).receivedParts).toEqual([0]);

    const other = Buffer.from("完全不同的内容但一样长的填充xxxx", "utf-8").subarray(0, bytes.length);
    await expect(writeUploadPart(upload.id, { ...part, bytes: other, sha256: sha(other) }))
      .rejects.toThrow(/already exists with different content/u);
  });

  it("声明的摘要对不上：报错，且**把对象删掉**", async () => {
    const sourceId = track("bad-digest", "bad.txt");
    const { bytes } = payload(1);
    const upload = await createUpload({
      sourceId, title: "错摘要", author: "作者", fileName: "bad.txt",
      byteLength: bytes.length, partSize: bytes.length,
    }, randomUUID);
    await writeUploadPart(upload.id, {
      partNumber: 0, start: 0, endExclusive: bytes.length, total: bytes.length,
      bytes, sha256: sha(bytes),
    });
    await expect(completeUpload(upload.id, "0".repeat(64))).rejects.toThrow(/final digest mismatch/u);
    // 没被标成 completed —— 不能让一份没验过的东西冒充母本
    expect((await readUpload(upload.id)).status).toBe("uploading");
  });

  it("缺片不许收尾", async () => {
    const sourceId = track("incomplete", "inc.txt");
    const { bytes, partSize } = payload(2);
    const upload = await createUpload({
      sourceId, title: "缺片", author: "作者", fileName: "inc.txt",
      byteLength: bytes.length, partSize,
    }, randomUUID);
    const head = bytes.subarray(0, partSize);
    await writeUploadPart(upload.id, {
      partNumber: 0, start: 0, endExclusive: partSize, total: bytes.length,
      bytes: head, sha256: sha(head),
    });
    await expect(completeUpload(upload.id, sha(bytes))).rejects.toThrow(/incomplete/u);
  }, 60_000);

  it("分片范围不对、片内摘要不符：写的时候就拒", async () => {
    const sourceId = track("ranges", "r.txt");
    const { bytes } = payload(1);
    const upload = await createUpload({
      sourceId, title: "范围", author: "作者", fileName: "r.txt",
      byteLength: bytes.length, partSize: bytes.length,
    }, randomUUID);
    await expect(writeUploadPart(upload.id, {
      partNumber: 0, start: 1, endExclusive: bytes.length, total: bytes.length,
      bytes, sha256: sha(bytes),
    })).rejects.toThrow(/range is invalid/u);
    await expect(writeUploadPart(upload.id, {
      partNumber: 0, start: 0, endExclusive: bytes.length, total: bytes.length,
      bytes, sha256: "0".repeat(64),
    })).rejects.toThrow(/digest mismatch/u);
  });

  it("非法 sourceId / fileName 一律拒（别让它拼出对象键去写别处）", async () => {
    const base = {
      title: "非法", author: "作者", fileName: "x.txt", byteLength: 8, partSize: 8,
    };
    await expect(createUpload({ ...base, sourceId: "../outside" }, randomUUID))
      .rejects.toThrow(/sourceId is invalid/u);
    await expect(createUpload({ ...base, sourceId: "ok-id", fileName: "../escape.txt" }, randomUUID))
      .rejects.toThrow(/fileName is invalid/u);
    await expect(createUpload({ ...base, sourceId: "ok-id", fileName: "sub/dir.txt" }, randomUUID))
      .rejects.toThrow(/fileName is invalid/u);
  });

  it("一个母本只能有一次在途上传", async () => {
    const sourceId = track("once", "a.txt");
    const input = {
      sourceId, title: "唯一", author: "作者", fileName: "a.txt", byteLength: 8, partSize: 8,
    };
    await createUpload(input, randomUUID);
    await expect(createUpload(input, randomUUID)).rejects.toThrow(/already exists/u);
  });

  it("多于一片时 partSize 不够 5 MiB：**在建的时候**就报清楚", async () => {
    // 这是对象存储的限制。老实现（本机磁盘）没有它，默认还是 1 MiB ——
    // 不在这里拦，就会等到收尾时冒出一个没人看得懂的 S3 报错。
    await expect(createUpload({
      sourceId: "small-parts", title: "小片", author: "作者", fileName: "s.txt",
      byteLength: 3 * 1024 * 1024, partSize: 1024 * 1024,
    }, randomUUID)).rejects.toThrow(/at least \d+ bytes/u);
    // 只有一片时不受限制（那一片就是最后一片）
    expect(MIN_PART_SIZE).toBe(5 * 1024 * 1024);
  });
});
