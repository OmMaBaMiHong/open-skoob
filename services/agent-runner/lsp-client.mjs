import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { readWorkspaceFile, runnerError, validateFilePath, writeWorkspaceFile } from "./workspace.mjs";

const require = createRequire(import.meta.url);
const { createMessageConnection, StreamMessageReader, StreamMessageWriter } = require("vscode-jsonrpc/node");
const fail = (code, message) => runnerError(code, `${code}: ${message}`);
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const actions = ["status", "diagnostics", "hover", "definition", "references", "symbols", "rename", "code_actions"];
const defaults = [{ name: "typescript", command: process.execPath,
  args: ["/opt/runner/node_modules/typescript-language-server/lib/cli.mjs", "--stdio"],
  languages: { ".ts": "typescript", ".tsx": "typescriptreact", ".js": "javascript", ".jsx": "javascriptreact", ".mjs": "javascript", ".cjs": "javascript" } }];

/** This configuration belongs to the pinned execution image, never the project
 * or model. Additional installed stdio servers can be registered by its builder. */
async function servers() {
  try { const value = JSON.parse(await readFile("/opt/runner/lsp-servers.json", "utf8"));
    if (!Array.isArray(value) || !value.length || value.some(server => typeof server.name !== "string" || !isAbsolute(server.command)
      || !Array.isArray(server.args) || server.args.some(arg => typeof arg !== "string") || !server.languages || typeof server.languages !== "object")) {
      throw fail("LSP_CONFIGURATION", "Invalid image language server configuration");
    }
    return value;
  } catch (error) { if (error.code === "ENOENT") return defaults; throw error; }
}
async function installed(server) {
  try {
    await access(server.command, constants.X_OK);
    if (server.command === process.execPath && server.args[0] && isAbsolute(server.args[0])) await access(server.args[0], constants.R_OK);
    return true;
  } catch { return false; }
}
function position(value) {
  if (!value || !Number.isInteger(value.line) || value.line < 0 || !Number.isInteger(value.character) || value.character < 0) throw fail("LSP_INVALID_INPUT", "Use zero-based UTF-16 line and character positions");
  return { line: value.line, character: value.character };
}
function offset(text, pos) {
  position(pos); const lines = text.split("\n");
  if (pos.line >= lines.length || pos.character > lines[pos.line].replace(/\r$/, "").length) throw fail("LSP_INVALID_EDIT", "Position exceeds the document");
  return lines.slice(0, pos.line).reduce((size, line) => size + line.length + 1, 0) + pos.character;
}
function editPath(root, uri) {
  let path;
  try { const url = new URL(uri); if (url.protocol !== "file:" || url.search || url.hash) throw new Error(); path = relative(root, fileURLToPath(url)); }
  catch { throw fail("LSP_INVALID_EDIT", "Edit URI must be a local workspace file"); }
  return validateFilePath(path);
}
function publicResult(root, value) {
  if (Array.isArray(value)) return value.map(item => publicResult(root, item));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if ((key === "uri" || key === "targetUri") && typeof item === "string" && item.startsWith("file:")) {
      try { return [key, editPath(root, item)]; } catch { return [key, `external:${basename(fileURLToPath(item))}`]; }
    }
    return [key, publicResult(root, item)];
  }));
}
async function editPlan(root, edit, openedUri) {
  const grouped = new Map();
  const add = (uri, edits, version) => {
    if (version !== undefined && version !== null && (uri !== openedUri || version !== 1)) throw fail("LSP_STALE_EDIT", "Edit document version does not match the opened snapshot");
    const path = editPath(root, uri);
    if (!Array.isArray(edits)) throw fail("LSP_INVALID_EDIT", "Expected text edits");
    grouped.set(path, [...(grouped.get(path) ?? []), ...edits]);
  };
  if (edit?.changes) for (const [uri, edits] of Object.entries(edit.changes)) add(uri, edits);
  for (const change of edit?.documentChanges ?? []) {
    if (change.kind) throw fail("LSP_RESOURCE_OPERATION_UNSUPPORTED", "Create, rename and delete file operations require workspace file tools");
    add(change.textDocument?.uri, change.edits, change.textDocument?.version);
  }
  if (grouped.size > 256) throw fail("LSP_RESULT_LIMIT", "Too many edited files");
  const plan = [];
  for (const [path, edits] of grouped) {
    const original = await readWorkspaceFile(root, path);
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(original.bytes); }
    catch { throw fail("LSP_INVALID_EDIT", "Only UTF-8 text can be edited"); }
    const ranges = edits.map(edit => {
      if (typeof edit.newText !== "string") throw fail("LSP_INVALID_EDIT", "Missing replacement text");
      const start = offset(text, edit.range?.start); const end = offset(text, edit.range?.end);
      if (start > end) throw fail("LSP_INVALID_EDIT", "Reversed range");
      return { start, end, newText: edit.newText };
    }).sort((a, b) => b.start - a.start || b.end - a.end);
    let last = text.length + 1;
    for (const edit of ranges) {
      if (edit.end > last || edit.start === last) throw fail("LSP_INVALID_EDIT", "Overlapping edits");
      text = text.slice(0, edit.start) + edit.newText + text.slice(edit.end); last = edit.start;
    }
    const bytes = Buffer.from(text);
    if (bytes.length > 8 * 1024 * 1024) throw fail("LSP_RESULT_LIMIT", "Edited file exceeds workspace limit");
    plan.push({ path, original, bytes, edits });
  }
  return plan;
}
async function applyPlan(root, plan, signal) {
  signal?.throwIfAborted();
  // Validate every target before the first write; the runner owns the snapshot
  // exclusively. On a write failure, restore changes made by this operation.
  for (const item of plan) if ((await readWorkspaceFile(root, item.path)).sha256 !== item.original.sha256) throw fail("LSP_STALE_EDIT", "File changed while language server was computing edits");
  const written = [];
  try { for (const item of plan) { signal?.throwIfAborted(); const next = await writeWorkspaceFile(root, item.path, item.bytes, item.original.sha256); written.push({ ...item, next }); } }
  catch (error) {
    for (const item of written.reverse()) await writeWorkspaceFile(root, item.path, item.original.bytes, item.next.sha256);
    throw error;
  }
}

