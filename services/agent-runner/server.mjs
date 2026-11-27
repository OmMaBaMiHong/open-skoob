import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { RunnerControl, exactKeys } from "./control.mjs";
import { checkScope, checkId } from "./state-store.mjs";
import { runnerError } from "./workspace.mjs";

const MAX_BODY = 90 * 1024 * 1024;
const hash = text => createHash("sha256").update(text).digest();
async function body(request, maximum = MAX_BODY) {
  if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) throw runnerError("INVALID_REQUEST", "请求必须是JSON");
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) throw runnerError("RESOURCE_LIMIT", "请求超过处理容量限制");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw runnerError("INVALID_REQUEST", "请求JSON无效"); }
}
function errorStatus(error) {
  if (["RUNNER_DOCKER_FAILED", "UNPINNED_IMAGE"].includes(error.code)) return 503;
  if (["PREVIEW_SERVICE_UNAVAILABLE", "PREVIEW_REQUEST_TIMEOUT", "PREVIEW_BUSY"].includes(error.code)) return 503;
  if (["PREVIEW_RESPONSE_LIMIT", "PREVIEW_INVALID_RESPONSE", "PREVIEW_ENCODING_UNSUPPORTED"].includes(error.code)) return 502;
  if (error.code === "NOT_FOUND") return 404;
  if (["FILE_CHANGED", "WORKSPACE_BUSY", "WORKSPACE_REPLACED", "IDEMPOTENCY_CONFLICT", "WORKSPACE_NOT_EMPTY", "PATCH_AMBIGUOUS"].includes(error.code)) return 409;
  if (error.code === "RESOURCE_LIMIT") return 413;
  return error.expose ? 400 : 500;
}
export async function createRunnerServer({ root, imageId, token }) {
  if (typeof token !== "string" || !/^[\x21-\x7e]{32,512}$/.test(token)) throw new Error("A runner service token of at least 32 ASCII characters is required");
  const tokenHash = hash(`Bearer ${token}`);
  const control = await RunnerControl.open({ root, imageId });
  try { await control.executor.verifyImage(); }
  catch (error) { await control.close(); throw error; }
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store"); response.setHeader("X-Content-Type-Options", "nosniff");
    const json = (status, result) => { response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); response.end(JSON.stringify(result)); };
    try {
      if (!timingSafeEqual(hash(String(request.headers.authorization ?? "")), tokenHash)) return json(401, { error: { code: "UNAUTHORIZED", message: "执行服务认证失败" } });
      if (request.headers.origin) return json(403, { error: { code: "BROWSER_ACCESS_DENIED", message: "浏览器不能直接调用执行控制接口" } });
      const url = new URL(request.url ?? "/", "http://runner.invalid");
      if (request.method === "GET" && url.pathname === "/health") { await control.executor.verifyImage(); return json(200, { status: "ready", imageId, protocol: 2, servicePreview: 1 }); }
      let scope;
      try { scope = checkScope({ ownerId: decodeURIComponent(String(request.headers["x-runner-owner"] ?? "")), sessionId: decodeURIComponent(String(request.headers["x-runner-session"] ?? "")) }); }
      catch { throw runnerError("INVALID_SCOPE", "执行身份或会话无效"); }
      if (request.method === "POST" && url.pathname === "/v1/workspaces") {
        const input = await body(request); exactKeys(input, ["workspaceId"]);
        return json(201, control.create(scope, input.workspaceId));
      }
      const match = url.pathname.match(/^\/v1\/(workspaces|jobs)\/([a-zA-Z0-9_-]{1,128})(?:\/(files|file|snapshot|restore|recover|execute|execution|cancel-execution|cancel|logs|preview))?$/);
      if (!match) return json(404, { error: { code: "NOT_FOUND", message: "接口不存在" } });
      const [, kind, id, action] = match; checkId(id);
      if (kind === "workspaces") {
        const rev = url.searchParams.has("revision") ? Number(url.searchParams.get("revision")) : undefined;
        if (url.searchParams.has("incarnation") && control.workspace(scope, id).incarnation !== checkId(url.searchParams.get("incarnation"))) throw runnerError("WORKSPACE_REPLACED", "工作区实例已变化，不能读取另一实例的文件");
        if (request.method === "GET") {
          if (!action) return json(200, control.workspace(scope, id));
          if (action === "files") return json(200, control.list(scope, id, rev));
          if (action === "file") return json(200, control.read(scope, id, url.searchParams.get("path"), rev));
          if (action === "snapshot") return json(200, control.snapshot(scope, id, rev));
          if (action === "execution") return json(200, control.jobByRequest(scope, id, url.searchParams.get("requestId")));
        }
        if (action === "file" && ["PUT", "PATCH"].includes(request.method)) return json(200, await control.mutate(scope, id, request.method === "PATCH" ? "patch" : "write", await body(request)));
        if (action === "restore" && request.method === "POST") return json(200, await control.mutate(scope, id, "restore", await body(request)));
        if (action === "recover" && request.method === "POST") return json(201, await control.recover(scope, id, await body(request)));
        if (action === "execute" && request.method === "POST") return json(202, control.execute(scope, id, await body(request)));
        if (action === "cancel-execution" && request.method === "POST") {
          const input = await body(request); exactKeys(input, ["requestId"]);
          return json(202, control.cancelRequest(scope, id, input.requestId));
        }
      } else {
        if (action === "preview" && request.method === "POST") return json(200, await control.preview(scope, id, await body(request, 2 * 1024 * 1024)));
        if (!action && request.method === "GET") return json(200, control.job(scope, id));
        if (action === "cancel" && request.method === "POST") { exactKeys(await body(request), []); return json(202, control.cancel(scope, id)); }
        if (action === "logs" && request.method === "GET") {
          const bytes = await control.logs(scope, id, url.searchParams.get("stream") ?? "stdout");
          response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": "attachment; filename=execution.log" }); response.end(bytes); return;
        }
      }
      json(404, { error: { code: "NOT_FOUND", message: "接口不存在" } });
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      const busy = String(error.message).includes("database is locked");
      json(busy ? 503 : errorStatus(error), { error: error.expose ? { code: error.code, message: error.message }
        : { code: busy ? "RUNNER_BUSY" : "RUNNER_INTERNAL", message: busy ? "执行服务繁忙，请使用同一请求编号重试" : "执行服务无法处理该请求" } });
    }
  });
  server.requestTimeout = 30_000;
  control.start();
  return { server, control, close: async () => {
    const closed = new Promise(resolve => server.close(resolve)); server.closeIdleConnections(); await control.close(); await closed;
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.env.SKOOB_AGENT_RUNNER_ROOT;
  if (!root) throw new Error("SKOOB_AGENT_RUNNER_ROOT is required");
  const app = await createRunnerServer({ root, imageId: process.env.SKOOB_AGENT_RUNNER_IMAGE, token: process.env.SKOOB_AGENT_RUNNER_TOKEN });
  const port = Number(process.env.SKOOB_AGENT_RUNNER_PORT ?? "9087");
  const host = process.env.SKOOB_AGENT_RUNNER_HOST ?? "127.0.0.1";
  await new Promise((resolve, reject) => { app.server.once("error", reject); app.server.listen(port, host, resolve); });
  console.log(JSON.stringify({ status: "listening", port: app.server.address().port }));
  let closing = false;
  const close = async () => { if (closing) return; closing = true; await app.close(); };
  process.once("SIGINT", close); process.once("SIGTERM", close);
}
