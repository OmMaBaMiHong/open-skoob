/**
 * gateway-sync —— 登录对账：中转站是钥匙的唯一源头，官网库是镜像。
 *
 * 每次登录成功（OAuth 回调拿到新令牌后）跑一次对账：
 *   1. 调中转站「他的 Key 列表」（生效中的）；
 *   2. 选出该用的一把——优先保留他已选中的那把（upstream_id 对得上），
 *      否则取列表第一把生效的——整体替换本地唯一生效行；
 *   3. 中转站一把生效的都没有 → 吊销本地行（他删了钥匙，本地残影必须清掉，
 *      否则引导窗永远以为"已接入"，什么都调不了还不弹）。
 *
 * Key 列表带服务端缓存（TTL 5 分钟）：登录对账强制刷新；进程重启自然清空。
 * 前端只读 GET /api/v1/account/access-gate 的汇总结果，不保存、不判断。
 */
import {
  listUserCredentials, putUserCredential, revokeUserCredential, readUserModelConfig,
} from "@skoob/core/db";
import { clearUserModelListCache } from "./llm/model-resolver.js";
import { listGatewayKeys, type GatewayAuth } from "./sub2api-keys.js";

export interface GateKeySummary {
  readonly id: string;
  readonly name: string;
  readonly last4: string;
  readonly status: string;
}

export interface GateSummary {
  readonly loggedIn: boolean;
  readonly hasKey: boolean;
  readonly keys: ReadonlyArray<GateKeySummary>;
  readonly defaultModel: string | null;
}

interface GatewayAuthDeps extends GatewayAuth {
  readonly userId: string;
  /** 一把钥匙能用的模型 id（测试注入）；默认问中转站 /v1/models。 */
  readonly modelsOf?: (apiKey: string) => Promise<ReadonlyArray<string>>;
}

const RELAY_LLM_BASE = "https://lai.gaotk.com/v1";

async function relayModels(apiKey: string): Promise<ReadonlyArray<string>> {
  const res = await fetch(`${process.env.SKOOB_GAOTK_LLM_BASE?.trim() || RELAY_LLM_BASE}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error", signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) return [];
  const json = await res.json().catch(() => ({})) as { data?: Array<{ id?: unknown }> };
  return (json.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
}

/** 按列表顺序取第一把能用这个模型的钥匙；查询失败当作不支持。 */
async function firstSupporting<K extends { apiKey: string }>(keys: readonly K[], model: string, modelsOf = relayModels): Promise<K | undefined> {
  const support = await Promise.all(keys.map((k) => modelsOf(k.apiKey).then((ids) => ids.includes(model), () => false)));
  return keys.find((_, i) => support[i]);
}

/* ── Key 列表缓存：登录对账强制刷新；TTL 5 分钟；进程重启自然清空 ── */
const LIST_TTL_MS = 5 * 60 * 1000;
const listCache = new Map<string, { keys: ReadonlyArray<GateKeySummary>; at: number }>();

async function fetchKeyList(deps: GatewayAuthDeps, force: boolean): Promise<ReadonlyArray<GateKeySummary>> {
  const cached = listCache.get(deps.userId);
  if (!force && cached && Date.now() - cached.at < LIST_TTL_MS) return cached.keys;
  const keys = await listGatewayKeys({
    sub2apiUrl: deps.sub2apiUrl, accessToken: deps.accessToken,
  });
  const summary = keys.map((k) => ({ id: k.id, name: k.name, last4: k.apiKey.slice(-4), status: k.status }));
  listCache.set(deps.userId, { keys: summary, at: Date.now() });
  return summary;
}

/**
 * 登录对账。选钥匙的优先级：保留他已选中的 > 列表里第一把生效的。
 * 对账只替换/吊销本地唯一生效行，**不碰他手填的外部钥匙**——那类记录
 * 没有 upstream_id 对应关系，动它就是误伤。
 */
export async function syncGatewayKeys(deps: GatewayAuthDeps): Promise<GateSummary> {
  const keys = await listGatewayKeys({
    sub2apiUrl: deps.sub2apiUrl, accessToken: deps.accessToken,
  });
  const summary = keys.map((k) => ({ id: k.id, name: k.name, last4: k.apiKey.slice(-4), status: k.status }));
  listCache.set(deps.userId, { keys: summary, at: Date.now() });

  const existing = (await listUserCredentials(deps.userId)).find((c) => c.serviceKey === "gaotk");
  const keep = existing?.upstreamId ? keys.find((k) => k.id === existing.upstreamId) : undefined;
  const cfg = await readUserModelConfig(deps.userId);
  const active = keys.filter((k) => k.status === "active");
  // 没选过钥匙时，挑能用他默认模型的那把：钥匙分属不同分组，第一把未必有这个模型
  // （实测：第一把是免费分组，选的却是 Gemini，一调就 model_not_found）。
  const next = keep ?? (cfg.defaultModel ? await firstSupporting(active, cfg.defaultModel, deps.modelsOf) : undefined) ?? active[0];

  if (next) {
    await putUserCredential({
      userId: deps.userId, serviceKey: "gaotk", apiKey: next.apiKey,
      label: next.name, source: "platform", upstreamId: next.id,
      issuedByUs: false, expiresAt: next.expiresAt,
    });
  } else {
    // 中转站一把生效的都没有：吊销本地行——他删了钥匙，本地不能再算"已接入"
    await revokeUserCredential(deps.userId, "gaotk");
  }
  if (!existing || existing.upstreamId !== next?.id) {
    clearUserModelListCache(deps.userId, "gaotk");
  }

  return {
    loggedIn: true, hasKey: Boolean(next), keys: summary,
    defaultModel: cfg.defaultModel || null,
  };
}

/**
 * 只读汇总（引导窗用）：查库 + 服务端缓存，不主动对账。
 * 对账只发生在登录那一刻；使用途中的变化等下次登录纠正。
 */
export async function readGateSummary(deps: GatewayAuthDeps, refresh = false): Promise<GateSummary> {
  const existing = (await listUserCredentials(deps.userId)).find((c) => c.serviceKey === "gaotk");
  const cfg = await readUserModelConfig(deps.userId);
  const keys = existing && !refresh ? [] : await fetchKeyList(deps, refresh);
  return {
    loggedIn: true, hasKey: Boolean(existing), keys,
    defaultModel: cfg.defaultModel || null,
  };
}
