/**
 * 母本存储 —— 拆书/写书的原文落对象存储（S3 / MinIO）。
 *
 * 「没有母本，这本书意义不大」：资产包里只有结构化摘要与引用，
 * 原文在这里。溯源链 `智能体 → evidenceRef → 原文片段` 的最后一跳靠它。
 *
 * ⚠️ bucket 必须**私有**。母本上了平台，"平台不持有原文"这条防线就没了，
 * 真正的红线变成访问控制：一律走服务端签发的短时效 URL，绝不给公开直链。
 * 读片段还有 evidenceRef 的 offset 约束——按引用读，不是想读多少读多少。
 *
 * 可选资产查询在未配置时返回 null / false；母本读写必须报告配置或存储故障。
 */
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import {
  S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListObjectsV2Command, DeleteObjectsCommand, type GetObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { setTimeout as delay } from "node:timers/promises";
import { BackgroundQueue } from "../utils/background-queue.js";

/** 签名 URL 有效期：够下载、短到泄露也没多大用。 */
const SIGNED_URL_TTL_SECONDS = 300;

let client: S3Client | null = null;
let attempted = false;
const storageQueue = new BackgroundQueue(5, Infinity);
const storageSignal = new AsyncLocalStorage<AbortSignal | undefined>();
const pendingWrites = new Map<string, { hash: string; promise: Promise<void> }>();
let throttledUntil = 0;

export function withSourceStoreSignal<T>(signal: AbortSignal | undefined, execute: () => T, inherit = true): T {
  const current = inherit ? storageSignal.getStore() : undefined;
  return storageSignal.run(signal && current ? AbortSignal.any([signal, current]) : signal ?? current, execute);
}

/** A busy MinIO delays the same operation; it does not turn the book into a failed task. */
function queuedStorage<T>(execute: () => Promise<T>): Promise<T> {
  const signal = storageSignal.getStore();
  return storageQueue.run(async () => {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const wait = throttledUntil - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal });
      signal?.throwIfAborted();
      try { return await execute(); }
      catch (error) {
        signal?.throwIfAborted();
        const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } };
        if ([401, 403, 404].includes(failure.$metadata?.httpStatusCode ?? 0)) throw error;
        if (failure.$metadata?.httpStatusCode !== 429 && !["SlowDown", "TooManyRequests", "TooManyRequestsException", "Throttling"].includes(failure.name ?? "")) throw error;
        const waitMs = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)) + Math.floor(Math.random() * 500);
        throttledUntil = Math.max(throttledUntil, Date.now() + waitMs);
        console.warn(`[母本存储] MinIO 限流，任务保留并排队等待 ${waitMs}ms 后重试`);
      }
    }
  }, signal);
}

function bucket(): string {
  return process.env.SKOOB_S3_BUCKET?.trim() || "skoob-sources";
}

/** 同一个 bucket 名字，给同源存储的其他模块用（母本上传的分片也落这里）。 */
export function bucketName(): string {
  return bucket();
}

/**
 * 取 S3 客户端。未配置 `SKOOB_S3_ENDPOINT` 时返回 null —— 正常状态，不是错误。
 * MinIO 需要 forcePathStyle（它不支持 virtual-host 风格的 bucket 寻址）。
 */
export function getS3(): S3Client | null {
  if (attempted) return client;
  attempted = true;
  const endpoint = process.env.SKOOB_S3_ENDPOINT?.trim();
  const accessKeyId = process.env.SKOOB_S3_ACCESS_KEY?.trim();
  const secretAccessKey = process.env.SKOOB_S3_SECRET_KEY?.trim();
  if (!endpoint || !accessKeyId || !secretAccessKey) return null;
  client = new S3Client({
    endpoint,
    region: process.env.SKOOB_S3_REGION?.trim() || "us-east-1",
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
    maxAttempts: 5,
    // MinIO 只允许 16 个并行请求，共享连接池留一半给其他客户端。
    requestHandler: {
      httpAgent: new HttpAgent({ keepAlive: true, maxSockets: 8 }),
      httpsAgent: new HttpsAgent({ keepAlive: true, maxSockets: 8 }),
      connectionTimeout: 5_000, requestTimeout: 60_000, throwOnRequestTimeout: true,
    },
  });
  return client;
}

