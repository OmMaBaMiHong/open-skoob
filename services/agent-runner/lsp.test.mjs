import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/lsp-server.mjs", import.meta.url));
async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "skoob-lsp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "main.ts"), "const value = 1;\nconsole.log(value);\n");
  const { runLsp } = await import("./lsp-client.mjs");
  return { root, run: (input, mode = "normal", signal) => runLsp({ root, input, signal, timeoutMs: 1000,
    server: { name: "fixture", command: process.execPath, args: [fixture, mode], languages: { ".ts": "typescript" } } }) };
}
const point = { path: "main.ts", line: 0, character: 6 };
test("real stdio server handles diagnostics, hover, definition, references and symbols", async t => {
  const { run } = await workspace(t);
  assert.equal((await run({ action: "diagnostics", path: "main.ts" })).result[0].message, "Fixture diagnostic");
  assert.equal((await run({ action: "hover", ...point })).result.contents.value, "const value: number");
  for (const action of ["definition", "references"]) assert.equal((await run({ action, ...point })).result[0].uri, "main.ts");
  assert.equal((await run({ action: "symbols", path: "main.ts" })).result[0].name, "value");
});
test("rename previews then applies versioned edits and code actions resolve by content id", async t => {
  const { run, root } = await workspace(t);
  const preview = await run({ action: "rename", ...point, newName: "renamed" });
  assert.equal(preview.applied, false);
  assert.match(await readFile(join(root, "main.ts"), "utf8"), /const value/);
  assert.equal((await run({ action: "rename", ...point, newName: "renamed", apply: true })).applied, true);
  assert.match(await readFile(join(root, "main.ts"), "utf8"), /const renamed/);
  const actions = await run({ action: "code_actions", ...point });
  assert.equal(actions.result[0].title, "Change literal");
  assert.equal((await run({ action: "code_actions", ...point, apply: true, actionId: actions.result[0].id })).applied, true);
  assert.match(await readFile(join(root, "main.ts"), "utf8"), /2/);
});
test("rejects escaping or stale multi-file edits before changing any file", async t => {
  const { run, root } = await workspace(t);
  for (const mode of ["escape", "stale", "overlap"]) {
    await assert.rejects(run({ action: "rename", ...point, newName: "bad", apply: true }, mode), error => /LSP_|INVALID_PATH/.test(error.code));
    assert.match(await readFile(join(root, "main.ts"), "utf8"), /const value/);
  }
});
test("missing diagnostics, unsupported methods, server exit and cancellation never return false success", async t => {
  const { run } = await workspace(t);
  await assert.rejects(run({ action: "diagnostics", path: "main.ts" }, "silent"), /LSP_TIMEOUT/);
  await assert.rejects(run({ action: "hover", ...point }, "unsupported"), /LSP_UNSUPPORTED/);
  await assert.rejects(run({ action: "hover", ...point }, "exit"), /LSP_EXITED/);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("cancelled")), 100);
  await assert.rejects(run({ action: "diagnostics", path: "main.ts" }, "silent", controller.signal), /cancelled/);
});
test("status distinguishes installed from actually started and unsupported languages fail explicitly", async t => {
  const { run } = await workspace(t);
  const status = await run({ action: "status" });
  assert.equal(status.result[0].status, "installed");
  assert.equal(status.result[0].started, false);
  await assert.rejects(run({ action: "hover", path: "main.unknown", line: 0, character: 0 }), /LSP_SERVER_UNAVAILABLE/);
});
test("cancellation kills language server descendants", async t => {
  const { run, root } = await workspace(t); const controller = new AbortController();
  const pending = run({ action: "diagnostics", path: "main.ts" }, "subtree", controller.signal);
  const rejected = assert.rejects(pending, /cancelled/);
  let pid;
  for (let n = 0; n < 50 && !pid; n++) {
    try { pid = Number(await readFile(join(root, "server-child.pid"), "utf8")); } catch {}
    if (!pid) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(pid); controller.abort(new Error("cancelled")); await rejected;
  let alive = true;
  for (let n = 0; n < 100 && alive; n++) {
    try { process.kill(pid, 0); } catch { alive = false; }
    if (alive) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(alive, false, "language-server child must not survive cancellation");
});
