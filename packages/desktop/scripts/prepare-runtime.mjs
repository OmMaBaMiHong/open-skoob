#!/usr/bin/env node
/**
 * 组装焚诀本地运行客户端的随包内容（Tauri beforeBuildCommand 调用，也可单独跑）。
 *
 * 产出（均不入库，见 .gitignore）：
 *   src-tauri/binaries/node-<target>   随包 Node（Tauri externalBin）
 *   src-tauri/resources/app/           后端：生产依赖 + 各包 dist + 前端产物 + 官方内容（与 Dockerfile.app 同一布局）
 *   src-tauri/resources/neo4j/         本地图谱（Neo4j 社区版，与云端同版本）
 *   src-tauri/resources/jre/           图谱用的 Java 21 运行时
 *   src-tauri/resources/licenses/      随包第三方组件许可
 *
 * 用法：node packages/desktop/scripts/prepare-runtime.mjs [--skip-build] [--skip-install]
 *   SKOOB_DESKTOP_TARGET  aarch64-apple-darwin | x86_64-apple-darwin | x86_64-pc-windows-msvc（默认本机）
 * 只能在目标平台上组装：生产依赖里有原生模块（better-sqlite3、canvas、sharp）。
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, writeFile, chmod, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 下载走系统代理：Node 的 fetch 默认不认 https_proxy（本机网络里 GitHub 直连会解析到回环地址）
if ((process.env.https_proxy || process.env.HTTPS_PROXY) && process.env.NODE_USE_ENV_PROXY !== "1") {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, process.argv.slice(1), { stdio: "inherit", env: { ...process.env, NODE_USE_ENV_PROXY: "1" } });
  process.exit(result.status ?? 1);
}

const NODE_VERSION = "26.10.0";
const NEO4J_VERSION = "5.26.30";
const JAVA_MAJOR = 21;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const desktop = join(repo, "packages/desktop");
const tauri = join(desktop, "src-tauri");
const cache = join(desktop, ".desktop-cache");
const stage = join(desktop, ".desktop-stage");
const args = new Set(process.argv.slice(2));

const TARGETS = {
  "aarch64-apple-darwin": { node: "darwin-arm64", os: "mac", arch: "aarch64", zip: false },
  "x86_64-apple-darwin": { node: "darwin-x64", os: "mac", arch: "x64", zip: false },
  "x86_64-pc-windows-msvc": { node: "win-x64", os: "windows", arch: "x64", zip: true },
};
const targetName = process.env.SKOOB_DESKTOP_TARGET
  || (process.platform === "win32" ? "x86_64-pc-windows-msvc" : process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin");
const target = TARGETS[targetName];
if (!target) throw new Error(`不支持的目标平台：${targetName}`);
const windows = target.os === "windows";

const log = (message) => console.log(`[desktop] ${message}`);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const run = (command, argv, options = {}) => execFileSync(command, argv, { stdio: "inherit", ...options });

/** 下载到缓存并核对校验和；缓存命中也要核对。 */
async function fetchVerified(url, file, expected) {
  await mkdir(cache, { recursive: true });
  const path = join(cache, file);
  let bytes = existsSync(path) ? await readFile(path) : null;
  if (!bytes || sha256(bytes) !== expected) {
    log(`下载 ${url}`);
    const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
    if (!response.ok) throw new Error(`下载失败 ${response.status}：${url}`);
    bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== expected) throw new Error(`校验和不符：${file}`);
    await writeFile(path, bytes);
  }
  return path;
}

async function text(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`读取失败 ${response.status}：${url}`);
  return await response.text();
}

/** 解压到缓存下的独立目录（tar 在 macOS 与 Windows 10+ 上都能解 zip）。 */
async function extract(archive, into) {
  const dir = join(cache, into);
  if (existsSync(dir)) return dir;
  await mkdir(dir + ".tmp", { recursive: true });
  run("tar", ["-xf", archive, "-C", dir + ".tmp"]);
  await cp(dir + ".tmp", dir, { recursive: true });
  await rm(dir + ".tmp", { recursive: true, force: true });
  return dir;
}

async function onlyChild(dir) {
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory());
  if (entries.length !== 1) throw new Error(`解压结果不唯一：${dir}`);
  return join(dir, entries[0].name);
}

