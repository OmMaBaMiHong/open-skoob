import { createHash } from "node:crypto";
import type { TianwangIngestedSource, TianwangOriginalSource, TianwangUpload } from "./model.js";
import { assertTianwangSourceUrl, type TianwangHostResolver } from "./http-policy.js";
import { ingestTianwangSource, type TianwangSourceWriter } from "./ingest.js";
import type { TianwangSourceCandidate } from "./provider.js";
import type { TianwangUploadStorePort } from "./upload-store.js";

export type TianwangFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface AcquireTianwangSourceInput {
  readonly store: TianwangUploadStorePort;
  readonly candidate: TianwangSourceCandidate;
  readonly fetch?: TianwangFetch;
  readonly resolveHost?: TianwangHostResolver;
  readonly partSize?: number;
  readonly uploadId?: string;
  readonly maxRedirects?: number;
  readonly maxBytes?: number;
}

export interface TianwangAcquiredSource {
  readonly upload: TianwangUpload;
  readonly original: TianwangOriginalSource;
  readonly declaredEncoding: TianwangSourceCandidate["declaredEncoding"];
  readonly canonicalUrl: string;
  readonly etag: string | null;
  readonly lastModified: string | null;
}

export interface AcquireAndIngestTianwangSourceInput extends AcquireTianwangSourceInput {
  /** 母本往哪写。见 {@link TianwangSourceWriter}——不再是本机目录。 */
  readonly writer: TianwangSourceWriter;
}

export interface TianwangAcquiredAndIngestedSource extends TianwangAcquiredSource {
  readonly ingested: TianwangIngestedSource;
}

export async function acquireAndIngestTianwangSource(
  input: AcquireAndIngestTianwangSourceInput,
): Promise<TianwangAcquiredAndIngestedSource> {
  const acquired = await acquireTianwangSource(input);
  const ingested = await ingestTianwangSource({
    writer: input.writer,
    sourceId: acquired.original.sourceId,
    title: acquired.original.title,
    author: acquired.original.author,
    originalPath: acquired.original.storagePath,
    readOriginal: () => input.store.readOriginal(acquired.original.sourceId),
  });
  return { ...acquired, ingested };
}

export async function acquireTianwangSource(input: AcquireTianwangSourceInput): Promise<TianwangAcquiredSource> {
  const candidate = input.candidate;
  if (candidate.availability !== "downloadable" || candidate.rightsBasis === "unknown") {
    throw new Error(`Tianwang source candidate ${candidate.id} is not authorized for download.`);
  }
  const fetcher = input.fetch ?? globalThis.fetch;
  const maxRedirects = input.maxRedirects ?? 3;
  const maxBytes = input.maxBytes ?? 100 * 1024 * 1024;
  /* 分片大小的下限来自对象存储：多段上传除最后一片外每片至少 5 MiB。
     老默认值是 1 MiB —— 那是本机磁盘时代的数，换到对象存储会在收尾时才炸。 */
  const partSize = input.partSize ?? 5 * 1024 * 1024;
  const resumedUpload = input.uploadId ? await input.store.read(input.uploadId) : undefined;
  const resumeOffset = resumedUpload ? contiguousByteLength(resumedUpload) : 0;
  const response = await fetchSource(candidate.sourceUrl, fetcher, input.resolveHost, maxRedirects, resumeOffset);
  if (!response.ok) throw new Error(`Tianwang source download failed with HTTP ${response.status}.`);
  const contentType = response.headers.get("content-type") ?? "";
  if (!/^text\/plain(?:;|$)/iu.test(contentType)) throw new Error(`Tianwang source response must be text/plain, got ${contentType || "none"}.`);
  const contentLength = resolveSourceByteLength(response, resumeOffset, maxBytes);
  if (!response.body) throw new Error("Tianwang source response has no body.");
  const upload = resumedUpload ?? await input.store.create({
    sourceId: sourceIdFor(candidate.id),
    title: candidate.title,
    author: candidate.author,
    fileName: fileNameFor(candidate.sourceUrl),
    byteLength: contentLength,
    partSize: Math.min(partSize, contentLength),
  });
  if (upload.byteLength !== contentLength) throw new Error("Tianwang resumed acquisition length does not match the remote source.");
  /* 一次性下完时 `remoteSha256` 是**整个下载流**的摘要，拿它收尾是真的端到端校验；
     断点续传时这一端只见到尾巴那段，算不出整份的摘要，就不传（见端口注释）。 */
  const resumed = response.status === 206 && resumeOffset > 0;
  const remoteSha256 = await streamIntoUpload(response.body, input.store, upload, resumed ? resumeOffset : 0);
  const original = resumed
    ? await input.store.complete(upload.id)
    : await input.store.complete(upload.id, remoteSha256);
  return {
    upload: await input.store.read(upload.id),
    original,
    declaredEncoding: candidate.declaredEncoding,
    canonicalUrl: response.url || candidate.sourceUrl,
    etag: response.headers.get("etag"),
    lastModified: response.headers.get("last-modified"),
  };
}

