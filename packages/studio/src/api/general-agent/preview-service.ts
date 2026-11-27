import { createHash, randomBytes } from "node:crypto";
import { extname } from "node:path";
import { isIP } from "node:net";
import { getDomain } from "tldts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { GeneralArtifactService } from "@skoob/core";
import { GeneralAgentError, type requirePool } from "@skoob/core/db";
import type { WorkspaceCheckpoints } from "./workspace-checkpoints.js";
import type { GeneralRunningPreviewService } from "./running-preview-service.js";
import type { RunnerPreviewRequest } from "./runner-client.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const unavailable = () => new GeneralAgentError("PREVIEW_NOT_FOUND", "预览已结束或链接已过期，请重新打开", 404);
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".mp3": "audio/mpeg", ".mp4": "video/mp4", ".wasm": "application/wasm" };
function origin(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash
    || (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "localhost" || url.hostname.endsWith(".localhost"))))) {
    throw new Error("Preview origins require HTTPS (HTTP is allowed only on localhost)");
  }
  return url;
}
function filePath(value: string) {
  if (!value || value.length > 1024 || /[\\\x00-\x1f]/.test(value) || value.startsWith("/") || value.split("/").some(part => !part || part === "." || part === "..")) {
    throw new GeneralAgentError("INVALID_PREVIEW_PATH", "预览文件路径无效", 400);
  }
  return value;
}

/** A short-lived capability serves one immutable artifact/workspace version on
 * its own site. This server has no platform routes, cookies or generic proxy. */
