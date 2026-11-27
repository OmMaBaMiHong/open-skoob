import { createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request, Agent } from "node:https";
import { isIP } from "node:net";
import { gunzip } from "node:zlib";
import { runnerError } from "./workspace.mjs";

export const DEPENDENCY_LIMITS = Object.freeze({ archives: 128, fileBytes: 32 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, volumeBytes: 72 * 1024 * 1024 });
export const PACKAGE_ROOT = "/opt/agent-packages";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const invalid = () => runnerError("DEPENDENCY_LOCK_INVALID", "依赖需要完整锁文件、固定版本、官方来源及内容hash；本地链接或任意URL不受支持");
// Public registries never receive owner credentials. Pool only connections to
// the same hostname and previously verified IP; every read rechecks DNS first.
const registryAgent = new Agent({ keepAlive: true, maxSockets: 2, maxTotalSockets: 8, maxFreeSockets: 1, timeout: 15000, proxyEnv: {} });
const agentName = registryAgent.getName;
registryAgent.getName = function (options) { return `${agentName.call(this, options)}:${options.registryAddress}`; };
const preferredAddress = new Map();
export const pythonArchiveFilename = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,240}\.(?:whl|tar\.gz|tar\.bz2|tar\.xz|zip)$/.test(value);
export function publicAddress(ip) {
  if (isIP(ip) !== 4) return false;
  const [a, b, c] = ip.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}
export function validatePackageUrl(value, kind) {
  if (typeof value !== "string" || value.length > 2048) throw runnerError("DEPENDENCY_SOURCE_DENIED", "依赖地址无效或过长");
  let url; try { url = new URL(value); } catch { throw runnerError("DEPENDENCY_SOURCE_DENIED", "依赖地址不属于允许的官方registry"); }
  const host = { npm: "registry.npmjs.org", "npm-metadata": "registry.npmjs.org", wheel: "files.pythonhosted.org", sdist: "files.pythonhosted.org", "wheel-metadata": "files.pythonhosted.org", metadata: "pypi.org", "python-index": "pypi.org" }[kind];
  if (url.protocol !== "https:" || !host || url.hostname !== host || url.port || url.username || url.password || url.search || url.hash
    || /[\\\x00-\x20]/.test(value) || (kind === "npm" && !url.pathname.endsWith(".tgz"))
    || (kind === "wheel" && (!url.pathname.startsWith("/packages/") || !url.pathname.endsWith(".whl")))
    || (kind === "sdist" && (!url.pathname.startsWith("/packages/") || !pythonArchiveFilename(url.pathname.split("/").at(-1)) || url.pathname.endsWith(".whl")))
    || (kind === "wheel-metadata" && (!url.pathname.startsWith("/packages/") || !url.pathname.endsWith(".whl.metadata")))
    || (kind === "python-index" && !/^\/simple\/[a-z0-9][a-z0-9-]{0,213}\/$/.test(url.pathname))
    || (kind === "npm-metadata" && !/^\/(?:@[a-z0-9][a-z0-9._-]*%2[fF])?[a-z0-9][a-z0-9._-]*$/i.test(url.pathname))
    || (kind === "metadata" && !/^\/pypi\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9.!+_-]+\/json$/.test(url.pathname))) {
    throw runnerError("DEPENDENCY_SOURCE_DENIED", "依赖地址不属于允许的官方registry");
  }
  return url;
}
export function dependencyPlan(snapshot) {
  const inputs = new Map(snapshot.files.filter(file => ["package.json", "package-lock.json", "requirements.lock", "requirements.txt"].includes(file.path))
    .map(file => [file.path, Buffer.from(file.data, "base64").toString("utf8")]));
  let pkg; let lock;
  try { pkg = inputs.has("package.json") ? JSON.parse(inputs.get("package.json")) : null; lock = inputs.has("package-lock.json") ? JSON.parse(inputs.get("package-lock.json")) : null; }
  catch { throw invalid(); }
  const npm = []; const python = [];
  if (!lock && inputs.has("package.json")) {
    throw runnerError("DEPENDENCY_LOCK_REQUIRED", "Node依赖需要package.json及完整package-lock.json，不能在普通代码执行时联网解析浮动版本");
  }
  if (lock) {
    if (!pkg || ![2, 3].includes(lock.lockfileVersion) || !lock.packages || typeof lock.packages !== "object" || Array.isArray(lock.packages)) throw invalid();
    for (const [path, item] of Object.entries(lock.packages)) {
      if (path === "") continue;
      if (path.length > 512 || !/^node_modules\//.test(path) || path.split("/").some(part => !part || part === ".." || part === ".") || /[\\\x00-\x1f]/.test(path)
        || !item || item.link || typeof item.version !== "string" || !/^\d[^\s/]*$/.test(item.version)
        || typeof item.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity)) throw invalid();
      validatePackageUrl(item.resolved, "npm");
      if (npm.some(previous => previous.url === item.resolved && previous.integrity !== item.integrity)) throw invalid();
      npm.push({ path, url: item.resolved, integrity: item.integrity });
    }
  }
  if (inputs.has("requirements.txt") && inputs.get("requirements.txt").trim() && !inputs.has("requirements.lock")) {
    throw runnerError("DEPENDENCY_LOCK_REQUIRED", "Python依赖需要包含固定版本和sha256的requirements.lock");
  }
  const requirements = inputs.get("requirements.lock") ?? "";
  for (const line of requirements.replace(/\\\r?\n/g, " ").split(/\r?\n/).map(line => line.replace(/\s*#.*$/, "").trim()).filter(Boolean)) {
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)==([0-9][A-Za-z0-9.!+_-]*)\s+((?:--hash=sha256:[a-f0-9]{64}\s*)+)$/);
    if (!match || match[1].length > 214 || match[2].length > 128) throw invalid();
    const name = match[1].toLowerCase().replace(/[-_.]+/g, "-");
    if (python.some(item => item.name === name)) throw invalid();
    python.push({ name, version: match[2], hashes: [...match[3].matchAll(/sha256:([a-f0-9]{64})/g)].map(value => value[1]) });
  }
  // Portable locks include other platforms. The archive quota applies after
  // the fixed-image package manager selects the actual installation graph.
  if (npm.length > 16384 || python.length > DEPENDENCY_LIMITS.archives) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖锁文件条目超过上限");
  return { hash: sha(JSON.stringify([...inputs.entries()].sort(([a], [b]) => a.localeCompare(b)))), npm, python, hasNpm: Boolean(lock), hasPython: Boolean(python.length) };
}

