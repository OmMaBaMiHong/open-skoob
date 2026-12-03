import { skillPreviewExpiresAt } from "./media-url-expiry";

/** 浏览目录专用：L1 内存 + L2 localStorage。权限判断、创作操作不进入缓存。 */
type Group = "catalog" | "hotboard";
interface Entry { data: unknown; expiresAt: number; }
interface MemoryEntry { entry: Entry; size: number; }

const PREFIX = "skoob.api-cache.v7:";
// 模板准入升级：旧目录可能包含未完成/私密作品，首次加载立即清理。
try {
  const old = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    .filter((key): key is string => Boolean(key?.startsWith("skoob.api-cache.") && !key.startsWith(PREFIX)));
  for (const key of old) localStorage.removeItem(key);
  // 云源标识进键之前的旧条目（二元键）一律清掉：换云源后不能再回放旧云端的列表。
  for (const key of Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))) {
    if (!key?.startsWith(PREFIX)) continue;
    try {
      const parts = JSON.parse(key.slice(PREFIX.length));
      if (!Array.isArray(parts) || parts.length !== 3) localStorage.removeItem(key);
    } catch { localStorage.removeItem(key); }
  }
} catch { /* 无本地存储时仍可使用内存缓存。 */ }
// localStorage 按 UTF-16 计量：至多约 4 MB，给登录态/偏好留出空间。
const MAX_CHARS = 2_000_000;
const MAX_ENTRIES = 64;
const memory = new Map<string, MemoryEntry>();
const inflight = new Map<string, Promise<unknown>>();
const revisions: Record<Group, number> = { catalog: 0, hotboard: 0 };
let authRevision = 0;
const channel = (() => {
  try { return typeof window !== "undefined" && window.BroadcastChannel
    ? new window.BroadcastChannel("skoob.api-cache") : null; }
  catch { return null; }
})();

/**
 * 明确的 GET 白名单，不能把 /use、会员详情或任意 API 自动缓存。
 *
 * 2026-10-05 老板定案：**缓存与权限是两个东西**。全部白名单项永久缓存；
 * 键按数据身份分两类——scope:"global"（模板/流派/技能市场/榜单/评测摘要等
 * 与请求者无关的数据）全端共享一份键；scope:"user"（我的团/成员/图谱概览/
 * 含 isMine 的目录等按请求者过滤的数据）键带用户维度——即"按用户查的数据
 * 用另一个 KV 键"。失效不靠 TTL：用户新增/删除走 mutation 即时作废，后台
 * 增长（新章成员/新拆书/扫榜新卡）靠 SWR 静默刷新，服务器重启部署由
 * serverBootId 变更触发全清。永久用 10 年数值兜底（JSON 可序列化）。
 */