async function fetchSource(
  initial: string,
  fetcher: TianwangFetch,
  resolveHost: TianwangHostResolver | undefined,
  maxRedirects: number,
  rangeStart: number,
): Promise<Response> {
  let current = initial;
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    await assertTianwangSourceUrl(current, { resolveHost });
    const response = await fetcher(current, {
      redirect: "manual",
      ...(rangeStart > 0 ? { headers: { Range: `bytes=${rangeStart}-` } } : {}),
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) throw new Error("Tianwang source redirect has no location.");
    current = new URL(location, current).toString();
  }
  throw new Error(`Tianwang source exceeded ${maxRedirects} redirects.`);
}

function parseContentLength(value: string | null, maxBytes: number): number {
  if (!value || !/^\d+$/u.test(value)) throw new Error("Tianwang source download requires a numeric Content-Length.");
  const length = Number(value);
  if (!Number.isSafeInteger(length) || length < 1 || length > maxBytes) throw new Error("Tianwang source Content-Length exceeds policy.");
  return length;
}

function resolveSourceByteLength(response: Response, resumeOffset: number, maxBytes: number): number {
  if (response.status !== 206) return parseContentLength(response.headers.get("content-length"), maxBytes);
  if (resumeOffset === 0) throw new Error("Tianwang source returned an unexpected partial response.");
  const contentRange = response.headers.get("content-range");
  const match = contentRange?.match(/^bytes (\d+)-(\d+)\/(\d+)$/u);
  if (!match) throw new Error("Tianwang source partial response requires a valid Content-Range.");
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)
    || start !== resumeOffset || end < start || total !== end + 1 || total > maxBytes) {
    throw new Error("Tianwang source partial response range does not match the persisted upload.");
  }
  const responseLength = parseContentLength(response.headers.get("content-length"), maxBytes);
  if (responseLength !== total - start) throw new Error("Tianwang source partial response length does not match Content-Range.");
  return total;
}

async function streamIntoUpload(
  body: ReadableStream<Uint8Array>,
  store: TianwangUploadStorePort,
  upload: TianwangUpload,
  startOffset: number,
): Promise<string> {
  const reader = body.getReader();
  const hash = createHash("sha256");
  let pending = Buffer.alloc(0);
  let partNumber = Math.floor(startOffset / upload.partSize);
  let written = startOffset;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      hash.update(next.value);
      pending = Buffer.concat([pending, Buffer.from(next.value)]);
      while (written < upload.byteLength && pending.length >= nextPartLength(upload, partNumber)) {
        const length = nextPartLength(upload, partNumber);
        const bytes = pending.subarray(0, length);
        pending = pending.subarray(length);
        await writePart(store, upload, partNumber, bytes);
        written += bytes.length;
        partNumber += 1;
      }
    }
    if (pending.length > 0) {
      await writePart(store, upload, partNumber, pending);
      written += pending.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (written !== upload.byteLength) throw new Error(`Tianwang source stream length mismatch: expected ${upload.byteLength}, got ${written}.`);
  return hash.digest("hex");
}

async function writePart(store: TianwangUploadStorePort, upload: TianwangUpload, partNumber: number, bytes: Uint8Array): Promise<void> {
  const start = partNumber * upload.partSize;
  await store.writePart(upload.id, {
    partNumber,
    start,
    endExclusive: start + bytes.length,
    total: upload.byteLength,
    bytes,
    sha256: digest(bytes),
  });
}

function contiguousByteLength(upload: TianwangUpload): number {
  let count = 0;
  for (const partNumber of upload.receivedParts) {
    if (partNumber !== count) break;
    count += 1;
  }
  return Math.min(upload.byteLength, count * upload.partSize);
}

function nextPartLength(upload: TianwangUpload, partNumber: number): number {
  const start = partNumber * upload.partSize;
  return Math.min(upload.partSize, upload.byteLength - start);
}

function sourceIdFor(candidateId: string): string {
  const normalized = candidateId.trim().toLowerCase().replace(/[^a-z0-9._-]/gu, "-").replace(/-+/gu, "-").replace(/^-|-$/gu, "");
  if (!normalized) throw new Error(`Tianwang source candidate id cannot become a sourceId: ${candidateId}`);
  return normalized.slice(0, 128);
}

function fileNameFor(sourceUrl: string): string {
  const path = new URL(sourceUrl).pathname.split("/").filter(Boolean).at(-1) ?? "source.txt";
  return path.endsWith(".txt") ? path : `${path}.txt`;
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