export class GeneralPreviewService {
  readonly previewOrigin: URL;
  readonly applicationOrigin: URL;
  constructor(readonly pool: ReturnType<typeof requirePool>, readonly artifacts: GeneralArtifactService,
    readonly checkpoints: Pick<WorkspaceCheckpoints, "read"> | undefined,
    config: { previewOrigin: string; applicationOrigin: string }, readonly running?: GeneralRunningPreviewService) {
    this.previewOrigin = origin(config.previewOrigin); this.applicationOrigin = origin(config.applicationOrigin);
    const preview = this.previewOrigin.hostname; const application = this.applicationOrigin.hostname;
    const site = (host: string) => getDomain(host, { allowPrivateDomains: true }) ?? host;
    if (isIP(preview) || !preview.includes(".") || site(preview) === site(application)
      || preview.endsWith(`.${application}`) || application.endsWith(`.${preview}`)) throw new Error("Preview must use a separate cookie site from the application");
  }
  async create(ownerId: string, sessionId: string, artifactId: string, revision: number) {
    const content = await this.artifacts.read(ownerId, sessionId, artifactId, revision);
    const runningId = content.artifact.metadata.runningPreviewId;
    if (runningId !== undefined && (typeof runningId !== "string" || !this.running)) throw unavailable();
    const running = typeof runningId === "string" ? await this.running!.ready({ ownerId, sessionId }, runningId) : undefined;
    if (!running && content.mimeType !== "text/html") throw new GeneralAgentError("PREVIEW_UNSUPPORTED", "这个产物不是可预览的HTML页面", 400);
    let entry = filePath(content.filename); let workspaceId: string | null = null; let workspaceRevision: number | null = null;
    const metadata = content.artifact.metadata;
    if (running) entry = running.row.request.entryPath;
    else if (metadata.workspaceId !== undefined || metadata.workspaceRevision !== undefined || metadata.path !== undefined) {
      if (!this.checkpoints || typeof metadata.workspaceId !== "string" || !Number.isSafeInteger(metadata.workspaceRevision)
        || Number(metadata.workspaceRevision) < 1 || typeof metadata.path !== "string") throw new GeneralAgentError("CHECKPOINT_NOT_FOUND", "页面的工作区版本不可读取", 404);
      entry = filePath(metadata.path); workspaceId = metadata.workspaceId; workspaceRevision = Number(metadata.workspaceRevision);
      const snapshot = await this.checkpoints.read({ ownerId, sessionId }, workspaceId, workspaceRevision);
      if (snapshot.files.find(file => file.path === entry)?.sha256 !== content.sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "页面与登记的工作区版本不一致");
    }
    // Grants carry no user content. Bound cleanup work per opening so expired
    // capabilities do not grow indefinitely and no background timer is needed.
    await this.pool.query("DELETE FROM agent_artifact_preview WHERE token_hash IN (SELECT token_hash FROM agent_artifact_preview WHERE expires_at<=clock_timestamp() ORDER BY expires_at LIMIT 500)");
    const token = randomBytes(24).toString("hex");
    const result = await this.pool.query(`INSERT INTO agent_artifact_preview
      (token_hash,owner_id,session_id,artifact_id,artifact_revision,artifact_hash,entry_path,workspace_id,workspace_revision,running_preview_id,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+interval '5 minutes') RETURNING expires_at`,
    [hash(token), ownerId, sessionId, artifactId, revision, content.sha256, entry, workspaceId, workspaceRevision, running ? runningId : null]);
    const url = new URL(this.previewOrigin); url.hostname = `${token}.${url.hostname}`;
    if (running) { const target = new URL(entry, url); url.pathname = target.pathname; url.search = target.search; }
    else url.pathname = "/" + entry.split("/").map(encodeURIComponent).join("/");
    return { previewId: token, url: url.href, expiresAt: new Date(result.rows[0].expires_at).toISOString(), artifactId, revision, ...(running ? { runningPreviewId: runningId } : {}) };
  }
  async revoke(ownerId: string, sessionId: string, token: string) {
    if (!/^[a-f0-9]{48}$/.test(token)) throw unavailable();
    const result = await this.pool.query("UPDATE agent_artifact_preview SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE token_hash=$1 AND owner_id=$2 AND session_id=$3 RETURNING token_hash", [hash(token), ownerId, sessionId]);
    if (!result.rowCount) throw unavailable();
  }
  async content(host: string, path: string, request: Omit<RunnerPreviewRequest, "path"> = { method: "GET" }) {
    const suffix = `.${this.previewOrigin.host}`;
    if (!host.endsWith(suffix)) throw unavailable();
    const token = host.slice(0, -suffix.length);
    if (!/^[a-f0-9]{48}$/.test(token)) throw unavailable();
    const row = (await this.pool.query("SELECT * FROM agent_artifact_preview WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()", [hash(token)])).rows[0];
    if (!row) throw unavailable();
    // Recheck ownership and original bytes even when only an adjacent asset is
    // requested; a deleted or corrupted artifact cannot retain a working grant.
    const artifact = await this.artifacts.read(row.owner_id, row.session_id, row.artifact_id, row.artifact_revision);
    if (artifact.sha256 !== row.artifact_hash) throw new GeneralAgentError("STORAGE_INTEGRITY", "预览原件身份已变化");
    if (row.running_preview_id) {
      if (!this.running || artifact.artifact.metadata.runningPreviewId !== row.running_preview_id) throw unavailable();
      const scope = { ownerId: row.owner_id, sessionId: row.session_id };
      const { row: service } = await this.running.ready(scope, row.running_preview_id);
      if (request.method === "OPTIONS") return { status: 204, bytes: new Uint8Array(), headers: this.headers(host, "text/plain") };
      const response = await this.running.request(scope, row.running_preview_id, { ...request, path });
      const source = `${this.previewOrigin.protocol}//${host}`;
      const { "content-type": type, ...contentHeaders } = response.headers;
      const headers = { ...contentHeaders, ...this.headers(host, type ?? "application/octet-stream") };
      if (response.headers.location) {
        const target = new URL(response.headers.location, source + path);
        if (![source, new URL(`http://127.0.0.1:${service.request.port}`).origin, new URL(`http://localhost:${service.request.port}`).origin].includes(target.origin)) {
          throw new GeneralAgentError("PREVIEW_REDIRECT_DENIED", "预览服务试图跳转到授权范围之外", 502);
        }
        headers.location = source + target.pathname + target.search + target.hash;
      }
      const stillActive = await this.pool.query("SELECT 1 FROM agent_artifact_preview WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()", [hash(token)]);
      if (!stillActive.rowCount) throw unavailable();
      return { status: response.status, bytes: response.bytes, headers };
    }
    if (!["GET", "HEAD"].includes(request.method)) throw new GeneralAgentError("METHOD_NOT_ALLOWED", "静态预览只支持读取", 405);
    let decoded: string;
    try { decoded = decodeURIComponent(path.split("?")[0]); }
    catch { throw new GeneralAgentError("INVALID_PREVIEW_PATH", "预览文件路径无效", 400); }
    const pathname = filePath(decoded.replace(/^\//, "") || row.entry_path);
    let bytes: Uint8Array;
    if (row.workspace_id) {
      if (!this.checkpoints) throw unavailable();
      const snapshot = await this.checkpoints.read({ ownerId: row.owner_id, sessionId: row.session_id }, row.workspace_id, row.workspace_revision);
      if (snapshot.files.find(file => file.path === row.entry_path)?.sha256 !== row.artifact_hash) throw new GeneralAgentError("STORAGE_INTEGRITY", "预览工作区版本已损坏");
      const file = snapshot.files.find(file => file.path === pathname);
      if (!file) throw unavailable();
      bytes = Buffer.from(file.data, "base64");
    } else {
      if (pathname !== row.entry_path) throw unavailable();
      bytes = artifact.bytes;
    }
    const type = MIME[extname(pathname).toLowerCase()];
    if (!type) throw new GeneralAgentError("PREVIEW_UNSUPPORTED", "此文件类型请通过产物下载查看", 400);
    return { status: 200, bytes, headers: this.headers(host, type) };
  }
  private headers(host: string, type: string) {
    const source = `${this.previewOrigin.protocol}//${host}`;
    return { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Access-Control-Allow-Origin": "*", "Cross-Origin-Resource-Policy": "cross-origin", "Origin-Agent-Cluster": "?1",
      "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Range, If-None-Match, If-Modified-Since",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()",
      "Content-Security-Policy": `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${source} blob:; style-src 'unsafe-inline' ${source}; img-src ${source} data: blob:; font-src ${source} data:; media-src ${source} data: blob:; connect-src ${source}; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${this.applicationOrigin.origin}; sandbox allow-scripts` };
  }
}

export function createGeneralPreviewRoutes(service: GeneralPreviewService) {
  const app = new Hono();
  app.use("*", bodyLimit({ maxSize: 1024 * 1024 }));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store"); c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  app.onError((error, c) => c.json({ error: { code: error instanceof GeneralAgentError ? error.code : "PREVIEW_UNAVAILABLE", message: "预览不可读取，请重新打开" } },
    error instanceof GeneralAgentError ? error.httpStatus as 400 | 404 | 503 : 503));
  app.all("*", async c => {
    if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(c.req.method)) return c.json({ error: { code: "METHOD_NOT_ALLOWED" } }, 405);
    const url = new URL(c.req.url);
    const result = await service.content(c.req.header("host") ?? url.host, url.pathname + url.search, {
      method: c.req.method as RunnerPreviewRequest["method"], headers: c.req.header(),
      ...(!["GET", "HEAD"].includes(c.req.method) ? { body: Buffer.from(await c.req.arrayBuffer()).toString("base64") } : {}),
    });
    return new Response(c.req.method === "HEAD" || [204, 205, 304].includes(result.status) ? null : new Uint8Array(result.bytes), { status: result.status, headers: result.headers });
  });
  return app;
}