const PERMANENT_TTL = 31_536_000_000_000; // 10 年 = 永久
function policy(path: string): { group: Group; ttl: number; scope: "global" | "user" } | null {
  const route = path.split("?")[0];
  // Single-character profiles include expiring signed gallery URLs.
  if (/^\/tianyan\/agents\/[^/]+$/.test(route)) return null;
  // ── 天魔系（生成的卡/榜单/评测摘要：事实数据，全局共享）──
  if (route === "/tianmo/scan/platforms") return { group: "hotboard", ttl: PERMANENT_TTL, scope: "global" };
  if (route === "/tianmo/brainstorm/cards") return { group: "hotboard", ttl: PERMANENT_TTL, scope: "global" };
  if (route === "/tianmo/model-eval/reports" && new URLSearchParams(path.split("?")[1]).get("summary") === "1") return { group: "hotboard", ttl: PERMANENT_TTL, scope: "global" };
  if (/^\/tianmo\/hotboard\/(boards|aggregate|search)$/.test(route)) {
    return { group: "hotboard", ttl: PERMANENT_TTL, scope: "global" };
  }
  // ── 创作资产（全局目录：流派/天王模板/大师/公开资源/名册卡/原型）──
  if (route === "/template-resources") {
    const query = new URLSearchParams(path.split("?")[1]);
    if (query.get("summary") === "1" && query.get("scope") === "public") return { group: "catalog", ttl: PERMANENT_TTL, scope: "global" };
  }
  if (/^\/(tianwang\/catalog(?:\/books)?|tianwang\/masters|genres(?:\/cards|\/[^/]+\/cluster)?|agent-prototypes|prompt-library)$/.test(route)) {
    return { group: "catalog", ttl: PERMANENT_TTL, scope: "global" };
  }
  // ── 创作资产（按请求者过滤：含 isMine/可见性/属主维度，键带用户）──
  if (/^\/(skills(?:\/store)?|agent-templates)$/.test(route)) return { group: "catalog", ttl: PERMANENT_TTL, scope: "user" };
  if (/^\/tianyan\/(agents|teams|agent-cards)$/.test(route)) return { group: "catalog", ttl: PERMANENT_TTL, scope: "user" };
  if (/^\/tianyan\/teams\/[^/]+\/(members|profiles)$/.test(route)) return { group: "catalog", ttl: PERMANENT_TTL, scope: "user" };
  if (route === "/knowledge-graph/overview") return { group: "catalog", ttl: PERMANENT_TTL, scope: "user" };
  // ── 模型目录（2026-10-07 老板定案：同全站一套哲学——永久缓存，不做时间
  // TTL；更新只走显式动作：授权登录（resetApiCacheIdentity 全清）、模型设置
  // 页刷新/保存/全局默认（refresh=1 穿透，fetchServiceModels 拿到新数据后
  // 失效常驻键）。输入框挂载即读这份缓存，秒回且不打中转站。──
  if (route === "/services") return new URLSearchParams(path.split("?")[1]).get("refresh") === "1"
    ? null : { group: "catalog", ttl: PERMANENT_TTL, scope: "user" };
  if (route === "/services/image-models" || /^\/services\/[^/]+\/models$/.test(route)) {
    return new URLSearchParams(path.split("?")[1]).get("refresh") === "1"
      ? null // 手动刷新永远真请求，回包也不进缓存（常驻键由调用方失效后冷拉重建）
      : { group: "catalog", ttl: PERMANENT_TTL, scope: "user" };
  }
  return null;
}

/** 缓存键要不要带用户维度：global=全端共享一份；user=按登录用户分键。 */
export function cacheScopeKind(path: string): "global" | "user" | null {
  return policy(path)?.scope ?? null;
}

/**
 * 云源标识（2026-11-19 用户裁决：列表与执行必须同源）。目录缓存键带上它，
 * 换云源后旧云端的列表自然 miss，不会再把云端独有的书放进本地客户端的选择器。
 * 端点取不到时退化为空标识：缓存仍可用，只是与本次会话的云源绑定。
 */
let originTag: string | null = null;
let originReady: Promise<string> | null = null;
/** 端点曾不可用（401/重启窗口）时落过空标识键；云源一旦确定，异源残留一律清掉。 */
function purgeForeignOriginKeys(tag: string): void {
  const foreign = (key: string): boolean => {
    try {
      const parts = JSON.parse(key.slice(PREFIX.length));
      return Array.isArray(parts) && parts.length === 3 && parts[2] !== tag;
    } catch { return false; }
  };
  for (const key of [...memory.keys()]) if (foreign(key)) memory.delete(key);
  try { for (const key of keys()) if (foreign(key)) localStorage.removeItem(key); }
  catch { /* 无本地存储时只清内存。 */ }
}
function cloudOriginTag(): Promise<string> {
  if (originTag !== null) return Promise.resolve(originTag);
  if (typeof window === "undefined") return Promise.resolve("");
  originReady ??= fetch("/api/v1/cloud-origin")
    .then(res => res.ok ? res.json() as Promise<{ origin?: string | null }> : { origin: null })
    .then(data => {
      originTag = typeof data.origin === "string" ? data.origin : "";
      purgeForeignOriginKeys(originTag);
      return originTag;
    })
    .catch(() => { originTag = ""; return ""; });
  return originReady;
}
// 启动即取：首次目录读取通常 already 命中同步快路径，不额外等一个往返。
if (typeof window !== "undefined") void cloudOriginTag();

