import { readFile, writeFile, statfs } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { PACKAGE_ROOT } from "./dependencies.mjs";

// Fixed image program, run before user code in the same bounded, network-none
// container. Package archives are already verified and mounted read-only.
const manifest = JSON.parse(await readFile(`${PACKAGE_ROOT}/manifest.json`, "utf8"));
for (const path of ["/workspace/node_modules", "/opt/python-dependencies", "/opt/dependency-cache"]) {
  const fs = await statfs(path);
  if (fs.type !== 0x01021994 || fs.blocks * fs.bsize !== 128 * 1024 * 1024 || fs.files > 16384) throw new Error("Dependency filesystem limits are missing");
}
for (const archive of manifest.archives) {
  const bytes = await readFile(`${PACKAGE_ROOT}/${archive.filename}`);
  if (bytes.length !== archive.byteLength || createHash("sha256").update(bytes).digest("hex") !== archive.sha256) throw new Error("Dependency archive integrity failure");
}
async function run(command, args) {
  const child = spawn(command, args, { cwd: "/workspace", stdio: "inherit" });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code, signal) => resolve(code ?? (signal ? 137 : 1))); });
  if (code !== 0) { console.error("依赖安装失败，尚未运行用户命令。"); process.exit(code); }
}
if (manifest.npm) {
  // An authorized workspace execution includes installing its locked project.
  // npm's own identity parser binds the default script policy to registry URL
  // name/version, never a tarball's self-reported identity. Project policy and
  // ignore-scripts still take precedence over this temporary user config.
  const require = createRequire("/usr/local/lib/node_modules/npm/package.json");
  const versionFromTgz = require("@npmcli/arborist/lib/version-from-tgz.js");
  const lock = JSON.parse(await readFile("/workspace/package-lock.json", "utf8"));
  const allowed = Object.entries(lock.packages).filter(([path, item]) => path && item.resolved)
    .map(([path, item]) => versionFromTgz(path.split("node_modules/").at(-1), item.resolved)).filter(Boolean)
    .map(item => `${item.name}@${item.version}`);
  await writeFile("/opt/dependency-cache/execution-user.npmrc", [...new Set(allowed)].sort().map(item => `allow-scripts[]=${JSON.stringify(item)}`).join("\n") + "\n");
  const flags = ["--offline", "--no-audit", "--no-fund", "--cache=/opt/dependency-cache/npm", "--userconfig=/opt/dependency-cache/execution-user.npmrc", "--globalconfig=/dev/null"];
  for (const archive of manifest.archives.filter(item => item.filename.endsWith(".tgz"))) await run("npm", ["cache", "add", `${PACKAGE_ROOT}/${archive.filename}`, "--ignore-scripts", ...flags]);
  await run("npm", ["ci", "--foreground-scripts", ...flags]);
}
if (manifest.python) {
  await run("/opt/runner-python/bin/python", ["-m", "pip", "--isolated", "--disable-pip-version-check", "install", "--no-index", "--no-cache-dir", "--no-compile",
    "--use-pep517", "--require-hashes", `--find-links=${PACKAGE_ROOT}`, "--target=/opt/python-dependencies", "-r", "/workspace/requirements.lock"]);
}