/**
 * 错误的可重试性在**产生错误的地方**定死，catch 处不许再靠文案猜：
 *   4xx（除 429）＝请求本身错（鉴权被拒/不存在/非法），重试也是同一个答案 → retryable=false；
 *   429/5xx/网络层抖动（连不上/超时/被掐）＝可能自愈 → retryable=true。
 * 挂在错误对象上（`retryable` 字段），上层（验收回读重试等）读到什么就是什么，原样上抛。
 */
function classifyRetryable(error: unknown, meta?: { httpStatusCode?: number }): boolean {
  const e = error as { code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const status = meta?.httpStatusCode ?? e?.$metadata?.httpStatusCode;
  if (typeof status === "number") return status === 429 || status >= 500;
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|timeout|timed?\s*out|aborted|ServiceUnavailable|SlowDown|TooManyRequests/iu
    .test(`${e?.code ?? ""} ${e?.message ?? ""}`);
}

function sourceStoreError(operation: string, key: string, error: unknown, metadata?: { httpStatusCode?: number; requestId?: string }): Error {
  const cause = error as { name?: string; code?: string; message?: string; $metadata?: typeof metadata };
  const meta = cause?.$metadata ?? metadata;
  const details = [cause?.name ?? "Error", cause?.code,
    meta?.httpStatusCode && `HTTP ${meta.httpStatusCode}`, meta?.requestId && `requestId=${meta?.requestId}`].filter(Boolean).join("；");
  return Object.assign(new Error(`对象存储 ${operation} 失败：${key}；${details}；${cause?.message ?? String(error)}`, { cause: error }),
    { name: cause?.name ?? "Error", code: cause?.code, $metadata: meta, retryable: classifyRetryable(error, meta) });
}

/** 请求由 SDK 退避重试；正文流在响应头之后失败时，要重新读取整个对象。 */
export interface SourceObjectCache {
  read(key: string): Promise<Uint8Array | null>;
  list(prefix: string): Promise<readonly { key:string; sha256:string }[]>;
  sha256(key: string): Promise<string | null>;
}
let sourceObjectCache: SourceObjectCache | undefined;
/** The desktop host supplies authenticated, book-scoped cache misses. */
export function setSourceObjectCache(cache?: SourceObjectCache): void { sourceObjectCache=cache; }
export async function cachedSourceHash(key:string):Promise<string | null> { return await sourceObjectCache?.sha256(key) ?? null; }
export async function listCachedSourceObjects(prefix:string):Promise<readonly {key:string;sha256:string}[]> { return await sourceObjectCache?.list(prefix) ?? []; }
export async function listCachedSourceKeys(prefix:string):Promise<readonly string[]> { return (await listCachedSourceObjects(prefix)).map(object=>object.key); }
export async function readSourceObjectText(key: string): Promise<string | null> {
  const bytes=await readSourceObjectBytes(key);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}
export async function readSourceObjectBytes(key: string): Promise<Uint8Array | null> {
  const bytes=await readSourceObject(key, body => body.transformToByteArray());
  return bytes ?? await sourceObjectCache?.read(key) ?? null;
}

async function readSourceObject<T>(key: string, transform: (body: NonNullable<GetObjectCommandOutput["Body"]>) => Promise<T>): Promise<T | null> {
  const s3 = getS3();
  if (!s3) throw new Error(`对象存储未配置（SKOOB_S3_*），无法读取母本：${key}`);
  return queuedStorage(async () => {
    for (let attempt = 1; ; attempt += 1) {
      let response;
      try {
        const signal = storageSignal.getStore();
        response = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: key }), { abortSignal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000) });
        if (!response.Body) throw new Error("EmptyResponseBody：对象存储返回了响应头，却没有正文流");
        return await transform(response.Body);
      } catch (error) {
        const name = (error as { name?: string })?.name;
        if (!response && (name === "NoSuchKey" || name === "NotFound")) return null;
        const failure = sourceStoreError("GetObject", key, error, response?.$metadata);
        if (response?.Body && attempt < 3) {
          console.warn(`[母本存储] 正文流读取失败，第 ${attempt + 1}/3 次读取同一对象：${failure.message}`);
          await delay(200 * 2 ** (attempt - 1), undefined, { signal: storageSignal.getStore() });
          continue;
        }
        if (response?.$metadata && error instanceof Error) Object.assign(error, { $metadata: response.$metadata });
        throw error;
      }
    }
  }).catch(error => { throw sourceStoreError("GetObject", key, error); });
}

