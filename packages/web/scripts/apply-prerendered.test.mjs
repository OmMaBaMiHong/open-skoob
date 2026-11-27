// 走 vitest 跑（此前用 node:test 写、没有任何 runner 接管，等于从未执行还天天被 vitest 扫出来报错）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "vitest";

test("merges nested SEO snapshots into a clean build with current asset hashes", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-prerender-build-"));
  try {
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "dist"));
    await mkdir(join(root, "prerendered/site/docs/api"), { recursive: true });
    await copyFile(resolve("scripts/apply-prerendered.mjs"), join(root, "scripts/apply-prerendered.mjs"));
    await writeFile(join(root, "dist/index.html"), '<script src="/assets/index-new.js"></script>');
    await writeFile(join(root, "prerendered/site/docs/api/index.html"), '<h1>API docs</h1><script src="/assets/index-old.js"></script>');
    const result = spawnSync(process.execPath, [join(root, "scripts/apply-prerendered.mjs")], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const html = await readFile(join(root, "dist/site/docs/api/index.html"), "utf8");
    assert.match(html, /API docs/);
    assert.match(html, /index-new\.js/);
    assert.doesNotMatch(html, /index-old\.js/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
