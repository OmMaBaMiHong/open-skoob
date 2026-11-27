/**
 * 本地客户端的对象存储：只绑 127.0.0.1 的极简 S3 兼容服务，数据落在本机目录。
 *
 * 与内嵌 PGlite 同一个思路：云端的书稿、原文、封面都经 `@aws-sdk/client-s3`
 * 读写（含预签名直链、分片上传），本地起一个说 S3 协议的服务，这些代码就一行
 * 不改。只实现仓里真用到的命令：
 *
 *   Put / Get(含 Range) / Head / Delete / DeleteObjects / ListObjectsV2
 *   CreateMultipartUpload / UploadPart / CompleteMultipartUpload / AbortMultipartUpload
 *   以及建桶（PUT /bucket）。
 *
 * 不校验签名——只对本机开放，但要求请求带上本进程生成的 access key，
 * 免得本机别的程序顺手扫到端口就能读书稿。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, relative, sep } from "node:path";

export interface LocalObjectStore {
  readonly endpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  stop(): Promise<void>;
}

const DATA_SUFFIX = "~o";
const META_SUFFIX = "~m";

/** 对象键 → 文件路径。逐段转义 Windows 不认的字符和本文件用作后缀的 `~`；拒绝 `..`。 */
function encodeKey(key: string): string {
  const segments = key.split("/");
  if (segments.some(s => s === ".." || s === ".")) throw new Error("bad key");
  return segments.map(s => s.replace(/[%~<>:"\\|?*\x00-\x1f]/gu, c => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`)).join(sep);
}
function decodeKey(path: string): string {
  return path.split(sep).map(s => decodeURIComponent(s)).join("/");
}

const xmlEscape = (s: string) => s.replace(/[<>&'"]/gu, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);
const xmlUnescape = (s: string) => s.replace(/&(lt|gt|amp|apos|quot|#\d+|#x[0-9a-f]+);/giu, (_, e: string) => (
  e === "lt" ? "<" : e === "gt" ? ">" : e === "amp" ? "&" : e === "apos" ? "'" : e === "quot" ? '"'
    : String.fromCodePoint(e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
));

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks);
  const streaming = String(req.headers["x-amz-content-sha256"] ?? "").startsWith("STREAMING-")
    || String(req.headers["content-encoding"] ?? "").includes("aws-chunked");
  return streaming ? decodeAwsChunked(raw) : raw;
}

/** aws-chunked：`<hex 长度>[;chunk-signature=…]\r\n<数据>\r\n` 反复，以长度 0 结束，后面可跟校验和尾部。 */
function decodeAwsChunked(raw: Buffer): Buffer {
  const out: Buffer[] = [];
  let at = 0;
  while (at < raw.length) {
    const lineEnd = raw.indexOf("\r\n", at);
    if (lineEnd < 0) break;
    const size = parseInt(raw.subarray(at, lineEnd).toString("latin1").split(";")[0]!, 16);
    if (!Number.isFinite(size) || size === 0) break;
    out.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size));
    at = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(out);
}

function sendXml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "application/xml" });
  res.end(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`);
}
function sendError(res: ServerResponse, status: number, code: string, method: string): void {
  if (method === "HEAD") { res.writeHead(status); res.end(); return; }
  sendXml(res, status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);
}

interface ObjectMeta { readonly contentType: string; readonly etag: string }

export async function startLocalObjectStore(options: { readonly dataDir: string; readonly port?: number }): Promise<LocalObjectStore> {
  const root = options.dataDir;
  await mkdir(join(root, ".multipart"), { recursive: true });
  const accessKeyId = `local${randomBytes(8).toString("hex")}`;
  const secretAccessKey = randomBytes(24).toString("hex");

  const objectPath = (bucket: string, key: string) => join(root, encodeKey(bucket), encodeKey(key));
  const writeObject = async (bucket: string, key: string, body: Buffer, contentType: string): Promise<string> => {
    const path = objectPath(bucket, key);
    await mkdir(dirname(path), { recursive: true });
    const etag = `"${createHash("md5").update(body).digest("hex")}"`;
    // 先写临时文件再改名：读的一方要么看到旧的、要么看到完整的新的
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, body);
    await rename(temp, path + DATA_SUFFIX);
    await writeFile(path + META_SUFFIX, JSON.stringify({ contentType, etag } satisfies ObjectMeta));
    return etag;
  };
  const readMeta = async (path: string): Promise<ObjectMeta> => {
    try { return JSON.parse(await readFile(path + META_SUFFIX, "utf8")) as ObjectMeta; }
    catch { return { contentType: "application/octet-stream", etag: '""' }; }
  };
  const deleteObject = async (bucket: string, key: string) => {
    const path = objectPath(bucket, key);
    await rm(path + DATA_SUFFIX, { force: true });
    await rm(path + META_SUFFIX, { force: true });
  };
  const listKeys = async (bucket: string, prefix: string): Promise<Array<{ key: string; size: number; mtime: Date; etag: string }>> => {
    const base = join(root, encodeKey(bucket));
    const out: Array<{ key: string; size: number; mtime: Date; etag: string }> = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) { await walk(full); continue; }
        if (!entry.name.endsWith(DATA_SUFFIX)) continue;
        const key = decodeKey(relative(base, full).slice(0, -DATA_SUFFIX.length));
        if (!key.startsWith(prefix)) continue;
        const info = await stat(full);
        out.push({ key, size: info.size, mtime: info.mtime, etag: (await readMeta(full.slice(0, -DATA_SUFFIX.length))).etag });
      }
    };
    await walk(base);
    return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  };

  const authorized = (req: IncomingMessage, url: URL) =>
    String(req.headers.authorization ?? "").includes(`Credential=${accessKeyId}/`)
    || (url.searchParams.get("X-Amz-Credential") ?? "").startsWith(`${accessKeyId}/`);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-expose-headers", "etag,content-length,content-type");
    if (method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-methods": "GET,HEAD,PUT,POST,DELETE", "access-control-allow-headers": "*" });
      res.end(); return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!authorized(req, url)) return sendError(res, 403, "AccessDenied", method);
    // 用原始路径切段：URL 解析会把 `..` 先规范化掉，那样就分不清"穿越"和"建桶"了
    const [, rawBucket = "", ...rest] = (req.url ?? "/").split("?")[0]!.split("/");
    let bucket: string, key: string;
    try { bucket = decodeURIComponent(rawBucket); key = rest.map(s => decodeURIComponent(s)).join("/"); }
    catch { return sendError(res, 400, "InvalidURI", method); }
    if ([bucket, ...key.split("/")].some(s => s === ".." || s === ".")) return sendError(res, 400, "InvalidKey", method);
    const q = url.searchParams;
    if (!bucket) return sendError(res, 400, "InvalidBucketName", method);

    if (!key) {
      if (method === "PUT" || method === "HEAD") { await mkdir(join(root, encodeKey(bucket)), { recursive: true }); res.writeHead(200); res.end(); return; }
      if (method === "POST" && q.has("delete")) {
        const body = (await readBody(req)).toString("utf8");
        const keys = [...body.matchAll(/<Key>([\s\S]*?)<\/Key>/gu)].map(m => xmlUnescape(m[1]!));
        for (const k of keys) await deleteObject(bucket, k);
        return sendXml(res, 200, `<DeleteResult>${keys.map(k => `<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`).join("")}</DeleteResult>`);
      }
      if (method === "GET" && q.get("list-type") === "2") {
        const prefix = q.get("prefix") ?? "";
        const max = Math.min(1000, Number(q.get("max-keys") ?? 1000) || 1000);
        const after = q.get("continuation-token") ?? q.get("start-after") ?? "";
        const all = (await listKeys(bucket, prefix)).filter(o => o.key > after);
        const page = all.slice(0, max);
        const truncated = all.length > max;
        return sendXml(res, 200, `<ListBucketResult><Name>${xmlEscape(bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${
          truncated ? `<NextContinuationToken>${xmlEscape(page.at(-1)!.key)}</NextContinuationToken>` : ""}${
          page.map(o => `<Contents><Key>${xmlEscape(o.key)}</Key><LastModified>${o.mtime.toISOString()}</LastModified><ETag>${xmlEscape(o.etag)}</ETag><Size>${o.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join("")}</ListBucketResult>`);
      }
      return sendError(res, 501, "NotImplemented", method);
    }

    let path: string;
    try { path = objectPath(bucket, key); } catch { return sendError(res, 400, "InvalidKey", method); }
    const uploadId = q.get("uploadId");
    if (uploadId !== null && !/^[0-9a-f-]{36}$/u.test(uploadId)) return sendError(res, 404, "NoSuchUpload", method);
    const uploadDir = uploadId ? join(root, ".multipart", uploadId) : "";

    if (method === "POST" && q.has("uploads")) {
      const id = randomUUID();
      await mkdir(join(root, ".multipart", id), { recursive: true });
      await writeFile(join(root, ".multipart", id, "meta"), JSON.stringify({ contentType: req.headers["content-type"] ?? "application/octet-stream" }));
      return sendXml(res, 200, `<InitiateMultipartUploadResult><Bucket>${xmlEscape(bucket)}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (method === "PUT" && uploadId) {
      const part = Number(q.get("partNumber"));
      if (!Number.isInteger(part) || part < 1 || part > 10_000) return sendError(res, 400, "InvalidPart", method);
      const body = await readBody(req);
      try { await stat(uploadDir); } catch { return sendError(res, 404, "NoSuchUpload", method); }
      await writeFile(join(uploadDir, String(part)), body);
      res.writeHead(200, { etag: `"${createHash("md5").update(body).digest("hex")}"` }); res.end(); return;
    }
    if (method === "POST" && uploadId) {
      const body = (await readBody(req)).toString("utf8");
      const parts = [...body.matchAll(/<PartNumber>(\d+)<\/PartNumber>/gu)].map(m => Number(m[1]));
      let contentType = "application/octet-stream";
      try { contentType = (JSON.parse(await readFile(join(uploadDir, "meta"), "utf8")) as { contentType: string }).contentType; }
      catch { return sendError(res, 404, "NoSuchUpload", method); }
      const data = Buffer.concat(await Promise.all(parts.map(p => readFile(join(uploadDir, String(p))))));
      const etag = await writeObject(bucket, key, data, contentType);
      await rm(uploadDir, { recursive: true, force: true });
      return sendXml(res, 200, `<CompleteMultipartUploadResult><Bucket>${xmlEscape(bucket)}</Bucket><Key>${xmlEscape(key)}</Key><ETag>${xmlEscape(etag)}</ETag></CompleteMultipartUploadResult>`);
    }
    if (method === "DELETE" && uploadId) {
      await rm(uploadDir, { recursive: true, force: true });
      res.writeHead(204); res.end(); return;
    }
    if (method === "PUT") {
      const etag = await writeObject(bucket, key, await readBody(req), String(req.headers["content-type"] ?? "application/octet-stream"));
      res.writeHead(200, { etag }); res.end(); return;
    }
    if (method === "DELETE") { await deleteObject(bucket, key); res.writeHead(204); res.end(); return; }
    if (method === "GET" || method === "HEAD") {
      let info;
      try { info = await stat(path + DATA_SUFFIX); } catch { return sendError(res, 404, "NoSuchKey", method); }
      const meta = await readMeta(path);
      const headers: Record<string, string | number> = {
        "content-type": meta.contentType, etag: meta.etag, "last-modified": info.mtime.toUTCString(), "accept-ranges": "bytes",
      };
      const range = /^bytes=(\d*)-(\d*)$/u.exec(String(req.headers.range ?? ""));
      let start = 0, end = info.size - 1, status = 200;
      if (range && info.size > 0) {
        start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
        end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
        if (start > end) return sendError(res, 416, "InvalidRange", method);
        status = 206;
        headers["content-range"] = `bytes ${start}-${end}/${info.size}`;
      }
      headers["content-length"] = info.size === 0 ? 0 : end - start + 1;
      res.writeHead(status, headers);
      if (method === "HEAD" || info.size === 0) { res.end(); return; }
      createReadStream(path + DATA_SUFFIX, { start, end }).pipe(res);
      return;
    }
    sendError(res, 405, "MethodNotAllowed", method);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) sendError(res, 500, "InternalError", req.method ?? "GET"); else res.destroy(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    accessKeyId,
    secretAccessKey,
    stop: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}
