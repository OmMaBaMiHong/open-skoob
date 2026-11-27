import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, link, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkspaceFile, writeWorkspaceFile, snapshotWorkspace, restoreWorkspace, validateFilePath } from "./workspace.mjs";

async function fixture(action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-runner-workspace-"));
  try { await action(root); } finally { await rm(root, { recursive: true, force: true }); }
}
test("rejects absolute, traversing, control and ambiguous paths", () => {
  for (const path of ["/etc/passwd", "../other-user/file", "a/../b", "a//b", "a/./b", "a\\b", "\0", "", "x\ny", "C:/file"]) {
    assert.throws(() => validateFilePath(path), { code: "INVALID_PATH" });
  }
  assert.equal(validateFilePath("章节/分析结果.json"), "章节/分析结果.json");
});
test("writes only the expected version and restores binary plus Unicode files from immutable snapshots", () => fixture(async root => {
  const work = join(root, "work"); await mkdir(work);
  const first = await writeWorkspaceFile(work, "src/小说.txt", Buffer.from("雨桥🌙"), null);
  await assert.rejects(writeWorkspaceFile(work, "src/小说.txt", Buffer.from("overwrite"), null), { code: "FILE_CHANGED" });
  await assert.rejects(writeWorkspaceFile(work, "src/小说.txt", Buffer.from("overwrite"), "0".repeat(64)), { code: "FILE_CHANGED" });
  await writeWorkspaceFile(work, "image.bin", Buffer.from([0, 255, 1]), null);
  const snapshot = await snapshotWorkspace(work);
  await writeWorkspaceFile(work, "src/小说.txt", Buffer.from("盐塔"), first.sha256);
  const restored = join(root, "restored");
  await restoreWorkspace(restored, snapshot);
  assert.equal((await readWorkspaceFile(restored, "src/小说.txt")).bytes.toString(), "雨桥🌙");
  assert.deepEqual((await readWorkspaceFile(restored, "image.bin")).bytes, Buffer.from([0, 255, 1]));
  assert.equal((await readWorkspaceFile(work, "src/小说.txt")).bytes.toString(), "盐塔");
  await assert.rejects(restoreWorkspace(restored, snapshot), { code: "WORKSPACE_NOT_EMPTY" });
}));
test("rejects symlink directories, symlink files and hardlinks on both read and export", () => fixture(async root => {
  const outside = join(root, "outside"); await mkdir(outside); await writeFile(join(outside, "secret"), "not accessible");
  for (const kind of ["directory", "file", "hardlink"]) {
    const work = join(root, kind); await mkdir(work);
    if (kind === "directory") await symlink(outside, join(work, "escape"));
    else if (kind === "file") await symlink(join(outside, "secret"), join(work, "escape"));
    else await link(join(outside, "secret"), join(work, "escape"));
    await assert.rejects(readWorkspaceFile(work, kind === "directory" ? "escape/secret" : "escape"), { code: "UNSAFE_FILE" });
    await assert.rejects(snapshotWorkspace(work), { code: "UNSAFE_FILE" });
  }
}));
test("validates every restored file before writing and rejects corrupted or duplicate paths", () => fixture(async root => {
  const work = join(root, "work"); await mkdir(work);
  await writeWorkspaceFile(work, "one.txt", Buffer.from("one"), null);
  const valid = await snapshotWorkspace(work);
  await assert.rejects(restoreWorkspace(join(root, "bad"), { ...valid, files: [{ ...valid.files[0], data: Buffer.from("tampered").toString("base64") }] }), { code: "INVALID_SNAPSHOT" });
  await assert.rejects(restoreWorkspace(join(root, "duplicate"), { ...valid, files: [valid.files[0], valid.files[0]] }), { code: "INVALID_SNAPSHOT" });
  await assert.rejects(writeWorkspaceFile(work, "huge", Buffer.alloc(8 * 1024 * 1024 + 1), null), { code: "RESOURCE_LIMIT" });
}));
