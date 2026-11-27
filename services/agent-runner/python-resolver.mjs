import { createHash } from "node:crypto";
import { resolveDependencyLock } from "./dependency-resolver.mjs";
import { registryBytes, validatePackageUrl, dependencyPlan, validateDependencyBundle, pythonArchiveFilename } from "./dependencies.mjs";
import { runnerError } from "./workspace.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const denied = () => runnerError("DEPENDENCY_SOURCE_DENIED", "只允许读取官方PyPI索引及该索引登记的Python归档或元数据");
export function createPythonRegistry(read = registryBytes, locked) {
  const files = new Map(); const archives = new Map(); const indexes = new Map(); const downloads = new Map();
  const readOnce = async (url, kind, limit, signal) => {
    signal?.throwIfAborted(); const key = `${kind}:${url}`;
    let pending = downloads.get(key);
    if (!pending) {
      pending = Promise.resolve().then(() => read(url, kind, limit, signal)); downloads.set(key, pending);
      void pending.finally(() => { if (downloads.get(key) === pending) downloads.delete(key); }).catch(() => {});
    }
    const bytes = await pending; signal?.throwIfAborted();
    if (bytes.length > limit) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖解析响应超过容量限制");
    return bytes;
  };
  const gateway = async (path, limit, signal) => {
    if (typeof path !== "string" || path.length > 2048) throw denied();
    const project = path.match(/^(\/build)?\/simple\/([a-z0-9][a-z0-9-]{0,213})\/$/);
    if (project) {
      signal?.throwIfAborted();
      if (indexes.has(path)) {
        const cached = indexes.get(path);
        if (cached.bytes.length > limit) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖解析响应超过容量限制");
        return cached;
      }
      const build = Boolean(project[1]); const name = project[2];
      let index;
      if (locked && !build) {
        const item = locked.find(item => item.name === name);
        if (!item) throw runnerError("DEPENDENCY_LOCK_INVALID", "Python锁文件缺少间接依赖，不能自动加入未锁定版本");
        const bytes = await readOnce(`https://pypi.org/pypi/${item.name}/${item.version}/json`, "metadata", Math.min(limit, 4 * 1024 * 1024), signal);
        let metadata; try { metadata = JSON.parse(bytes); } catch { throw runnerError("DEPENDENCY_FETCH_FAILED", "PyPI版本元数据不是有效JSON"); }
        if (!Array.isArray(metadata?.urls)) throw runnerError("DEPENDENCY_FETCH_FAILED", "PyPI版本文件列表无效");
        const files = metadata.urls.filter(file => ["bdist_wheel", "sdist"].includes(file?.packagetype) && item.hashes.includes(file.digests?.sha256));
        if (!files.length) throw runnerError("DEPENDENCY_LOCK_INVALID", "Python锁定hash没有对应的官方归档");
        index = { meta: { "api-version": "1.0" }, files: files.map(file => ({ filename: file.filename, url: file.url,
          hashes: { sha256: file.digests.sha256 }, "requires-python": file.requires_python, yanked: file.yanked_reason || file.yanked })) };
      } else {
        const bytes = await readOnce(`https://pypi.org/simple/${name}/`, "python-index", Math.min(limit, 16 * 1024 * 1024), signal);
        try { index = JSON.parse(bytes); } catch { throw runnerError("DEPENDENCY_FETCH_FAILED", "PyPI包索引不是有效JSON"); }
      }
      if (!/^1\./.test(index?.meta?.["api-version"]) || !Array.isArray(index.files)) throw runnerError("DEPENDENCY_FETCH_FAILED", "PyPI包索引格式不受支持");
      const candidates = [];
      for (const file of index.files) {
        if (typeof file?.filename !== "string" || !/\.(?:whl|tar\.gz|tar\.bz2|tar\.xz|zip)$/.test(file.filename)) continue;
        if (!pythonArchiveFilename(file.filename) || !/^[a-f0-9]{64}$/.test(file.hashes?.sha256)) throw denied();
        const kind = file.filename.endsWith(".whl") ? "wheel" : "sdist";
        validatePackageUrl(file.url, kind);
        const key = sha(file.url); const local = `${build ? "/build" : ""}/files/${key}/${file.filename}`;
        const metadataHash = (file["core-metadata"] ?? file["dist-info-metadata"])?.sha256;
        const metadata = kind === "wheel" && typeof metadataHash === "string" && /^[a-f0-9]{64}$/.test(metadataHash) ? { sha256: metadataHash } : false;
        const entry = { url: file.url, hash: file.hashes.sha256, filename: file.filename, metadata, packageName: name, kind, build };
        const previous = files.get(local);
        if (previous && (previous.hash !== entry.hash || JSON.stringify(previous.metadata) !== JSON.stringify(metadata))) throw runnerError("DEPENDENCY_INTEGRITY", "PyPI索引中的同一文件身份发生变化");
        files.set(local, entry);
        if (files.size > 20000) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "PyPI候选文件超过20000项限制");
        candidates.push(`<a href="${local}#sha256=${file.hashes.sha256}"${metadata ? ` data-dist-info-metadata="sha256=${metadata.sha256}"` : ""}${file["requires-python"] ? ` data-requires-python="${escapeHtml(file["requires-python"])}"` : ""}${file.yanked ? ` data-yanked="${file.yanked === true ? "" : escapeHtml(file.yanked)}"` : ""}>${file.filename}</a>`);
      }
      // Use the standard HTML representation for the fixed image's pip23,
      // whose JSON metadata-link path cannot consume hash dictionaries.
      const response = { bytes: Buffer.from(`<!doctype html><html><head><meta name="pypi:repository-version" content="1.0"></head><body>${candidates.join("\n")}</body></html>`), contentType: "text/html; charset=utf-8" };
      if (response.bytes.length > limit) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖解析响应超过容量限制");
      indexes.set(path, response); return response;
    }
    const metadata = path.endsWith(".metadata"); const file = files.get(metadata ? path.slice(0, -9) : path);
    if (!file || (metadata && !file.metadata)) throw denied();
    const cached = !metadata && archives.get(file.filename);
    if (cached) {
      signal?.throwIfAborted();
      if (cached.sha256 !== file.hash || cached.sourceUrl !== file.url) throw runnerError("DEPENDENCY_INTEGRITY", "同名Python归档身份不一致");
      if (cached.byteLength > limit) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖解析响应超过容量限制");
      if (file.build) cached.build = true;
      return { bytes: Buffer.from(cached.data, "base64"), contentType: "application/octet-stream" };
    }
    const bytes = await readOnce(file.url + (metadata ? ".metadata" : ""), metadata ? "wheel-metadata" : file.kind, Math.min(limit, metadata ? 4 * 1024 * 1024 : 32 * 1024 * 1024), signal);
    if (sha(bytes) !== (metadata ? file.metadata.sha256 : file.hash)) throw runnerError("DEPENDENCY_INTEGRITY", "PyPI文件实际内容不匹配官方索引hash");
    if (!metadata) {
      if (archives.has(file.filename) && archives.get(file.filename).sha256 !== file.hash) throw runnerError("DEPENDENCY_INTEGRITY", "同名Python归档hash不一致");
      archives.set(file.filename, { filename: file.filename, data: bytes.toString("base64"), byteLength: bytes.length, sha256: file.hash, sourceUrl: file.url, packageName: file.packageName, ...(file.build || archives.get(file.filename)?.build ? { build: true } : {}) });
    }
    return { bytes, contentType: metadata ? "text/plain; charset=utf-8" : "application/octet-stream" };
  };
  return Object.assign(gateway, { archives });
}
export async function resolvePythonLock({ requirements, ...options }) {
  const gateway = createPythonRegistry();
  const lock = await resolveDependencyLock({ ...options, manifest: requirements, ecosystem: "python", fetchRegistry: gateway });
  const plan = dependencyPlan({ files: [{ path: "requirements.lock", data: Buffer.from(lock).toString("base64") }] });
  const hashes = new Set(plan.python.flatMap(item => item.hashes));
  return { lock, archives: selectedArchives(gateway, hashes) };
}
export async function resolveLockedPython({ requirementsLock, ...options }) {
  const plan = dependencyPlan({ files: [{ path: "requirements.lock", data: Buffer.from(requirementsLock).toString("base64") }] });
  if (!plan.hasPython) return [];
  const gateway = createPythonRegistry(registryBytes, plan.python);
  const selectedLock = await resolveDependencyLock({ ...options, manifest: requirementsLock, ecosystem: "python-locked", fetchRegistry: gateway });
  const selected = dependencyPlan({ files: [{ path: "requirements.lock", data: Buffer.from(selectedLock).toString("base64") }] }).python;
  if (selected.length !== plan.python.length || selected.some(item => !plan.python.some(original => original.name === item.name && original.version === item.version
    && item.hashes.length === 1 && original.hashes.includes(item.hashes[0])))) throw runnerError("DEPENDENCY_INTEGRITY", "Python解析结果与导入锁的版本和hash不一致");
  const hashes = new Set(selected.flatMap(item => item.hashes));
  return validateDependencyBundle({ version: 1, planHash: plan.hash, npm: false, python: true,
    archives: selectedArchives(gateway, hashes) }, plan).archives;
}
function selectedArchives(gateway, hashes) {
  const runtime = [...gateway.archives.values()].filter(file => hashes.has(file.sha256)).map(({ build, ...file }) => file);
  const sourceBuild = runtime.some(file => !file.filename.endsWith(".whl"));
  return [...runtime, ...[...gateway.archives.values()].filter(file => sourceBuild && file.build && !hashes.has(file.sha256))];
}
