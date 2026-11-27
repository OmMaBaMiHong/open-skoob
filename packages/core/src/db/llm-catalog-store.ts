/**
 * 模型提供商与模型路由用途 —— 从硬编码搬进库。
 *
 * ── 原来的代价 ──
 *
 * 服务商的 baseUrl、温度区间、模型能力卡写死在 service-presets.ts 与
 * providers/legacy-cards.ts；「哪些用途可以单独指定模型」写死在**前端**。
 * 上游加一家服务商、改一个地址、某个模型的上下文窗口从 12.8 万提到 100 万
 * ——都要改代码重新发版。legacy-cards.ts 的文件头记着这类事故：
 * deepseek-v4-flash 真实窗口 100 万却被按 12.8 万拦下，拆一本 1440 章的书
 * 卡死几小时，而那个限制根本不存在。
 *
 * ── 读取一律「库里有就用，没有回落内置」 ──
 *
 * 空表等于「还没配过」，不等于「一家服务商都没有」。这样全新部署不跑种子
 * 脚本也能用；配错了删掉那一行就回到已知可用的状态，不用回滚发版。
 *
 * 这两张表是**平台级**的：「gaotk 的 baseUrl 是什么」对所有人是同一个答案。
 * 用户自己加的端点在 user_model_config.services，那才是按人的。
 */
import { query, queryStrict } from "./pool.js";

/** 模型能力卡。窗口/输出上限决定了能不能塞下一次调用。 */
export interface ProviderModelCard {
  readonly id: string;
  readonly contextWindowTokens?: number;
  readonly maxOutput?: number;
}

export interface LlmProviderRow {
  readonly serviceKey: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly providerFamily: "openai" | "anthropic";
  readonly api: string;
  readonly temperatureMin: number | null;
  readonly temperatureMax: number | null;
  readonly temperatureDefault: number | null;
  readonly temperatureWriting: number | null;
  readonly temperatureHint: string;
  readonly modelsBaseUrl: string;
  readonly models: ReadonlyArray<ProviderModelCard>;
  /** 清单是动态的（聚合站/本地），别拿静态清单去拦用户填的模型。 */
  readonly dynamicModels: boolean;
  readonly imageModels: ReadonlyArray<string>;
  readonly enabled: boolean;
  readonly sortOrder: number;
}

interface RawProvider {
  service_key: string; label: string; base_url: string;
  provider_family: "openai" | "anthropic"; api: string;
  temperature_min: number | null; temperature_max: number | null;
  temperature_default: number | null; temperature_writing: number | null;
  temperature_hint: string; models_base_url: string;
  models: ProviderModelCard[] | null; dynamic_models: boolean;
  image_models: string[] | null; enabled: boolean; sort_order: number;
}

function toProvider(r: RawProvider): LlmProviderRow {
  return {
    serviceKey: r.service_key, label: r.label, baseUrl: r.base_url,
    providerFamily: r.provider_family, api: r.api,
    temperatureMin: r.temperature_min, temperatureMax: r.temperature_max,
    temperatureDefault: r.temperature_default, temperatureWriting: r.temperature_writing,
    temperatureHint: r.temperature_hint, modelsBaseUrl: r.models_base_url,
    models: r.models ?? [], dynamicModels: r.dynamic_models,
    imageModels: r.image_models ?? [], enabled: r.enabled, sortOrder: r.sort_order,
  };
}

const PROVIDER_COLS = `service_key, label, base_url, provider_family, api,
  temperature_min, temperature_max, temperature_default, temperature_writing,
  temperature_hint, models_base_url, models, dynamic_models, image_models,
  enabled, sort_order`;

/** 全部启用的服务商。**空数组表示「库里没配」**，调用方回落内置常量。 */
export async function listLlmProviders(): Promise<ReadonlyArray<LlmProviderRow>> {
  const rows = await query<RawProvider>(
    `SELECT ${PROVIDER_COLS} FROM llm_provider WHERE enabled ORDER BY sort_order, service_key`, [],
  );
  return rows.map(toProvider);
}

