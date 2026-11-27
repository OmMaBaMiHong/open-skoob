import { resolveDependencyLock } from "./dependency-resolver.mjs";
import { registryBytes, dependencyPlan, DEPENDENCY_LIMITS } from "./dependencies.mjs";
import { runnerError } from "./workspace.mjs";

export function npmMetadataUrl(path) {
  let name;
  try { name = decodeURIComponent(path.slice(1)); } catch { throw runnerError("DEPENDENCY_SOURCE_DENIED", "npm元数据路径无效"); }
  if (typeof path !== "string" || !path.startsWith("/") || name.length > 214 || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name)) throw runnerError("DEPENDENCY_SOURCE_DENIED", "只允许读取官方npm包元数据");
  return `https://registry.npmjs.org/${encodeURIComponent(name).replace(/^%40/, "@")}`;
}
export function resolveNpmLock({ packageJson, ...options }) {
  return resolveDependencyLock({ ...options, manifest: packageJson, ecosystem: "npm", fetchRegistry: async (path, limit, signal) => ({
    bytes: await registryBytes(npmMetadataUrl(path), "npm-metadata", Math.min(limit, 16 * 1024 * 1024), signal), contentType: "application/json",
  }) });
}
export async function selectNpmPlan({ snapshot, ...options }) {
  const plan = dependencyPlan(snapshot);
  if (!plan.hasNpm) return plan;
  const text = path => Buffer.from(snapshot.files.find(file => file.path === path).data, "base64").toString("utf8");
  const result = await resolveDependencyLock({ ...options, ecosystem: "npm-plan",
    manifest: JSON.stringify({ packageJson: text("package.json"), lock: text("package-lock.json") }),
    fetchRegistry: async () => { throw runnerError("DEPENDENCY_SOURCE_DENIED", "平台依赖选择必须使用原始锁文件且离线完成"); },
  });
  let selected; try { selected = JSON.parse(result); } catch { throw runnerError("DEPENDENCY_INTEGRITY", "平台依赖选择响应无效"); }
  const known = new Set(plan.npm.map(item => item.path));
  if (!Array.isArray(selected) || new Set(selected).size !== selected.length || selected.some(path => !known.has(path))) throw runnerError("DEPENDENCY_INTEGRITY", "平台依赖选择包含原锁文件外的条目");
  const paths = new Set(selected); const npm = plan.npm.filter(item => paths.has(item.path));
  if (new Set(npm.map(item => item.url)).size + plan.python.length > DEPENDENCY_LIMITS.archives) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "当前平台所需依赖超过128项限制");
  return { ...plan, npm };
}