function keys(): string[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    .filter((key): key is string => key !== null && key.startsWith(PREFIX));
}

function parse(raw: string | null): Entry | null {
  try {
    const value = raw ? JSON.parse(raw) : null;
    return value && typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt)
      && value.expiresAt > Date.now() && "data" in value ? value : null;
  } catch { return null; }
}

function remember(key: string, entry: Entry, size: number): void {
  memory.delete(key);
  if (size > MAX_CHARS) return;
  memory.set(key, { entry, size });
  let total = [...memory.values()].reduce((sum, item) => sum + item.size, 0);
  for (const [oldKey, item] of memory) {
    if (memory.size <= MAX_ENTRIES && total <= MAX_CHARS) break;
    memory.delete(oldKey);
    total -= item.size;
  }
}


/** 同 parse 但不校验新鲜度——SWR 旧值路径用。 */
function parseStale(raw: string | null): Entry | null {
  try {
    const value = raw ? JSON.parse(raw) as Partial<Entry> : null;
    return value && typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt)
      && "data" in value ? value as Entry : null;
  } catch { return null; }
}

/** Old persisted skill entries also need this check: their one-hour URLs may
 * already have expired even though the catalogue itself is cached permanently. */
function expiredSkillPreview(path: string, data: unknown): boolean {
  if (!/^\/skills(?:\/store)?(?:\?|$)/.test(path) || !data || typeof data !== "object") return false;
  const skills = (data as { skills?: unknown }).skills;
  return Array.isArray(skills) && skills.some(skill => {
    if (!skill || typeof skill !== "object") return false;
    const expiry = skillPreviewExpiresAt(skill);
    return expiry !== undefined && expiry <= Date.now();
  });
}

/** 过期但仍在的旧条目：SWR 用——立即把旧数据还给界面，后台静默刷新。 */

function write(key: string, entry: Entry): void {
  const raw = JSON.stringify(entry);
  remember(key, entry, raw.length);
  if (raw.length > MAX_CHARS) return;
  try {
    const stored: Array<{ key: string; size: number; expiresAt: number }> = [];
    let total = raw.length;
    for (const oldKey of keys()) {
      const oldRaw = localStorage.getItem(oldKey);
      const old = parse(oldRaw);
      if (oldKey === key || !old) { localStorage.removeItem(oldKey); continue; }
      total += oldRaw!.length;
      stored.push({ key: oldKey, size: oldRaw!.length, expiresAt: old.expiresAt });
    }
    stored.sort((a, b) => a.expiresAt - b.expiresAt);
    while (stored.length >= MAX_ENTRIES || total > MAX_CHARS) {
      const oldest = stored.shift();
      if (!oldest) break;
      localStorage.removeItem(oldest.key);
      total -= oldest.size;
    }
    localStorage.setItem(key, raw);
  } catch { /* 配额不足：网络结果和内存缓存仍然可用。 */ }
}

function matches(key: string, group?: Group): boolean {
  if (!group) return true;
  try { return policy(JSON.parse(key.slice(PREFIX.length))[1])?.group === group; }
  catch { return true; }
}

function invalidateMemory(group?: Group): void {
  for (const kind of ["catalog", "hotboard"] as const) {
    if (!group || kind === group) revisions[kind]++;
  }
  for (const key of memory.keys()) if (matches(key, group)) memory.delete(key);
  for (const key of inflight.keys()) if (matches(key, group)) inflight.delete(key);
}

/** 只清本站 API 缓存，不动登录令牌、主题或用户偏好。 */
export function invalidateApiCache(group?: Group): void {
  invalidateMemory(group);
  try { for (const key of keys()) if (matches(key, group)) localStorage.removeItem(key); }
  catch { /* 无本地存储时只清内存。 */ }
  channel?.postMessage({ group: group ?? "all" });
}