/* ── 1. 运行时：Node / Java 21 / Neo4j ─────────────────────────────────── */

async function prepareNode() {
  const name = `node-v${NODE_VERSION}-${target.node}`;
  const file = `${name}.${target.zip ? "zip" : "tar.gz"}`;
  const sums = await text(`https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`);
  const expected = sums.split("\n").find((line) => line.endsWith(`  ${file}`))?.split(/\s+/)[0];
  if (!expected) throw new Error(`官方校验清单里没有 ${file}`);
  const archive = await fetchVerified(`https://nodejs.org/dist/v${NODE_VERSION}/${file}`, file, expected);
  const root = join(await extract(archive, name), name);
  await mkdir(join(tauri, "binaries"), { recursive: true });
  const binary = join(tauri, "binaries", `node-${targetName}${windows ? ".exe" : ""}`);
  await cp(join(root, windows ? "node.exe" : "bin/node"), binary);
  if (!windows) await chmod(binary, 0o755);
  await mkdir(join(tauri, "resources/licenses"), { recursive: true });
  await cp(join(root, "LICENSE"), join(tauri, "resources/licenses/NODE-LICENSE"));
  return binary;
}

async function prepareJava() {
  const api = `https://api.adoptium.net/v3/assets/latest/${JAVA_MAJOR}/hotspot?architecture=${target.arch}&image_type=jre&os=${target.os}&vendor=eclipse`;
  const [release] = JSON.parse(await text(api));
  const pkg = release?.binary?.package;
  if (!pkg?.link || !pkg?.checksum) throw new Error("没有拿到 Java 运行时的下载信息");
  const archive = await fetchVerified(pkg.link, pkg.name, pkg.checksum);
  const root = await onlyChild(await extract(archive, pkg.name.replace(/\.(tar\.gz|zip)$/u, "")));
  const home = target.os === "mac" ? join(root, "Contents/Home") : root;
  await cp(home, join(tauri, "resources/jre"), { recursive: true, verbatimSymlinks: false, dereference: true });
  log(`Java ${release.version?.semver ?? JAVA_MAJOR} 就绪`);
}

async function prepareNeo4j() {
  const file = `neo4j-community-${NEO4J_VERSION}-${windows ? "windows.zip" : "unix.tar.gz"}`;
  const url = `https://dist.neo4j.org/${file}`;
  const expected = (await text(`${url}.sha256`)).trim().split(/\s+/)[0];
  const archive = await fetchVerified(url, file, expected);
  const root = await onlyChild(await extract(archive, file.replace(/\.(tar\.gz|zip)$/u, "")));
  const dest = join(tauri, "resources/neo4j");
  // 数据、日志、配置都写在用户数据目录（见 studio local-graph.ts），这里只带程序本体
  await cp(root, dest, { recursive: true, filter: (src) => !/[/\\](data|logs|run|import)$/u.test(src) });
  await mkdir(join(tauri, "resources/licenses/neo4j"), { recursive: true });
  for (const name of ["LICENSE.txt", "LICENSES.txt", "NOTICE.txt"]) {
    if (existsSync(join(root, name))) await cp(join(root, name), join(tauri, "resources/licenses/neo4j", name));
  }
  log(`Neo4j ${NEO4J_VERSION} 就绪`);
}

/* ── 2. 后端与前端：与 Dockerfile.app 同一布局 ─────────────────────────── */

async function workspacePackages() {
  const dirs = [];
  for (const parent of ["packages", "packages/engines"]) {
    for (const entry of await readdir(join(repo, parent), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(parent, entry.name);
      if (existsSync(join(repo, dir, "package.json"))) dirs.push(dir);
    }
  }
  const byName = new Map();
  for (const dir of dirs) {
    const manifest = JSON.parse(await readFile(join(repo, dir, "package.json"), "utf8"));
    byName.set(manifest.name, { dir, manifest });
  }
  return byName;
}

/** @skoob/studio 运行时依赖的工作区包（不含 devDependencies）。 */
function runtimeClosure(byName) {
  const seen = new Set();
  const queue = ["@skoob/studio"];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name) || !byName.has(name)) continue;
    seen.add(name);
    const { manifest } = byName.get(name);
    for (const [dep, range] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      if (String(range).startsWith("workspace:")) queue.push(dep);
    }
  }
  return seen;
}

