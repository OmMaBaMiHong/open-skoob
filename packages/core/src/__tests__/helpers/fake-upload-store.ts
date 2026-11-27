/**
 * 内存版母本上传存储 —— 只给「采集算法」的用例用。
 *
 * 真身是「Postgres 登记 + 对象存储多段上传」（`db/upload-store.ts`），
 * 它的存储语义由 `upload-store.test.ts` 打真库真对象存储钉死。
 * 这里这份只要行为一致到够跑采集那套逻辑：下载、重定向、编码归一、断点续传。
 * 那些是引擎自己的算法，不该为了测它们去起数据库和对象存储。
 *
 * 与真实现的一个有意差异：这里**不强制 5 MiB 的分片下限** —— 那是对象存储的
 * 限制，采集用例用十几字节的分片来构造边界，没必要跟着受限。
 *
 * ⚠️ 改这里之前先看 upload-store.test.ts：两边语义漂了，这边的绿灯就是假的。
 */
import { createHash } from "node:crypto";
import type {
  TianwangOriginalSource, TianwangUpload, TianwangUploadPart,
} from "../../tianwang/source-library/model.js";
import type {
  CreateTianwangUploadInput, TianwangUploadStorePort,
} from "../../tianwang/source-library/upload-store.js";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

interface Entry {
  readonly meta: CreateTianwangUploadInput & { readonly id: string };
  readonly parts: Map<number, { start: number; endExclusive: number; sha256: string; bytes: Uint8Array }>;
  status: "uploading" | "completed";
  sha256?: string;
}

export class FakeUploadStore implements TianwangUploadStorePort {
  private readonly entries = new Map<string, Entry>();
  private readonly bySource = new Set<string>();

  constructor(private readonly idFactory: () => string) {}

  async create(input: CreateTianwangUploadInput): Promise<TianwangUpload> {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(input.sourceId)) {
      throw new Error(`sourceId is invalid: ${input.sourceId}`);
    }
    if (this.bySource.has(input.sourceId)) throw new Error(`Tianwang source ${input.sourceId} already exists.`);
    this.bySource.add(input.sourceId);
    const id = this.idFactory();
    this.entries.set(id, { meta: { ...input, id }, parts: new Map(), status: "uploading" });
    return this.read(id);
  }

  async read(uploadId: string): Promise<TianwangUpload> {
    const entry = this.entry(uploadId);
    return {
      id: entry.meta.id, sourceId: entry.meta.sourceId, title: entry.meta.title,
      author: entry.meta.author, fileName: entry.meta.fileName,
      byteLength: entry.meta.byteLength, partSize: entry.meta.partSize,
      status: entry.status,
      receivedParts: [...entry.parts.keys()].sort((a, b) => a - b),
    };
  }

  async writePart(uploadId: string, part: TianwangUploadPart): Promise<void> {
    const entry = this.entry(uploadId);
    if (entry.status !== "uploading") throw new Error(`Tianwang upload ${uploadId} is already completed.`);
    const expectedStart = part.partNumber * entry.meta.partSize;
    const expectedEnd = Math.min(entry.meta.byteLength, expectedStart + entry.meta.partSize);
    if (part.total !== entry.meta.byteLength || part.start !== expectedStart || part.endExclusive !== expectedEnd) {
      throw new Error(`Tianwang upload part ${part.partNumber} range is invalid.`);
    }
    if (part.bytes.length !== expectedEnd - expectedStart) {
      throw new Error(`Tianwang upload part ${part.partNumber} byte length is invalid.`);
    }
    if (part.sha256 !== sha(part.bytes)) {
      throw new Error(`Tianwang upload part ${part.partNumber} digest mismatch.`);
    }
    const existing = entry.parts.get(part.partNumber);
    if (existing) {
      const same = existing.start === part.start && existing.endExclusive === part.endExclusive
        && existing.sha256 === part.sha256;
      if (same) return;
      throw new Error(`Tianwang upload part ${part.partNumber} already exists with different content.`);
    }
    entry.parts.set(part.partNumber, {
      start: part.start, endExclusive: part.endExclusive, sha256: part.sha256,
      bytes: Uint8Array.from(part.bytes),
    });
  }

  async complete(uploadId: string, expectedSha256?: string): Promise<TianwangOriginalSource> {
    const entry = this.entry(uploadId);
    const partCount = Math.ceil(entry.meta.byteLength / entry.meta.partSize);
    if (entry.parts.size !== partCount) throw new Error(`Tianwang upload ${uploadId} is incomplete.`);
    const ordered = [...entry.parts.entries()].sort((a, b) => a[0] - b[0]);
    for (const [index, [partNumber, part]] of ordered.entries()) {
      const start = index * entry.meta.partSize;
      const end = Math.min(entry.meta.byteLength, start + entry.meta.partSize);
      if (partNumber !== index || part.start !== start || part.endExclusive !== end) {
        throw new Error(`Tianwang upload ${uploadId} has a non-contiguous part manifest.`);
      }
    }
    const assembled = Buffer.concat(ordered.map(([, p]) => Buffer.from(p.bytes)));
    const actual = sha(assembled);
    if (assembled.length !== entry.meta.byteLength) {
      throw new Error(`Tianwang upload ${uploadId} final byte length mismatch.`);
    }
    if (expectedSha256 !== undefined && actual !== expectedSha256) {
      throw new Error(`Tianwang upload ${uploadId} final digest mismatch.`);
    }
    entry.status = "completed";
    entry.sha256 = actual;
    this.assembled.set(entry.meta.sourceId, assembled);
    return {
      sourceId: entry.meta.sourceId, title: entry.meta.title, author: entry.meta.author,
      fileName: entry.meta.fileName, byteLength: entry.meta.byteLength,
      sha256: actual, storagePath: `memory://${entry.meta.sourceId}/${entry.meta.fileName}`,
    };
  }

  /** 用例要核对「传上去的到底是什么」时用（键是 sourceId）。 */
  readonly assembled = new Map<string, Buffer>();

  async readOriginal(sourceId: string): Promise<Uint8Array> {
    const bytes = this.assembled.get(sourceId);
    if (!bytes) throw new Error(`Tianwang source ${sourceId} has no completed original.`);
    return bytes;
  }

  private entry(uploadId: string): Entry {
    const entry = this.entries.get(uploadId);
    if (!entry) throw new Error(`Tianwang upload ${uploadId} not found.`);
    return entry;
  }
}
