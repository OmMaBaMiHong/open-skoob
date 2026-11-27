import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, chmod } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const WORKSPACE_LIMITS = Object.freeze({ fileBytes: 8 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, files: 256, entries: 1024 });
export function runnerError(code, message) { return Object.assign(new Error(message), { code, expose: true }); }
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
export function validateFilePath(path) {
  if (typeof path !== "string" || !path || Buffer.byteLength(path) > 512 || /[\\:\x00-\x1f\x7f]/.test(path)
    || path.split("/").length > 16 || path.split("/").some(part => !part || part === "." || part === "..")) {
    throw runnerError("INVALID_PATH", "文件路径必须是工作区内的相对路径");
  }
  return path;
}
async function directory(path) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw runnerError("UNSAFE_FILE", "工作区路径不能经过符号链接");
}
async function filePath(root, path, create = false) {
  validateFilePath(path); root = resolve(root); await directory(root);
  let parent = root;
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    if (create) await mkdir(parent, { mode: 0o777 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    await directory(parent);
    if (create) await chmod(parent, 0o777);
  }
  return join(root, path);
}
/** Call only while the runner owns the workspace mutation lock and its container
 * is stopped. O_NOFOLLOW plus link checks also protect snapshot imports/exports. */
export async function readWorkspaceFile(root, path) {
  const absolute = await filePath(root, path);
  const before = await lstat(absolute);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw runnerError("UNSAFE_FILE", "只支持工作区内的普通文件");
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev) throw runnerError("UNSAFE_FILE", "读取中的文件已变化");
    if (stat.size > WORKSPACE_LIMITS.fileBytes) throw runnerError("RESOURCE_LIMIT", "文件超过8MiB读取限制");
    const bytes = await file.readFile();
    if (bytes.length !== stat.size) throw runnerError("FILE_CHANGED", "读取中的文件已变化");
    return { bytes, sha256: hash(bytes), executable: Boolean(stat.mode & 0o111) };
  } finally { await file.close(); }
}
export async function writeWorkspaceFile(root, path, bytes, expectedHash) {
  if (!(bytes instanceof Uint8Array) || bytes.length > WORKSPACE_LIMITS.fileBytes) throw runnerError("RESOURCE_LIMIT", "文件超过8MiB写入限制");
  if (expectedHash !== null && (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedHash))) throw runnerError("INVALID_HASH", "写入需要原文件hash，新文件使用null");
  const absolute = await filePath(root, path, true);
  let current;
  try { current = await readWorkspaceFile(root, path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if ((current?.sha256 ?? null) !== expectedHash) throw runnerError("FILE_CHANGED", "文件已被更新，请先读取最新内容");
  const temporary = join(dirname(absolute), `.runner-write-${randomUUID()}`);
  const file = await open(temporary, "wx", 0o600);
  try { await file.writeFile(bytes); await file.sync(); }
  finally { await file.close(); }
  try {
    await chmod(temporary, current?.executable ? 0o777 : 0o666);
    await rename(temporary, absolute);
  } finally { await rm(temporary, { force: true }); }
  return { path, sha256: hash(bytes), byteLength: bytes.length };
}
export async function snapshotWorkspace(root) {
  await directory(root);
  const files = []; let total = 0; let entries = 0;
  async function visit(prefix) {
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      if (++entries > WORKSPACE_LIMITS.entries) throw runnerError("RESOURCE_LIMIT", "工作区目录项过多");
      const path = validateFilePath(prefix ? `${prefix}/${entry.name}` : entry.name);
      if (entry.isSymbolicLink()) throw runnerError("UNSAFE_FILE", "不能导出符号链接");
      if (entry.isDirectory()) await visit(path);
      else {
        if (!entry.isFile()) throw runnerError("UNSAFE_FILE", "不能导出设备、管道或其他特殊文件");
        const read = await readWorkspaceFile(root, path); total += read.bytes.length;
        if (total > WORKSPACE_LIMITS.totalBytes || files.length >= WORKSPACE_LIMITS.files) throw runnerError("RESOURCE_LIMIT", "工作区超过64MiB或256个文件限制");
        files.push({ path, sha256: read.sha256, byteLength: read.bytes.length, executable: read.executable, data: read.bytes.toString("base64") });
      }
    }
  }
  await visit(""); files.sort((a, b) => a.path.localeCompare(b.path));
  return { version: 1, files, byteLength: total };
}
export async function restoreWorkspace(root, snapshot) {
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.files) || snapshot.files.length > WORKSPACE_LIMITS.files) throw runnerError("INVALID_SNAPSHOT", "工作区快照格式无效");
  const paths = new Set(); const decoded = []; let total = 0;
  for (const file of snapshot.files) {
    validateFilePath(file.path);
    if (paths.has(file.path) || typeof file.data !== "string" || file.data.length > Math.ceil(WORKSPACE_LIMITS.fileBytes / 3) * 4) throw runnerError("INVALID_SNAPSHOT", "快照文件重复或过大");
    const bytes = Buffer.from(file.data, "base64");
    if (bytes.length !== file.byteLength || bytes.length > WORKSPACE_LIMITS.fileBytes || bytes.toString("base64") !== file.data || hash(bytes) !== file.sha256 || typeof file.executable !== "boolean") throw runnerError("INVALID_SNAPSHOT", "快照文件内容校验失败");
    total += bytes.length; paths.add(file.path); decoded.push({ ...file, bytes });
  }
  if (total !== snapshot.byteLength || total > WORKSPACE_LIMITS.totalBytes) throw runnerError("INVALID_SNAPSHOT", "快照总长度校验失败");
  for (const path of paths) {
    const parts = path.split("/"); parts.pop();
    while (parts.length) { if (paths.has(parts.join("/"))) throw runnerError("INVALID_SNAPSHOT", "快照中的文件和目录路径冲突"); parts.pop(); }
  }
  await mkdir(root, { mode: 0o777 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  await directory(root);
  if ((await readdir(root)).length) throw runnerError("WORKSPACE_NOT_EMPTY", "恢复必须写入新的工作区版本");
  await chmod(root, 0o777);
  for (const file of decoded) {
    await writeWorkspaceFile(root, file.path, file.bytes, null);
    if (file.executable) await chmod(join(root, file.path), 0o777);
  }
}