const SKIP_IN_PACKAGE = /[/\\](node_modules|\.turbo|coverage|test-results|playwright-report|\.vite)([/\\]|$)/u;
const LOCAL_COMPANION_PREVIEW = /[/\\]brand[/\\]local-companions([/\\]|$)/u;
/** 正式桌面包仅携带可分发素材，源码映射和本机预览目录均留在开发机。 */
const INCLUDE_WEB_RELEASE = (src) => !src.endsWith(".map") && !LOCAL_COMPANION_PREVIEW.test(src);

async function stageApp() {
  const byName = await workspacePackages();
  const closure = runtimeClosure(byName);
  log(`后端用到的工作区包：${[...closure].join(", ")}`);
  await rm(stage, { recursive: true, force: true });
  const app = join(stage, "app");
  await mkdir(app, { recursive: true });
  for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", "tsconfig.base.json"]) {
    if (existsSync(join(repo, file))) await cp(join(repo, file), join(app, file));
  }
  for (const [name, { dir }] of byName) {
    const from = join(repo, dir), to = join(app, dir);
    await mkdir(to, { recursive: true });
    if (closure.has(name)) {
      await cp(from, to, { recursive: true, filter: (src) => !SKIP_IN_PACKAGE.test(src.slice(from.length)) });
    } else {
      // 不进运行时的包只带 package.json：锁文件要看到完整的工作区才能 frozen 安装
      await cp(join(from, "package.json"), join(to, "package.json"));
    }
  }
  // 前端产物由后端同源托管（SKOOB_SERVE_WEB=1 → studio/../web/dist）。
  await cp(join(repo, "packages/web/dist"), join(app, "packages/web/dist"), { recursive: true, filter: INCLUDE_WEB_RELEASE });
  await cp(join(repo, "official-content"), join(app, "official-content"), { recursive: true });
  await writeBundledConfig(app);
  return app;
}

/**
 * 随包默认配置：生产 skoob.json + 授权登录用的 OAuth client_id（取仓库根 .env 的 SKOOB_OAUTH_CLIENT_ID）。
 * 桌面授权与凭据交换由云端处理，本机只代理领取交接结果。
 *
 * **OAuth client_secret 不再随包**（P0 密钥封堵，2026-10-12）：登录交换已搬到云端，
 * secret 只由 skoob.cc 云端配置持有，客户端零 secret。
 * 随包带 secret 等于公开 secret——任何装了客户端的人都能冒充「skoob」官方客户端
 * 打中转站。client_id 不敏感，保留给本地开发。
 */
async function writeBundledConfig(app) {
  const config = JSON.parse(await readFile(join(repo, "deploy/production/skoob.json"), "utf8"));
  const env = existsSync(join(repo, ".env")) ? Object.fromEntries((await readFile(join(repo, ".env"), "utf8")).split(/\r?\n/u)
    .filter(line => /^[A-Z0-9_]+=/u.test(line)).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/gu, "")])) : {};
  const clientId = process.env.SKOOB_OAUTH_CLIENT_ID || env.SKOOB_OAUTH_CLIENT_ID;
  config.account = { ...config.account, ...(clientId ? { oauthClientId: clientId } : {}) };
  delete config.account.oauthClientSecret;
  await writeFile(join(app, "skoob.json"), JSON.stringify(config, null, 2));
}

