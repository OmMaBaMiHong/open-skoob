import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLsp } from "./lsp-client.mjs";

// Set this to a deliberately installed test server. Tests never download a tool.
const executable = process.env.SKOOB_LSP_TS_SERVER;
test("installed TypeScript server diagnoses and renames a real multi-file project", { skip: !executable, timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "skoob-lsp-typescript-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true }, include: ["*.ts"] }));
  await writeFile(join(root, "main.ts"), 'export const value: number = "wrong";\n');
  await writeFile(join(root, "use.ts"), 'import { value } from "./main";\nconsole.log(value);\n');
  const run = input => runLsp({ root, input, timeoutMs: 15000,
    server: { name: "typescript", command: process.execPath, args: [executable, "--stdio"], languages: { ".ts": "typescript" } } });
  const diagnostics = await run({ action: "diagnostics", path: "main.ts" });
  assert.ok(diagnostics.result.some(item => item.code === 2322), JSON.stringify(diagnostics));
  assert.match(JSON.stringify((await run({ action: "hover", path: "main.ts", line: 0, character: 13 })).result), /value.*number/);
  assert.equal((await run({ action: "definition", path: "use.ts", line: 1, character: 13 })).result[0].uri, "main.ts");
  assert.ok((await run({ action: "references", path: "main.ts", line: 0, character: 13 })).result.length >= 3);
  assert.equal((await run({ action: "symbols", path: "main.ts" })).result[0].name, "value");
  const renamed = await run({ action: "rename", path: "main.ts", line: 0, character: 13, newName: "renamed", apply: true });
  assert.equal(renamed.applied, true);
  assert.match(await readFile(join(root, "main.ts"), "utf8"), /export const renamed/);
  assert.match(await readFile(join(root, "use.ts"), "utf8"), /console.log\(renamed\)/);
});
