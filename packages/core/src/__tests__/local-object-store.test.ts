/**
 * 本地对象存储：用真实的 `@aws-sdk/client-s3` 打过去，仓里用到的命令都要能用。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateBucketCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command,
  PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { startLocalObjectStore, type LocalObjectStore } from "../db/local-object-store.js";

let dir: string;
let store: LocalObjectStore;
let s3: S3Client;
const Bucket = "skoob-sources";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "skoob-local-s3-"));
  store = await startLocalObjectStore({ dataDir: dir });
  s3 = new S3Client({
    endpoint: store.endpoint, region: "us-east-1", forcePathStyle: true,
    credentials: { accessKeyId: store.accessKeyId, secretAccessKey: store.secretAccessKey },
  });
  await s3.send(new CreateBucketCommand({ Bucket }));
});

afterAll(async () => {
  s3?.destroy();
  await store?.stop();
  await rm(dir, { recursive: true, force: true });
});

const text = async (key: string) => {
  const res = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
  return await res.Body!.transformToString("utf-8");
};

describe("本地对象存储", () => {
  it("写入、读回、查元数据；中文和 Windows 不认的字符都能当键", async () => {
    const Key = "books/规则怪谈：夜班/chapters/0001 a:b?.md";
    await s3.send(new PutObjectCommand({ Bucket, Key, Body: "第一章 正文", ContentType: "text/markdown; charset=utf-8" }));
    expect(await text(Key)).toBe("第一章 正文");
    const head = await s3.send(new HeadObjectCommand({ Bucket, Key }));
    expect(head.ContentType).toBe("text/markdown; charset=utf-8");
    expect(head.ContentLength).toBe(Buffer.byteLength("第一章 正文"));
  });

  it("按范围读", async () => {
    await s3.send(new PutObjectCommand({ Bucket, Key: "r.txt", Body: "0123456789" }));
    const res = await s3.send(new GetObjectCommand({ Bucket, Key: "r.txt", Range: "bytes=2-5" }));
    expect(await res.Body!.transformToString()).toBe("2345");
  });

  it("不存在的键：Get 报 NoSuchKey，Head 报 404", async () => {
    await expect(s3.send(new GetObjectCommand({ Bucket, Key: "nope" }))).rejects.toMatchObject({ name: "NoSuchKey" });
    await expect(s3.send(new HeadObjectCommand({ Bucket, Key: "nope" }))).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  });

  it("按前缀分页列出，再批量删除", async () => {
    for (let i = 0; i < 5; i++) await s3.send(new PutObjectCommand({ Bucket, Key: `list/k${i}`, Body: String(i) }));
    const first = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: "list/", MaxKeys: 3 }));
    expect(first.Contents?.map(o => o.Key)).toEqual(["list/k0", "list/k1", "list/k2"]);
    expect(first.IsTruncated).toBe(true);
    const second = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: "list/", MaxKeys: 3, ContinuationToken: first.NextContinuationToken }));
    expect(second.Contents?.map(o => o.Key)).toEqual(["list/k3", "list/k4"]);
    const deleted = await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: [{ Key: "list/k0" }, { Key: "list/k1" }] } }));
    expect(deleted.Deleted?.map(d => d.Key)).toEqual(["list/k0", "list/k1"]);
    await s3.send(new DeleteObjectCommand({ Bucket, Key: "list/k2" }));
    const left = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: "list/" }));
    expect(left.Contents?.map(o => o.Key)).toEqual(["list/k3", "list/k4"]);
  });

  it("分片上传拼回原文；放弃的上传不留对象", async () => {
    const Key = "uploads/big.txt";
    const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket, Key, ContentType: "text/plain" }));
    const a = await s3.send(new UploadPartCommand({ Bucket, Key, UploadId, PartNumber: 1, Body: "前半" }));
    const b = await s3.send(new UploadPartCommand({ Bucket, Key, UploadId, PartNumber: 2, Body: "后半" }));
    await s3.send(new CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts: [{ PartNumber: 1, ETag: a.ETag }, { PartNumber: 2, ETag: b.ETag }] } }));
    expect(await text(Key)).toBe("前半后半");

    const aborted = await s3.send(new CreateMultipartUploadCommand({ Bucket, Key: "uploads/gone.txt" }));
    await s3.send(new AbortMultipartUploadCommand({ Bucket, Key: "uploads/gone.txt", UploadId: aborted.UploadId }));
    await expect(s3.send(new HeadObjectCommand({ Bucket, Key: "uploads/gone.txt" }))).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  });

  it("预签名直链能直接取；不带本进程的 key 一律拒绝", async () => {
    await s3.send(new PutObjectCommand({ Bucket, Key: "covers/a.png", Body: new Uint8Array([1, 2, 3]), ContentType: "image/png" }));
    const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket, Key: "covers/a.png" }), { expiresIn: 60 });
    const ok = await fetch(url);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect([...new Uint8Array(await ok.arrayBuffer())]).toEqual([1, 2, 3]);
    expect((await fetch(`${store.endpoint}/${Bucket}/covers/a.png`)).status).toBe(403);
  });

  it("拒绝路径穿越", async () => {
    await expect(s3.send(new PutObjectCommand({ Bucket, Key: "../escape.txt", Body: "x" }))).rejects.toBeTruthy();
  });
});