function installProduction(app) {
  log("安装生产依赖（按锁文件，扁平布局）");
  run("pnpm", ["install", "--filter", "@skoob/studio...", "--prod", "--frozen-lockfile", "--config.node-linker=hoisted"], {
    cwd: app,
    env: { ...process.env, CI: "true", PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", PUPPETEER_SKIP_DOWNLOAD: "1" },
    shell: windows,
  });
}

/**
 * 裁掉后端用不到的依赖。生产依赖里混着前端库（mermaid、three、@antv、react…），后端一行都不引用。
 *
 * 包级追踪：从各工作区包的 dist 出发，扫出静态写死的 import / require 包名，按 Node 的解析规则
 * 找到包目录，整包保留，再扫这个包内部引用的包，直到不再新增。整包保留是为了包内按路径动态加载的
 * wasm、数据文件不丢；保留包的 optionalDependencies 一律保留——原生模块的平台包
 * （@img/sharp-darwin-arm64 这类）是运行时拼包名加载的，静态扫描看不到，pnpm 也只装了本平台那份。
 * （试过 @vercel/nft：文件级分析在这棵依赖树上跑 20 分钟以上没结束。）
 */
async function pruneUnused(app) {
  const { builtinModules } = await import("node:module");
  const builtins = new Set(builtinModules);
  const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']([^"'./][^"']*)["']/gu;
  const packageName = (spec) => spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
  const resolvePackage = (fromDir, name) => {
    for (let dir = fromDir; dir.startsWith(app); dir = dirname(dir)) {
      const candidate = join(dir, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return candidate;
      if (dir === app) break;
    }
    return null;
  };
  const keep = new Set();
  const queue = [];
  const add = (dir) => { if (dir && !keep.has(dir)) { keep.add(dir); queue.push(dir); } };
  // 起点：工作区包（只扫 dist），它们自身整包保留
  const roots = [];
  for (const parent of ["packages", "packages/engines"]) {
    for (const entry of await readdir(join(app, parent), { withFileTypes: true })) {
      const dist = join(app, parent, entry.name, "dist");
      if (entry.isDirectory() && existsSync(dist)) roots.push(dist);
    }
  }
  const scanFiles = async function* (dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) yield* scanFiles(full);
      else if (/\.(m|c)?js$/u.test(entry.name)) yield full;
    }
  };
  const scan = async (dir, pkgDir) => {
    for await (const file of scanFiles(dir)) {
      const text = await readFile(file, "utf8");
      for (const match of text.matchAll(SPEC)) {
        const spec = match[1];
        if (spec.startsWith("node:") || builtins.has(spec) || builtins.has(spec.split("/")[0])) continue;
        add(resolvePackage(dirname(file), packageName(spec)));
      }
    }
    if (!pkgDir) return;
    const manifest = JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8"));
    for (const name of Object.keys(manifest.optionalDependencies ?? {})) add(resolvePackage(pkgDir, name));
  };
  for (const root of roots) await scan(root, dirname(root));
  while (queue.length) { const dir = queue.shift(); await scan(dir, dir); }

  let removed = 0;
  const sweep = async (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const names = entry.name.startsWith("@")
        ? (await readdir(join(dir, entry.name), { withFileTypes: true })).filter(e => e.isDirectory()).map(e => join(entry.name, e.name))
        : [entry.name];
      for (const name of names) {
        const full = join(dir, name);
        if (!keep.has(full)) { await rm(full, { recursive: true, force: true }); removed += 1; continue; }
        await sweep(join(full, "node_modules"));
      }
    }
  };
  await sweep(join(app, "node_modules"));
  for (const root of roots) await sweep(join(dirname(root), "node_modules"));
  // 命令行入口（.bin）运行时用不到，裁包后还会留下指向已删包的悬空链接，整个去掉
  const dropBins = async (dir) => {
    if (!existsSync(dir)) return;
    await rm(join(dir, ".bin"), { recursive: true, force: true });
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.name.startsWith("@")) { for (const sub of await readdir(full)) await dropBins(join(full, sub, "node_modules")); }
      else await dropBins(join(full, "node_modules"));
    }
  };
  await dropBins(join(app, "node_modules"));
  for (const root of roots) await dropBins(join(dirname(root), "node_modules"));
  // source map 运行时用不到；onnxruntime-node 自带全平台二进制，只留目标平台
  const dropMaps = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await dropMaps(full);
      else if (entry.name.endsWith(".map")) await rm(full, { force: true });
    }
  };
  await dropMaps(app);
  const onnxBin = join(app, "node_modules/onnxruntime-node/bin/napi-v3");
  if (existsSync(onnxBin)) {
    const keepOs = target.os === "mac" ? "darwin" : "win32";
    for (const os of await readdir(onnxBin)) if (os !== keepOs) await rm(join(onnxBin, os), { recursive: true, force: true });
    const archDir = join(onnxBin, keepOs);
    const keepArch = target.arch === "aarch64" ? "arm64" : "x64";
    if (existsSync(archDir)) for (const arch of await readdir(archDir)) if (arch !== keepArch) await rm(join(archDir, arch), { recursive: true, force: true });
  }
  log(`依赖追踪：保留 ${keep.size} 个包，裁掉 ${removed} 个`);
}