/** Called only inside the existing isolated runner container. The optional server
 * is an internal test seam; no workspace/tool argument accepts a command. */
export async function runLsp({ root, input, server, signal, timeoutMs = 20000 }) {
  root = resolve(root);
  if (!input || !actions.includes(input.action)) throw fail("LSP_INVALID_INPUT", "Unknown action");
  if (input.apply && !["rename", "code_actions"].includes(input.action)) throw fail("LSP_INVALID_INPUT", "Only rename and code_actions can apply edits");
  const configured = server ? [server] : await servers();
  if (input.action === "status") return { action: input.action, result: await Promise.all(configured.map(async item => ({ name: item.name,
    extensions: Object.keys(item.languages), status: await installed(item) ? "installed" : "unavailable", started: false }))), lifecycle: "one process per request" };
  validateFilePath(input.path);
  server ??= configured.find(item => item.languages[extname(input.path)]);
  if (!server?.languages[extname(input.path)] || !await installed(server)) throw fail("LSP_SERVER_UNAVAILABLE", "No installed language server for this file; update the execution image explicitly");
  const file = await readWorkspaceFile(root, input.path);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
  const uri = pathToFileURL(resolve(root, input.path)).href;
  const point = ["hover", "definition", "references", "rename", "code_actions"].includes(input.action) ? position(input) : undefined;
  if (point) offset(text, point);
  const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  combined.throwIfAborted();
  const child = spawn(server.command, server.args, { cwd: root, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  let dead = false; let totalBytes = 0; let rejectFailure; let closing = false;
  const failure = new Promise((_, reject) => { rejectFailure = reject; });
  // Observe this promise even if a process exits between awaited requests.
  failure.catch(() => {});
  const failProcess = error => rejectFailure(error);
  const abort = () => failProcess(signal?.aborted ? signal.reason : fail("LSP_TIMEOUT", "Language server did not return a confirmed result in time"));
  combined.addEventListener("abort", abort, { once: true });
  child.once("error", () => failProcess(fail("LSP_SERVER_UNAVAILABLE", "Language server could not start")));
  child.once("exit", () => { dead = true; if (!closing) failProcess(fail("LSP_EXITED", "Language server exited before the request completed")); });
  child.stderr.resume();
  child.stdout.on("data", chunk => { totalBytes += chunk.length; if (totalBytes > 8 * 1024 * 1024) failProcess(fail("LSP_RESULT_LIMIT", "Language server output exceeded the request limit")); });
  const connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
  connection.onError(() => failProcess(fail("LSP_PROTOCOL_ERROR", "Invalid language server transport")));
  const request = async (method, params) => {
    try { return await Promise.race([connection.sendRequest(method, params), failure]); }
    catch (error) { if (error.code === -32601) throw fail("LSP_UNSUPPORTED", `Server does not support ${method}`); throw error; }
  };
  let diagnostics; let resolveDiagnostics;
  const published = new Promise(resolve => { resolveDiagnostics = resolve; });
  connection.onNotification("textDocument/publishDiagnostics", params => {
    if (params.uri === uri && (params.version === undefined || params.version === 1)) { diagnostics = params.diagnostics; resolveDiagnostics(diagnostics); }
  });
  connection.onRequest("workspace/configuration", params => params.items.map(() => ({})));
  connection.onRequest("client/registerCapability", () => null);
  connection.onRequest("window/workDoneProgress/create", () => null);
  // Server-initiated writes are forbidden. Requested edits pass the same explicit
  // validation below; code-action commands that require applyEdit are reported.
  connection.onRequest("workspace/applyEdit", () => ({ applied: false, failureReason: "Return a WorkspaceEdit for explicit validated application" }));
  connection.listen();
  try {
    const initialized = await request("initialize", { processId: process.pid, rootUri: pathToFileURL(root).href,
      ...(server.name === "typescript" ? { initializationOptions: { disableAutomaticTypingAcquisition: true, tsserver: { useSyntaxServer: "never" } } } : {}),
      workspaceFolders: [{ uri: pathToFileURL(root).href, name: "workspace" }], capabilities: {
        general: { positionEncodings: ["utf-16"] }, workspace: { workspaceEdit: { documentChanges: true } },
        textDocument: { publishDiagnostics: { versionSupport: true }, codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ["quickfix", "refactor", "source"] } }, resolveSupport: { properties: ["edit"] } } },
      } });
    if (initialized.capabilities?.positionEncoding && initialized.capabilities.positionEncoding !== "utf-16") throw fail("LSP_UNSUPPORTED", "Server selected an unsupported position encoding");
    await connection.sendNotification("initialized", {});
    await connection.sendNotification("textDocument/didOpen", { textDocument: { uri, languageId: server.languages[extname(input.path)], version: 1, text } });
    let result; let applied = false; let pendingPlan;
    const doc = { textDocument: { uri } };
    const confirmedDiagnostics = async () => {
      const result = initialized.capabilities?.diagnosticProvider
        ? (await request("textDocument/diagnostic", doc)).items
        : await Promise.race([published, failure]);
      if (!Array.isArray(result)) throw fail("LSP_PROTOCOL_ERROR", "Server did not return a full diagnostic report");
      return result;
    };
    if (input.action === "diagnostics") {
      result = await confirmedDiagnostics();
    } else if (input.action === "symbols") {
      result = input.query === undefined ? await request("textDocument/documentSymbol", doc) : await request("workspace/symbol", { query: input.query });
    } else if (input.action === "rename") {
      if (typeof input.newName !== "string" || !input.newName.trim() || input.newName.length > 256) throw fail("LSP_INVALID_INPUT", "newName is required");
      result = await request("textDocument/rename", { ...doc, position: point, newName: input.newName });
      if (!result) throw fail("LSP_NO_EDIT", "Server cannot rename this symbol");
      const plan = await editPlan(root, result, uri);
      if (input.apply) { pendingPlan = plan; applied = true; }
    } else if (input.action === "code_actions") {
      const end = input.endLine === undefined ? point : position({ line: input.endLine, character: input.endCharacter });
      if (offset(text, end) < offset(text, point)) throw fail("LSP_INVALID_INPUT", "Range end precedes its start");
      const list = await request("textDocument/codeAction", { ...doc, range: { start: point, end }, context: { diagnostics: await confirmedDiagnostics() } }) ?? [];
      if (!Array.isArray(list)) throw fail("LSP_PROTOCOL_ERROR", "Invalid code action response");
      result = list.map(action => ({ ...action, id: hash(action) }));
      if (input.apply) {
        let selected = list.find(action => hash(action) === input.actionId);
        if (!selected) throw fail("LSP_STALE_ACTION", "Read current code actions and pass the returned actionId");
        if (selected.disabled) throw fail("LSP_UNSUPPORTED", selected.disabled.reason ?? "Code action disabled");
        if (!selected.edit && initialized.capabilities?.codeActionProvider?.resolveProvider) selected = await request("codeAction/resolve", selected);
        if (selected.command) throw fail("LSP_CODE_ACTION_COMMAND_UNSUPPORTED", "This action executes a server command; only returned text edits can be applied");
        if (!selected.edit) throw fail("LSP_NO_EDIT", "Code action has no applicable text edit");
        const plan = await editPlan(root, selected.edit, uri);
        pendingPlan = plan; result = selected; applied = true;
      }
    } else result = await request(`textDocument/${input.action}`, { ...doc, position: point, ...(input.action === "references" ? { context: { includeDeclaration: true } } : {}) });
    const receipt = { action: input.action, server: server.name, path: input.path, fileHash: file.sha256, applied, result: publicResult(root, result ?? null) };
    if (Buffer.byteLength(JSON.stringify(receipt)) > 48000) throw fail("LSP_RESULT_LIMIT", "Language result exceeds receipt limit; narrow the query");
    if (pendingPlan) await applyPlan(root, pendingPlan, combined);
    return receipt;
  } finally {
    closing = true; combined.removeEventListener("abort", abort);
    // Killing the process group also removes server-spawned tsserver children.
    if (!dead || child.pid) { try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch {} }
    connection.dispose();
  }
}
