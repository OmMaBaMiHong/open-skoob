import { runnerError } from "./workspace.mjs";

export const PREVIEW_LIMITS = Object.freeze({ requestBytes: 1024 * 1024, responseBytes: 8 * 1024 * 1024, timeoutMs: 8000, perJob: 4, perController: 24 });
export function previewPort(value) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw runnerError("INVALID_PREVIEW_PORT", "预览需要1至65535之间的端口");
  return value;
}
const inputHeaders = new Set(["accept", "content-type", "range", "if-none-match", "if-modified-since"]);
const outputHeaders = new Set(["content-type", "location", "etag", "last-modified", "content-range", "accept-ranges"]);
function headers(value, allowed) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 64) throw runnerError("INVALID_PREVIEW_REQUEST", "预览请求头无效");
  const result = {};
  for (const [raw, content] of Object.entries(value)) {
    const name = raw.toLowerCase(); if (!allowed.has(name)) continue;
    if (typeof content !== "string" || content.length > 4096 || /[\x00-\x1f\x7f]/.test(content)) throw runnerError("INVALID_PREVIEW_REQUEST", "预览请求头无效");
    result[name] = content;
  }
  return result;
}
function body(value, maximum) {
  if (typeof value !== "string" || value.length > Math.ceil(maximum / 3) * 4) throw runnerError("RESOURCE_LIMIT", "预览内容超过容量限制");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > maximum) throw runnerError("RESOURCE_LIMIT", "预览内容超过容量限制");
  if (bytes.toString("base64") !== value) throw runnerError("INVALID_PREVIEW_REQUEST", "预览内容编码无效");
  return value;
}
export function previewRequest(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["method", "path", "headers", "body"].includes(key))) throw runnerError("INVALID_PREVIEW_REQUEST", "预览只接受HTTP方法、路径和内容，不接受目标地址或端口");
  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(input.method)) throw runnerError("INVALID_PREVIEW_REQUEST", "不支持这个预览HTTP方法");
  if (typeof input.path !== "string" || !input.path.startsWith("/") || input.path.startsWith("//") || input.path.length > 8192 || /[\\#\x00-\x20\x7f]/.test(input.path)) throw runnerError("INVALID_PREVIEW_REQUEST", "预览路径必须是当前服务内的HTTP路径");
  const data = body(input.body ?? "", PREVIEW_LIMITS.requestBytes);
  if (["GET", "HEAD"].includes(input.method) && data) throw runnerError("INVALID_PREVIEW_REQUEST", "读取预览不能附带请求体");
  return { method: input.method, path: input.path, headers: headers(input.headers, inputHeaders), body: data };
}
const errors = { PREVIEW_RESPONSE_LIMIT: "预览响应超过8MiB限制", PREVIEW_REQUEST_TIMEOUT: "预览服务请求超时", PREVIEW_SERVICE_UNAVAILABLE: "登记的预览服务尚未就绪或已停止", PREVIEW_ENCODING_UNSUPPORTED: "预览服务未返回所要求的未压缩内容" };
export function previewResponse(value) {
  if (value?.error && Object.hasOwn(errors, value.error)) throw runnerError(value.error, errors[value.error]);
  if (!value || !Number.isInteger(value.status) || value.status < 200 || value.status > 599) throw runnerError("PREVIEW_INVALID_RESPONSE", "预览传输回执无效");
  try { return { status: value.status, headers: headers(value.headers, outputHeaders), body: body(value.body, PREVIEW_LIMITS.responseBytes) }; }
  catch { throw runnerError("PREVIEW_INVALID_RESPONSE", "预览传输回执无效，不能据此重放已经发出的请求"); }
}

// This source runs as a fresh non-root process in the already isolated execution
// container. It receives no controller token, host URL, platform cookie or mount.
// The loopback target is fixed; HTTP redirects are returned, never followed.
async function requestInsideContainer(input) {
  const { request } = await import("node:http");
  const bytes = Buffer.from(input.request.body, "base64");
  try {
    return await new Promise((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port: input.port, method: input.request.method, path: input.request.path,
        headers: { ...input.request.headers, "accept-encoding": "identity", "content-length": String(bytes.length), connection: "close" },
        signal: AbortSignal.timeout(8000), maxHeaderSize: 16384, agent: false }, res => {
        if (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity") { res.destroy(); req.destroy(); resolve({ error: "PREVIEW_ENCODING_UNSUPPORTED" }); return; }
        const chunks = []; let size = 0;
        res.on("data", chunk => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) { res.destroy(); req.destroy(); resolve({ error: "PREVIEW_RESPONSE_LIMIT" }); return; }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).filter(([key]) => ["content-type", "location", "etag", "last-modified", "content-range", "accept-ranges"].includes(key))), body: Buffer.concat(chunks).toString("base64") }));
        res.on("error", reject);
      });
      req.on("error", reject); req.end(bytes);
    });
  } catch (error) { return { error: error.code === "ABORT_ERR" ? "PREVIEW_REQUEST_TIMEOUT" : "PREVIEW_SERVICE_UNAVAILABLE" }; }
}
export const PREVIEW_CLIENT_SOURCE = `const chunks=[]; for await(const chunk of process.stdin) chunks.push(chunk);
const result=await (${requestInsideContainer.toString()})(JSON.parse(Buffer.concat(chunks).toString('utf8')));
process.stdout.write(JSON.stringify(result));`;