/** 单个服务商（含已下线的——存量用户可能还配着它）。 */
export async function readLlmProvider(serviceKey: string): Promise<LlmProviderRow | null> {
  const rows = await query<RawProvider>(
    `SELECT ${PROVIDER_COLS} FROM llm_provider WHERE service_key = $1`, [serviceKey],
  );
  return rows[0] ? toProvider(rows[0]) : null;
}

export async function upsertLlmProvider(input: Partial<LlmProviderRow> & { readonly serviceKey: string }): Promise<void> {
  await queryStrict(
    `INSERT INTO llm_provider (
       service_key, label, base_url, provider_family, api,
       temperature_min, temperature_max, temperature_default, temperature_writing,
       temperature_hint, models_base_url, models, dynamic_models, image_models,
       enabled, sort_order
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14::jsonb,$15,$16)
     ON CONFLICT (service_key) DO UPDATE SET
       label = EXCLUDED.label, base_url = EXCLUDED.base_url,
       provider_family = EXCLUDED.provider_family, api = EXCLUDED.api,
       temperature_min = EXCLUDED.temperature_min, temperature_max = EXCLUDED.temperature_max,
       temperature_default = EXCLUDED.temperature_default,
       temperature_writing = EXCLUDED.temperature_writing,
       temperature_hint = EXCLUDED.temperature_hint,
       models_base_url = EXCLUDED.models_base_url,
       models = EXCLUDED.models, dynamic_models = EXCLUDED.dynamic_models,
       image_models = EXCLUDED.image_models,
       enabled = EXCLUDED.enabled, sort_order = EXCLUDED.sort_order,
       updated_at = now()`,
    [
      input.serviceKey, input.label ?? input.serviceKey, input.baseUrl ?? "",
      input.providerFamily ?? "openai", input.api ?? "openai-completions",
      input.temperatureMin ?? null, input.temperatureMax ?? null,
      input.temperatureDefault ?? null, input.temperatureWriting ?? null,
      input.temperatureHint ?? "", input.modelsBaseUrl ?? "",
      JSON.stringify(input.models ?? []), input.dynamicModels ?? false,
      JSON.stringify(input.imageModels ?? []),
      input.enabled ?? true, input.sortOrder ?? 100,
    ],
  );
}

/* ── 模型路由的用途清单 ── */

export interface RoutePurposeRow {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly needsStrong: boolean;
  readonly sortOrder: number;
}

interface RawPurpose {
  id: string; label: string; description: string;
  needs_strong: boolean; sort_order: number;
}

/**
 * 可以单独指定模型的用途。**空数组表示「库里没配」**，调用方回落内置常量。
 *
 * id 必须与后端 `agentCtxFor("<id>")` 的调用逐字一致——写错不报错，只是那条
 * 路由永远不生效。原来这份清单在前端写死，前端根本无从校验；进库之后两边读
 * 同一份。
 */
export async function listRoutePurposes(): Promise<ReadonlyArray<RoutePurposeRow>> {
  const rows = await query<RawPurpose>(
    `SELECT slug AS id, label, description, needs_strong, sort_order
       FROM llm_route_purpose WHERE enabled ORDER BY sort_order, slug`, [],
  );
  return rows.map((r) => ({
    id: r.id, label: r.label, description: r.description,
    needsStrong: r.needs_strong, sortOrder: r.sort_order,
  }));
}

export async function upsertRoutePurpose(input: {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly needsStrong?: boolean;
  readonly enabled?: boolean;
  readonly sortOrder?: number;
}): Promise<void> {
  await queryStrict(
    `INSERT INTO llm_route_purpose (slug, label, description, needs_strong, enabled, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (slug) DO UPDATE SET
       label = EXCLUDED.label, description = EXCLUDED.description,
       needs_strong = EXCLUDED.needs_strong, enabled = EXCLUDED.enabled,
       sort_order = EXCLUDED.sort_order, updated_at = now()`,
    [
      input.id, input.label, input.description ?? "",
      input.needsStrong ?? false, input.enabled ?? true, input.sortOrder ?? 100,
    ],
  );
}