/** 重试仍写同一对象键，已经成功的章节保留，不重新开始整本上传。 */
export async function putSourceObject(key: string, body: string | Uint8Array, contentType: string): Promise<void> {
  const s3 = getS3();
  if (!s3) throw new Error("对象存储未配置（SKOOB_S3_*）：母本正文没有别的落脚处。");
  const hash = createHash("sha256").update(body).update(contentType).digest("hex");
  const identity = `${bucket()}/${key}`;
  const previous = pendingWrites.get(identity);
  if (previous?.hash === hash) return previous.promise;
  const payload = typeof body === "string" ? body : Buffer.from(body);
  let operation = "HeadObject";
  const promise = (async () => {
    await previous?.promise.catch(() => undefined);
    await queuedStorage(async () => {
      operation = "HeadObject";
      const options = { abortSignal: storageSignal.getStore() };
      try {
        const existing = await s3.send(new HeadObjectCommand({ Bucket: bucket(), Key: key }), options);
        if (existing.Metadata?.["write-sha256"] === hash) return;
      } catch (error) {
        if (!["NotFound", "NoSuchKey"].includes((error as Error).name)) throw error;
      }
      operation = "PutObject";
      await s3.send(new PutObjectCommand({ Bucket: bucket(), Key: key, Body: payload, ContentType: contentType, Metadata: { "write-sha256": hash } }), options);
    });
  })().catch(error => { throw sourceStoreError(operation, key, error); });
  const pending = { hash, promise };
  pendingWrites.set(identity, pending);
  const settled = () => { if (pendingWrites.get(identity) === pending) pendingWrites.delete(identity); };
  void promise.then(settled, settled);
  return promise;
}

export function isSourceStoreEnabled(): boolean {
  return getS3() !== null;
}

/** 仅测试用。 */
export function __setS3ForTest(c: S3Client | null): void {
  client = c;
  attempted = true;
  throttledUntil = 0;
}

/** 仅测试用：丢掉已建的客户端，下次按当前环境变量（SKOOB_S3_*）重建。 */
export function __resetS3ForTest(): void {
  client = null;
  attempted = false;
  throttledUntil = 0;
}

/**
 * 母本前缀：按 sourceRevision 分目录。
 *
 * 换版本不覆盖旧的——已有的 evidenceRefs 带着 contentSha256，
 * 仍能对上原来那一版。覆盖会让历史资产的溯源全部失效。
 */
export function sourcePrefix(slug: string, sourceRevision: string): string {
  return `${slug}/${sourceRevision}/`;
}

export interface SourceChapter {
  /** 相对路径，如 `chapters/0001_第一章.md`。 */
  readonly path: string;
  readonly content: string;
}

