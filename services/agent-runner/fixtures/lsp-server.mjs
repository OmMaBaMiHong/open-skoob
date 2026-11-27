import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { createMessageConnection, StreamMessageReader, StreamMessageWriter, ResponseError } = require("vscode-jsonrpc/node");
const connection = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
const mode = process.argv[2]; let uri; let text;
if (mode === "subtree") writeFileSync("server-child.pid", String(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid));
const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } };
connection.onRequest("initialize", () => ({ capabilities: { textDocumentSync: 1 } }));
connection.onNotification("textDocument/didOpen", params => {
  uri = params.textDocument.uri; text = params.textDocument.text;
  if (mode === "exit") process.exit(1);
  if (!["silent", "subtree"].includes(mode)) connection.sendNotification("textDocument/publishDiagnostics", { uri, version: 1, diagnostics: [{ range, severity: 1, message: "Fixture diagnostic" }] });
});
connection.onRequest("textDocument/hover", () => mode === "unsupported" ? Promise.reject(new ResponseError(-32601, "Unsupported")) : { contents: { kind: "markdown", value: "const value: number" } });
for (const method of ["definition", "references"]) connection.onRequest(`textDocument/${method}`, () => [{ uri, range }]);
connection.onRequest("textDocument/documentSymbol", () => [{ name: "value", kind: 13, range, selectionRange: range }]);
connection.onRequest("textDocument/rename", params => ({ documentChanges: [
  { textDocument: { uri, version: mode === "stale" ? 2 : 1 }, edits: [{ range, newText: params.newName }, ...(mode === "overlap" ? [{ range, newText: "overlap" }] : [])] },
  ...(mode === "escape" ? [{ textDocument: { uri: "file:///outside.ts", version: null }, edits: [{ range, newText: "bad" }] }] : []),
] }));
connection.onRequest("textDocument/codeAction", () => [{ title: "Change literal", edit: { changes: { [uri]: [{ range: { start: { line: 0, character: text.indexOf("1") }, end: { line: 0, character: text.indexOf("1") + 1 } }, newText: "2" }] } } }]);
connection.listen();