/** 与 Dockerfile.app 同样的出包前自检：原生模块能加载、运行时资源在。 */
function verifyApp(app, node) {
  const check = `
    const fs = require("node:fs"); const { createRequire } = require("node:module");
    const config = JSON.parse(fs.readFileSync(${JSON.stringify(join(app, "skoob.json"))}, "utf8"));
    if (config.account?.oauthClientSecret) throw new Error("禁止随包分发 OAuth secret");
    for (const entry of fs.readdirSync(${JSON.stringify(app)}, { recursive: true })) {
      if (entry.endsWith(".map")) throw new Error("禁止随包分发 source map：" + entry);
    }
    const r = createRequire(${JSON.stringify(join(app, "packages/studio/package.json"))});
    const DB = r("better-sqlite3"); const db = new DB(":memory:"); db.prepare("SELECT 1").get(); db.close();
    createRequire(${JSON.stringify(join(app, "packages/core/package.json"))})("@napi-rs/canvas").createCanvas(8, 8);
    r("@electric-sql/pglite");
    for (const p of ["packages/core/dist/db/migrations", "packages/core/dist/creation-loop/skills", "packages/core/dist/agents/skills",
      "packages/core/genres", "packages/engines/tianyan/dist/wonderwall/social_platform/schema", "packages/web/dist", "official-content"]) {
      if (!fs.readdirSync(${JSON.stringify(app)} + "/" + p).length) throw new Error("缺少运行时资源：" + p);
    }
    if (!fs.existsSync(${JSON.stringify(join(app, "packages/studio/dist/api/index.js"))})) throw new Error("缺少后端入口");`;
  run(node, ["-e", check]);
  log("后端自检通过");
}

/* ── 主流程 ─────────────────────────────────────────────────────────── */

log(`目标平台 ${targetName}`);
if (!args.has("--skip-build")) {
  log("构建后端与前端（前端按同源构建）");
  run("pnpm", ["-r", "--filter", "@skoob/studio...", "--filter", "@skoob/studio-v2...", "build"], {
    cwd: repo, env: { ...process.env, SKOOB_API_ORIGIN: "", VITE_API_BASE_URL: "" }, shell: windows,
  });
}
await rm(join(tauri, "resources"), { recursive: true, force: true });
await mkdir(join(tauri, "resources/licenses"), { recursive: true });
const node = await prepareNode();
await prepareJava();
await prepareNeo4j();

/** 复用已装好的依赖时，仍要换上最新构建的各包代码、前端产物与官方内容。 */
async function refreshCode(app) {
  const byName = await workspacePackages();
  for (const name of runtimeClosure(byName)) {
    const { dir } = byName.get(name);
    const from = join(repo, dir);
    await cp(from, join(app, dir), { recursive: true, force: true, filter: (src) => !SKIP_IN_PACKAGE.test(src.slice(from.length)) });
  }
  await rm(join(app, "packages/web/dist"), { recursive: true, force: true });
  await cp(join(repo, "packages/web/dist"), join(app, "packages/web/dist"), { recursive: true, filter: INCLUDE_WEB_RELEASE });
  await cp(join(repo, "official-content"), join(app, "official-content"), { recursive: true, force: true });
  await writeBundledConfig(app);
  log("已换上最新构建的代码（沿用已装好的依赖）");
}

const reuse = args.has("--skip-install") && existsSync(join(stage, "app/node_modules"));
const app = reuse ? join(stage, "app") : await stageApp();
if (reuse) await refreshCode(app);
if (!args.has("--skip-install") || !existsSync(join(app, "node_modules"))) installProduction(app);
await pruneUnused(app);
verifyApp(app, node);
log("拷入随包目录（展开符号链接）");
await cp(app, join(tauri, "resources/app"), { recursive: true, dereference: true });
// pnpm 存储里的文件是只读的；Tauri 打包时要把资源拷进 target，旧拷贝只读会导致覆盖失败
if (!windows) run("chmod", ["-R", "u+w", join(tauri, "resources")]);
const size = (p) => stat(p).then(() => execFileSync(windows ? "cmd" : "du", windows ? ["/c", "dir", "/s", p] : ["-sh", p]).toString().trim());
log(`完成：${await size(join(tauri, "resources"))}`);