export interface UploadResult {
  readonly blobKey: string;
  readonly chapters: number;
  /** 每章的 sha256，写进 manifest 供对端校验。 */
  readonly digests: Readonly<Record<string, string>>;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

/**
 * 上传母本。
 *
 * 逐章算 sha256 并连同清单一起写入：对端据此验证母本没被篡改，
 * evidenceRef 也用同一个哈希确认自己指向的还是当初那一版。
 */
export async function uploadSource(input: {
  readonly slug: string;
  readonly sourceRevision: string;
  readonly chapters: ReadonlyArray<SourceChapter>;
}): Promise<UploadResult | null> {
  const s3 = getS3();
  if (!s3) return null;
  // 空 revision 会在对象键里拼出 `slug//manifest.json`（MinIO 拒收双斜杠），
  // 与读侧「索引没建就当未入库」的降级口径对不上。这里直接拒绝，让调用方给默认值。
  if (!input.sourceRevision.trim()) {
    throw new Error(`母本入库缺少 sourceRevision：${input.slug}，拒绝写入非法对象键`);
  }
  const prefix = sourcePrefix(input.slug, input.sourceRevision);
  const digests: Record<string, string> = {};

  for (const ch of input.chapters) {
    digests[ch.path] = sha256(ch.content);
    await putSourceObject(`${prefix}${ch.path}`, ch.content, "text/markdown; charset=utf-8");
  }

  await putSourceObject(`${prefix}manifest.json`, JSON.stringify({
      slug: input.slug,
      sourceRevision: input.sourceRevision,
      chapters: input.chapters.map((c) => c.path),
      digests,
    }, null, 2), "application/json");

  return { blobKey: `s3://${bucket()}/${prefix}`, chapters: input.chapters.length, digests };
}

/**
 * 读母本清单 —— 验收师用它核对「对象存储里到底有几章」。
 *
 * 数本地目录不算数：本地是缓存，可能是上一次跑剩下的。
 * 溯源链的事实源是对象存储，所以分母也必须从这里取。
 */
export async function readSourceManifest(
  slug: string, sourceRevision: string,
): Promise<{ readonly chapters: ReadonlyArray<string>; readonly digests: Readonly<Record<string, string>> } | null> {
  const s3 = getS3();
  if (!s3) return null;
  // 索引还没建（拆书刚发起）或老记录没写 revision 时，上游回退的是空串。
  // 此时没有可读的清单——按「未入库」降级，不能拿空串去拼 `slug//manifest.json`
  // 这类非法键，否则 MinIO 400 会把整页顶崩。
  if (!sourceRevision.trim()) return null;
  const key = `${sourcePrefix(slug, sourceRevision)}manifest.json`;
  const body = await readSourceObjectText(key);
  if (body === null) return null;
  try {
    const parsed = JSON.parse(body) as { chapters?: unknown; digests?: unknown };
    return {
      chapters: Array.isArray(parsed.chapters) ? parsed.chapters.filter((c): c is string => typeof c === "string") : [],
      digests: (parsed.digests ?? {}) as Readonly<Record<string, string>>,
    };
  } catch (error) {
    throw sourceStoreError("ParseManifest", key, error);
  }
}

/** 母本是否已入库（决定 read_evidence 是读片段还是回「母本未入库」）。 */
export async function hasSource(slug: string, sourceRevision: string): Promise<boolean> {
  const s3 = getS3();
  if (!s3) return false;
  // 同 readSourceManifest：空 revision = 索引未就绪，按未入库降级，不拼非法键。
  if (!sourceRevision.trim()) return false;
  const key = `${sourcePrefix(slug, sourceRevision)}manifest.json`;
  try {
    await queuedStorage(() => s3.send(new HeadObjectCommand({
      Bucket: bucket(),
      Key: key,
    }), { abortSignal: storageSignal.getStore() }));
    return true;
  } catch (error) {
    const name = (error as { name?: string })?.name;
    if (name === "NoSuchKey" || name === "NotFound") return false;
    throw sourceStoreError("HeadObject", key, error);
  }
}

/**
 * 按 evidenceRef 读原文**片段**。
 *
 * 这是溯源链的最后一跳。三重约束，缺一不可：
 *   1. 只读 [startOffset, endOffset) 这一段，不是整章；
 *   2. `maxChars` 由调用方按套餐传入（会员 4000 / API 客户按配额）；
 *   3. contentSha256 对不上说明母本换了版本，宁可返回 null 也不给错位的内容。
 */
export async function readEvidence(input: {
  readonly slug: string;
  readonly sourceRevision: string;
  readonly sourcePath: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly contentSha256?: string;
  readonly maxChars: number;
}): Promise<{ readonly text: string; readonly truncated: boolean } | null> {
  const s3 = getS3();
  if (!s3) return null;
  try {
    const full = await readSourceObjectText(`${sourcePrefix(input.slug, input.sourceRevision)}${input.sourcePath}`);
    if (!full) return null;
    // 母本被换过 → 偏移会指到别的地方，宁可不给也不给错的。
    if (input.contentSha256 && sha256(full) !== input.contentSha256) return null;

    const start = Math.max(0, input.startOffset);
    const end = Math.min(full.length, Math.max(start, input.endOffset));
    const slice = full.slice(start, end);
    const capped = slice.slice(0, Math.max(0, input.maxChars));
    return { text: capped, truncated: capped.length < slice.length };
  } catch {
    return null;
  }
}

/**
 * 签发短时效下载链接（仅上传者本人 / 后台运维用）。
 *
 * 不入库存储签名 URL——签名会过期，存下来就是脏数据。用时现签。
 */
export async function signedSourceUrl(
  slug: string, sourceRevision: string, path: string,
): Promise<string | null> {
  const s3 = getS3();
  if (!s3) return null;
  try {
    return await getSignedUrl(s3, new GetObjectCommand({
      Bucket: bucket(),
      Key: `${sourcePrefix(slug, sourceRevision)}${path}`,
    }), { expiresIn: SIGNED_URL_TTL_SECONDS });
  } catch {
    return null;
  }
}

/** Sign an already-authorized original for a remote media consumer.
 * The public endpoint must address this same private bucket. Sign against that
 * host directly: replacing the hostname after signing invalidates SigV4.
 * Callers persist object identities, never these expiring bearer URLs.
 */
export async function signedSourceObjectUrl(
  key: string, options: { expiresInSeconds?: number; endpoint?: string } = {},
): Promise<string | null> {
  const storage = getS3();
  if (!storage) return null;
  const signer = options.endpoint ? new S3Client({
    endpoint: options.endpoint,
    region: storage.config.region,
    credentials: storage.config.credentials,
    forcePathStyle: true,
  }) : storage;
  try {
    return await getSignedUrl(signer, new GetObjectCommand({ Bucket: bucket(), Key: key }), {
      expiresIn: options.expiresInSeconds ?? SIGNED_URL_TTL_SECONDS,
    });
  } finally {
    if (signer !== storage) signer.destroy();
  }
}

/**
 * 列一个前缀下的全部键。
 *
 * 分页在这一层收干净：S3 一次最多回 1000 个，调用方拿到的是完整清单——
 * 忘了翻页的那次「清理」只清掉头 1000 个，剩下的静静留在桶里占钱。
 */
export async function listObjectKeys(
  prefix: string,
): Promise<ReadonlyArray<{ readonly key: string; readonly size: number }>> {
  const s3 = getS3();
  if (!s3) return [];
  const out: Array<{ key: string; size: number }> = [];
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({
      Bucket: bucketName(), Prefix: prefix, ContinuationToken: token, MaxKeys: 1000,
    }));
    for (const o of page.Contents ?? []) if (o.Key) out.push({ key: o.Key, size: o.Size ?? 0 });
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return out;
}

/** 批量删对象。返回真正删掉的个数——批删上限 1000，超了整批报错而不是截断。 */
export async function deleteObjects(keys: readonly string[]): Promise<number> {
  const s3 = getS3();
  if (!s3 || keys.length === 0) return 0;
  let done = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    await s3.send(new DeleteObjectsCommand({
      Bucket: bucketName(), Delete: { Objects: batch.map((Key) => ({ Key })) },
    }));
    done += batch.length;
  }
  return done;
}

/** User-visible permanent deletion must not silently accept disabled storage or partial S3 errors. */
export async function deleteObjectsStrict(keys: readonly string[]): Promise<void> {
  const s3 = getS3();
  if (!s3) throw new Error("原文存储暂不可用，删除尚未完成，请稍后重试。");
  for (let i = 0; i < keys.length; i += 1000) {
    const result = await s3.send(new DeleteObjectsCommand({
      Bucket: bucketName(), Delete: { Objects: keys.slice(i, i + 1000).map(Key => ({ Key })) },
    }));
    if (result.Errors?.length) throw new Error("部分原文删除失败，删除尚未完成，请重试。");
  }
}