/** Pin DNS to an approved public address for this TLS connection. No redirects,
 * arbitrary headers, cookies, package scripts or host package-manager execution. */
export async function registryBytes(value, kind, limit, signal) {
  const url = validatePackageUrl(value, kind); signal?.throwIfAborted();
  if (!Number.isSafeInteger(limit) || limit < 1) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖解析响应容量已耗尽");
  const resolver = new Resolver({ timeout: 2000, tries: 2 }); const cancelDns = () => resolver.cancel();
  signal?.addEventListener("abort", cancelDns, { once: true }); let addresses;
  try { addresses = await resolver.resolve4(url.hostname); } catch { throw runnerError("DEPENDENCY_FETCH_FAILED", "官方依赖源DNS查询失败，请保留原任务后重试"); }
  finally { signal?.removeEventListener("abort", cancelDns); }
  signal?.throwIfAborted();
  if (!addresses.length || addresses.some(ip => !publicAddress(ip))) throw runnerError("DEPENDENCY_SOURCE_DENIED", "依赖源解析到非公网地址，已拒绝连接");
  const preferred = preferredAddress.get(url.hostname);
  if (addresses.includes(preferred)) addresses = [preferred, ...addresses.filter(ip => ip !== preferred)];
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    try { return await new Promise((resolve, reject) => {
      let explicitError;
      const transient = message => Object.assign(runnerError("DEPENDENCY_FETCH_FAILED", message), { retryable: true });
      const address = addresses[attempt % addresses.length];
      const compressedMetadata = ["metadata", "python-index", "npm-metadata", "wheel-metadata"].includes(kind);
      const req = request(url, { method: "GET", agent: registryAgent, registryAddress: address, family: 4,
        lookup: (_hostname, _options, done) => done(null, addresses[attempt % addresses.length], 4), signal,
        headers: { "User-Agent": "Skoob-Agent-Runner", "Accept-Encoding": compressedMetadata ? "gzip" : "identity", Accept: kind === "npm-metadata" ? "application/vnd.npm.install-v1+json" : kind === "python-index" ? "application/vnd.pypi.simple.v1+json" : kind === "metadata" ? "application/json" : "application/octet-stream" } }, response => {
        if (response.statusCode !== 200) { response.destroy(); reject(runnerError("DEPENDENCY_FETCH_FAILED", `官方依赖源返回HTTP ${response.statusCode}，不跟随重定向`)); return; }
        const chunks = []; let size = 0;
        response.on("data", chunk => {
          size += chunk.length;
          if (size > limit) { explicitError = runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖下载超过容量上限"); req.destroy(explicitError); return; }
          chunks.push(chunk);
        });
        response.on("error", () => reject(explicitError ?? transient("官方依赖源传输中断，未启动用户代码")));
        response.on("end", () => {
          const finish = bytes => {
            if (signal?.aborted) { reject(runnerError("DEPENDENCY_FETCH_ABORTED", "依赖下载已取消")); return; }
            preferredAddress.set(url.hostname, address); resolve(bytes);
          };
          const bytes = Buffer.concat(chunks); const encoding = response.headers?.["content-encoding"];
          if (!encoding || encoding === "identity") { finish(bytes); return; }
          if (encoding !== "gzip" || !compressedMetadata) { reject(runnerError("DEPENDENCY_FETCH_FAILED", "官方依赖源响应压缩格式不受支持")); return; }
          // Both wire bytes above and decoded bytes are bounded. Compressed
          // indexes must not bypass the existing metadata/resource limits.
          gunzip(bytes, { maxOutputLength: limit }, (error, decoded) => {
            if (error) reject(runnerError(error.code === "ERR_BUFFER_TOO_LARGE" ? "DEPENDENCY_RESOURCE_LIMIT" : "DEPENDENCY_INTEGRITY", "官方依赖源压缩响应无效或解压超过容量限制"));
            else finish(decoded);
          });
        });
      });
      req.setTimeout(15000, () => { explicitError = transient("依赖下载超时"); req.destroy(explicitError); });
      req.on("error", error => reject(error.expose ? error : signal?.aborted ? runnerError("DEPENDENCY_FETCH_ABORTED", "依赖下载已取消")
        : transient(`官方依赖源${url.hostname}读取失败（${typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : "UNKNOWN"}），未启动用户代码`)));
      req.end();
    }); } catch (error) {
      // Retry only an interrupted GET, at most once, using another freshly
      // verified public address. The caller's total budget still applies.
      if (attempt || !error.retryable || signal?.aborted) throw error;
    }
  }
}
export function validateDependencyBundle(bundle, plan) {
  if (bundle?.version !== 1 || !/^[a-f0-9]{64}$/.test(bundle.planHash) || typeof bundle.npm !== "boolean" || typeof bundle.python !== "boolean"
    || !Array.isArray(bundle.archives) || bundle.archives.length > DEPENDENCY_LIMITS.archives) throw runnerError("DEPENDENCY_INTEGRITY", "依赖归档格式校验失败");
  const names = new Set(); let total = 0;
  for (const archive of bundle.archives) {
    if (typeof archive.filename !== "string" || (!/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,240}\.tgz$/.test(archive.filename) && !pythonArchiveFilename(archive.filename)) || names.has(archive.filename)
      || (archive.build !== undefined && archive.build !== true) || (archive.build && !pythonArchiveFilename(archive.filename))
      || typeof archive.data !== "string" || archive.data.length > Math.ceil(DEPENDENCY_LIMITS.fileBytes / 3) * 4) throw runnerError("DEPENDENCY_INTEGRITY", "依赖归档路径或大小校验失败");
    const bytes = Buffer.from(archive.data, "base64"); total += bytes.length; names.add(archive.filename);
    if (bytes.length !== archive.byteLength || bytes.length > DEPENDENCY_LIMITS.fileBytes || bytes.toString("base64") !== archive.data || sha(bytes) !== archive.sha256 || total > DEPENDENCY_LIMITS.totalBytes) throw runnerError("DEPENDENCY_INTEGRITY", "依赖归档内容hash或总容量校验失败");
  }
  if (plan) {
    const fail = () => { throw runnerError("DEPENDENCY_INTEGRITY", "缓存依赖与原始锁文件hash不匹配"); };
    if (bundle.planHash !== plan.hash || bundle.npm !== plan.hasNpm || bundle.python !== plan.hasPython) fail();
    const npm = [...new Map(plan.npm.map(item => [item.url, item])).values()];
    if (bundle.archives.filter(file => file.filename.endsWith(".tgz")).length !== npm.length) fail();
    for (const [index, item] of npm.entries()) {
      const archive = bundle.archives.find(file => file.filename === `${index}.tgz`);
      if (!archive || `sha512-${createHash("sha512").update(Buffer.from(archive.data, "base64")).digest("base64")}` !== item.integrity) fail();
    }
    const python = bundle.archives.filter(file => pythonArchiveFilename(file.filename));
    const hashes = new Set(plan.python.flatMap(item => item.hashes));
    const runtime = python.filter(file => !file.build);
    if (runtime.some(file => !hashes.has(file.sha256)) || plan.python.some(item => !runtime.some(file => item.hashes.includes(file.sha256)))) fail();
    // Additional verified archives belong only to a source build. Their complete
    // persisted bundle is separately hash-anchored in the controller's ledger.
    if (python.some(file => file.build) && !runtime.some(file => !file.filename.endsWith(".whl"))) fail();
  }
  return bundle;
}
export async function fetchDependencyBundle(plan, signal, preparedArchives = []) {
  const bundle = { version: 1, planHash: plan.hash, npm: plan.hasNpm, python: plan.hasPython, archives: [] }; let total = 0;
  async function add(url, kind, filename, algorithm, expected, build = false) {
    if (bundle.archives.length >= DEPENDENCY_LIMITS.archives) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖包超过128项限制");
    validatePackageUrl(url, kind);
    const prepared = preparedArchives.find(file => file.filename === filename);
    const bytes = prepared ? Buffer.from(prepared.data, "base64") : await registryBytes(url, kind, Math.min(DEPENDENCY_LIMITS.fileBytes, DEPENDENCY_LIMITS.totalBytes - total), signal);
    if (bytes.length > DEPENDENCY_LIMITS.fileBytes || total + bytes.length > DEPENDENCY_LIMITS.totalBytes) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖包超过容量上限");
    if (createHash(algorithm).update(bytes).digest(algorithm === "sha512" ? "base64" : "hex") !== expected) throw runnerError("DEPENDENCY_INTEGRITY", "依赖包实际内容不匹配锁定hash，未启动用户代码");
    total += bytes.length; bundle.archives.push({ filename, data: bytes.toString("base64"), sha256: sha(bytes), byteLength: bytes.length, ...(build ? { build: true } : {}) });
  }
  for (const [index, item] of [...new Map(plan.npm.map(item => [item.url, item])).values()].entries()) await add(item.url, "npm", `${index}.tgz`, "sha512", item.integrity.slice(7));
  for (const item of plan.python) {
    const prepared = preparedArchives.find(file => file.packageName === item.name && item.hashes.includes(file.sha256));
    if (!prepared) throw runnerError("DEPENDENCY_LOCK_REQUIRED", "Python归档必须先由固定执行镜像选择并校验，不能下载所有平台的包");
    await add(prepared.sourceUrl, prepared.filename.endsWith(".whl") ? "wheel" : "sdist", prepared.filename, "sha256", prepared.sha256);
  }
  for (const file of preparedArchives.filter(file => file.build && !bundle.archives.some(previous => previous.filename === file.filename))) {
    await add(file.sourceUrl, file.filename.endsWith(".whl") ? "wheel" : "sdist", file.filename, "sha256", file.sha256, true);
  }
  return validateDependencyBundle(bundle, plan);
}