/** 精确失效缓存键；服务目录可同时失效同一用户的 Key 查询变体。 */
export function invalidateApiCacheKey(scope: string, path: string, includeQueryVariants = false): void {
  const matchesKey = (key: string): boolean => {
    try {
      const parts = JSON.parse(key.slice(PREFIX.length));
      if (!Array.isArray(parts) || parts[0] !== scope || typeof parts[1] !== "string") return false;
      return parts[1] === path || (includeQueryVariants && parts[1].startsWith(`${path}?`));
    } catch { return false; }
  };
  for (const key of [...memory.keys()]) if (matchesKey(key)) memory.delete(key);
  for (const key of [...inflight.keys()]) if (matchesKey(key)) inflight.delete(key);
  try { for (const key of keys()) if (matchesKey(key)) localStorage.removeItem(key); }
  catch { /* 同上。 */ }
}

/** 登录/登出：连同旧账号在途响应一起作废。 */
export function resetApiCacheIdentity(): void {
  authRevision++;
  invalidateApiCache();
}

export function invalidateApiCacheForMutation(path: string): void {
  const changedBook = /^\/(?:tianyan\/)?books\/([^/?]+)(?:[/?]|$)/.exec(path)?.[1];
  if (changedBook) {
    for (const key of inflight.keys()) {
      const [, resource] = JSON.parse(key.slice(PREFIX.length)) as [string, string];
      if (bookReadScope(resource) === changedBook) inflight.delete(key);
    }
  }
  if (/^\/tianmo\/(funnel|brainstorm)\/events(?:\?|$)/.test(path)) return;
  // Evaluating or previewing a source changes neither the collected boards nor public cards.
  if (/^\/tianmo\/inspiration\/(assessment|plan)(?:\?|$)/.test(path)) return;
  if (/^\/tianmo\//.test(path)) invalidateApiCache("hotboard");
  if (/^\/(skills|genres|agent-templates|agent-prototypes|template-resources|tianwang|tianwang-library|tianyan|knowledge-graph|books|deconstructions|import|assets|covers|cover-studio|services)(\/|\?|$)/.test(path)
    || /^\/agents\/[^/]+\/media(?:\/|\?|$)/.test(path)) {
    invalidateApiCache("catalog");
  }
}

// Share only active workbench reads. Completed responses always come from the server.
function bookReadScope(path: string): string | undefined {
  return /^\/books\/([^/?]+)(?:\/(?:chapters(?:\/\d+)?|creation-loop-state|creation-preview|creation-loop\/auto-run|workspace\/status|room|branch(?:es)?|theater\/sessions))?(?:\?|$)/.exec(path)?.[1]
    ?? /^\/tianyan\/books\/([^/?]+)\/simulation-settings(?:\?|$)/.exec(path)?.[1];
}

function cacheableCatalog(path: string, data: unknown): boolean {
  if (path.split("?")[0] !== "/services/image-models") return true;
  const errors = (data as { errors?: Record<string, string> } | null)?.errors;
  // Pre-migration entries could store an upstream failure as an empty list.
  return errors !== undefined && errors !== null && Object.keys(errors).length === 0;
}

export async function cachedApiRequest<T>(
  scope: string, path: string, init: RequestInit | undefined, load: () => Promise<T>,
): Promise<T> {
  const rule = policy(path);
  const method = init?.method?.toUpperCase() ?? "GET";
  const book = bookReadScope(path);
  const deconstruction = /^\/deconstructions\/[^/?]+(?:[/?]|$)/.test(path);
  if (method === "GET" && !init?.signal && !init?.headers && (book || deconstruction)) {
    const identity = authRevision;
    const revision = deconstruction ? revisions.catalog : 0;
    const key = PREFIX + JSON.stringify([scope, path, identity, revision]);
    let pending = inflight.get(key);
    if (!pending) {
      const flight = Promise.resolve().then(load).then(value => {
        if (identity !== authRevision || (deconstruction && revision !== revisions.catalog) || inflight.get(key) !== flight) {
          throw new DOMException("数据已更新，请重新加载", "AbortError");
        }
        return value;
      }).finally(() => { if (inflight.get(key) === flight) inflight.delete(key); });
      inflight.set(key, flight);
      pending = flight;
    }
    return structuredClone(await pending) as T;
  }
  if (!rule || method !== "GET" || init?.signal || init?.headers || init?.cache === "no-store") {
    return load();
  }
  // 标识已知时保持同步起请求（预取/合流契约）；仅启动后第一读可能等一次端点往返。
  if (originTag === null && typeof window !== "undefined") await cloudOriginTag();
  const key = PREFIX + JSON.stringify([scope, path, originTag ?? ""]);
  if (init?.cache === "reload" || init?.cache === "no-cache") invalidateApiCache(rule.group);
  /*
   * 读取顺序（2026-10-05 修）：先收集旧值候选再做任何删除——之前 read() 在
   * 返回 miss 前就把过期条目从 L1/L2 删光，轮到 SWR 的 readStale 时已无数据，
   * 毫秒回放从未生效（刷新后分区空好几秒的根因）。现在：memory → L2 逐层找，
   * 新鲜条目立即返回；过期条目作为旧值立即返回并后台静默刷新；彻底没有才冷拉。
   */
  const staleCandidate = (() => {
    const hit = memory.get(key);
    if (hit) { remember(key, hit.entry, hit.size); return hit.entry; }
    try {
      const raw = localStorage.getItem(key);
      const entry = parseStale(raw);
      if (entry && raw && raw.length <= MAX_CHARS) { remember(key, entry, raw.length); return entry; }
    } catch { /* 隐私模式或存储禁用：继续使用网络。 */ }
    return null;
  })();
  // Expired signed media is unusable, unlike stale catalogue facts. Re-sign via
  // the existing read endpoint instead of replaying broken URLs through SWR.
  const usableCandidate = staleCandidate && cacheableCatalog(path, staleCandidate.data) && !expiredSkillPreview(path, staleCandidate.data) ? staleCandidate : null;
  if (usableCandidate && usableCandidate.expiresAt > Date.now()) {
    return structuredClone(usableCandidate.data) as T;
  }
  if (usableCandidate && !inflight.has(key)) {
    const revision = revisions[rule.group];
    const identity = authRevision;
    const refresh = Promise.resolve().then(async () => {
      const data = await load();
      if (identity !== authRevision || revision !== revisions[rule.group] || inflight.get(key) !== refresh) return;
      if (cacheableCatalog(path, data)) write(key, { data, expiresAt: Date.now() + rule.ttl });
    }).finally(() => { if (inflight.get(key) === refresh) inflight.delete(key); });
    inflight.set(key, refresh);
    void refresh.catch(() => undefined); // 后台刷新失败静默：旧值仍然可用
  }
  if (usableCandidate) return structuredClone(usableCandidate.data) as T;
  // 彻底没有条目：清掉可能存在的损坏残留，冷拉。
  memory.delete(key);
  try { localStorage.removeItem(key); } catch { /* 同上。 */ }
  const current = inflight.get(key);
  if (current) return structuredClone(await current) as T;
  const revision = revisions[rule.group];
  const identity = authRevision;
  let pending!: Promise<T>;
  pending = (async () => {
    const data = await load();
    if (identity !== authRevision) throw new DOMException("账号已变更，请重新加载", "AbortError");
    // 编辑/手动刷新期间收到的旧请求，既不能覆盖缓存，也不能覆盖新页面状态。
    if (revision !== revisions[rule.group] || inflight.get(key) !== pending) {
      throw new DOMException("数据已更新，请重新加载", "AbortError");
    }
    if (cacheableCatalog(path, data)) write(key, { data, expiresAt: Date.now() + rule.ttl });
    return data;
  })();
  inflight.set(key, pending);
  try { return structuredClone(await pending); }
  finally { if (inflight.get(key) === pending) inflight.delete(key); }
}

if (typeof window !== "undefined") {
  if (channel) channel.onmessage = ({ data }) => {
    if (data?.group === "all") invalidateMemory();
    else if (data?.group === "catalog" || data?.group === "hotboard") invalidateMemory(data.group);
  };
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === "skoob.auth.token" || event.key === "skoob.auth.userId") {
      resetApiCacheIdentity();
    } else if (event.key.startsWith(PREFIX)) {
      // 其他标签页写入/失效后，下次从共享 L2 读取；不能再把旧 L1 写回去。
      memory.delete(event.key);
      if (event.newValue === null) inflight.delete(event.key);
    }
  });
}
