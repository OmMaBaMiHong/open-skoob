/**
 * 厂商请求能力表（2026-09-24）：请求侧「怎么关思考、要不要额外参数、结构化调用走哪条传输」
 * 统一在这里按规则查表，不再散在 provider / agent-session 的 if 里。
 *
 * 分工：
 * - 输出侧（思考块、JSON 围栏与修复）由统一出口与 parseModelJson 处理，**不按厂商**，对所有模型生效；
 * - 请求侧只能按厂商——各家关思考的参数写法不同。这张表只做「认识的厂商更快更省」的优化，
 *   不认识的模型不命中任何规则、不发任何额外参数，靠输出侧兜底照样能用。
 *
 * 规则来源：代码内置（下方 BUILTIN_RULES）+ 平台配置追加（platform_config llm.request_capabilities，
 * 后台「模型策略」页可编辑，优先级高于内置）。型号覆盖厂商默认，**逐字段合并**：每个能力字段取
 * 第一条定义了它的命中规则——自定义规则只覆盖它写了的字段，不会把内置的缓存能力等整体挡掉。
 */

export interface CapabilityMatch {
  /** 原厂（zhipu / moonshot / deepseek / minimax），与中转站 service 分开。 */
  readonly vendor?: string;
  /** 服务键（deepseek / minimax / gaotk / custom:xxx …），精确匹配。 */
  readonly service?: string;
  /** 模型名正则（不区分大小写）。 */
  readonly model?: string;
  /** baseUrl 包含的片段。 */
  readonly baseUrlIncludes?: string;
  /** pi-ai compat.thinkingFormat（如 "deepseek"）。 */
  readonly thinkingFormat?: string;
  /**
   * 端点协议类型（endpoint.api："anthropic-messages" / "openai-completions" / "openai-responses" / "google-generative-ai"）。
   *
   * 用于匹配**协议层特性**——比如所有走 anthropic-messages 的端点（不管 baseUrl 是官方还是中转）
   * 都需要发 `cache_control`，而 openai-completions 通常自动缓存不需要额外标记。
   */
  readonly api?: string;
}

export interface RequestCapabilities {
  /** 原厂要求始终思考；低深度仍需要思考与正文共享的输出空间。 */
  readonly thinkingAlwaysOn?: boolean;
  /** 关闭思考时写入请求体的参数；不填 = 这家无法/无需通过参数关思考。 */
  readonly disableThinkingPatch?: Readonly<Record<string, unknown>>;
  /** 开启思考时写入请求体的参数，避免 SDK 或上游默认值反转用户选择。 */
  readonly enableThinkingPatch?: Readonly<Record<string, unknown>>;
  /** 无论思考开关如何都写入请求体的参数（如 MiniMax 的 reasoning_split）。 */
  readonly alwaysPatch?: Readonly<Record<string, unknown>>;
  /** 结构化 JSON 调用改走原生 OpenAI 兼容传输（pi-ai 的 onPayload 注入对该家不可靠时）。 */
  readonly structuredViaNative?: boolean;
  /** 该服务一律走原生 OpenAI 兼容传输。 */
  readonly nativeTransport?: boolean;
  /**
   * 是否支持 Provider 侧 Prompt Caching。支持时传输层自动发缓存标记：
   * - Anthropic: 顶层 cache_control: {type: "ephemeral"}（自动 caching，5min TTL）
   * - OpenAI chat/responses: 顶层 prompt_cache_options: {mode: "implicit", ttl: "30m"}
   * - Google Gemini: 隐式缓存（2.5 系列默认开，零代码）
   *
   * 现按**协议**（endpoint.api）匹配而非厂商——生产走中转站，baseUrl 会被覆盖。
   * 缓存标记通常被不支持的端点 silent-ignore，但个别严格网关会对未知字段 400；
   * 中转站透传情况未线上实测，先用 llm_call_log 的命中率验证，异常再收窄。
   */
  readonly supportsPromptCaching?: boolean;
}

/** Keep one on/off policy for native, Pi and delegated requests. Numeric effort/budgets stay explicit. */
export function resolveThinkingPatch(input: {
  capabilities: RequestCapabilities; api: string; model: string; enabled: boolean;
  reasoning?: boolean; extra?: Readonly<Record<string, unknown>>;
}): Readonly<Record<string, unknown>> | undefined {
  const { capabilities, enabled, api } = input;
  let selected = enabled ? capabilities.enableThinkingPatch : capabilities.disableThinkingPatch;
  const reasoning = input.extra?.reasoning as { effort?: unknown } | undefined;
  const explicitEffort = input.extra?.reasoning_effort ?? reasoning?.effort;
  if (enabled && selected?.reasoning_effort !== undefined && explicitEffort !== undefined) selected = { ...selected, reasoning_effort: explicitEffort };
  if (api === "anthropic-messages") {
    const existing = input.extra?.thinking;
    const explicit = existing && typeof existing === "object" ? existing as Record<string, unknown> : {};
    const on = enabled || capabilities.thinkingAlwaysOn;
    const type = on ? (explicit.type === "enabled" || explicit.type === "adaptive" ? explicit.type : "enabled") : "disabled";
    return { ...selected, thinking: { ...(on ? explicit : {}), type,
      ...(selected?.thinking && typeof selected.thinking === "object" ? selected.thinking : {}),
      ...(enabled && !capabilities.thinkingAlwaysOn && (explicit.type === "enabled" || explicit.type === "adaptive") ? { type: explicit.type } : {}) } };
  }
  return selected ?? (api.endsWith("-responses") && input.reasoning
    ? { thinking: { type: enabled ? "enabled" : "disabled" } } : undefined);
}

export interface CapabilityRule {
  readonly id: string;
  readonly label: string;
  readonly match: CapabilityMatch;
  readonly capabilities: RequestCapabilities;
}

export interface CapabilityInput {
  /** 显式原厂优先；未提供时按已知模型家族与官方 service 识别。 */
  readonly vendor?: string;
  readonly service?: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly thinkingFormat?: unknown;
  /** 端点协议类型（endpoint.api）。用于匹配协议层特性（如 anthropic-messages 需发 cache_control）。 */
  readonly api?: string;
}

const THINKING_OFF = { thinking: { type: "disabled" } } as const;
const THINKING_ON = { thinking: { type: "enabled" } } as const;

const VENDOR_MODELS = [
  { vendor: "deepseek", model: /(?:^|\/)deepseek(?:$|[-_.])/iu },
  { vendor: "moonshot", model: /(?:^|\/)kimi(?:$|[-_.])/iu },
  { vendor: "minimax", model: /(?:^|\/)minimax(?:$|[-_.])/iu },
  { vendor: "zhipu", model: /(?:^|\/)glm(?:$|[-_. ]?\d)/iu },
] as const;
const VENDOR_SERVICE_ALIASES: Readonly<Record<string, string>> = {
  zai: "zhipu", "moonshotai-cn": "moonshot", "moonshotai": "moonshot", "minimax-cn": "minimax",
};

/** 内置规则：只收录经过线上验证的行为（与改造前 provider 中的分支逐条对应）。 */
export const BUILTIN_CAPABILITY_RULES: ReadonlyArray<CapabilityRule> = [
  {
    id: "claude-confirmed-adaptive", label: "Claude 已核实自适应型号：开关不引入数字预算",
    match: { api: "anthropic-messages", model: "(?:^|/)claude-(?:opus-4[.-][678]|sonnet-4[.-]6|opus-5|sonnet-5|haiku-5[.-]5)(?:$|-\\d)" },
    capabilities: { enableThinkingPatch: { thinking: { type: "adaptive" } } },
  },
  {
    id: "minimax-m3-anthropic-thinking", label: "MiniMax M3 Anthropic：显式自适应开启",
    match: { vendor: "minimax", api: "anthropic-messages", model: "(?:^|/)minimax-m3(?:$|[-_])" },
    capabilities: { enableThinkingPatch: { thinking: { type: "adaptive" } } },
  },
  {
    id: "gpt-5.4-thinking", label: "GPT-5.4：显式开启复用 Pi reasoningSummary 的 medium 档位",
    match: { model: "(?:^|/)gpt-5\\.4(?:$|-\\d{4}-\\d{2}-\\d{2}$)" },
    capabilities: { enableThinkingPatch: { reasoning_effort: "medium" }, disableThinkingPatch: { reasoning_effort: "none" } },
  },
  {
    id: "claude-confirmed-always-on", label: "Claude 已核实始终思考型号：关闭选择使用最低强度",
    match: { api: "anthropic-messages", model: "(?:^|/)claude-(?:opus-5[.-]5|fable-5[.-]1)(?:$|-)" },
    capabilities: { thinkingAlwaysOn: true, enableThinkingPatch: { thinking: { type: "adaptive" } },
      disableThinkingPatch: { thinking: { type: "adaptive" }, output_config: { effort: "low" } } },
  },
  {
    id: "claude-sonnet-5.5-low", label: "Sonnet 5.5：关闭选择沿用工具间思考最低强度",
    match: { api: "anthropic-messages", model: "(?:^|/)claude-sonnet-5[.-]5(?:$|-)" },
    capabilities: { thinkingAlwaysOn: true, enableThinkingPatch: { thinking: { type: "adaptive" } },
      disableThinkingPatch: { thinking: { type: "between_tools" }, output_config: { effort: "low" } } },
  },
  {
    id: "deepseek-official",
    label: "DeepSeek 官方通道（V4 默认思考；结构化调用走原生传输，确保 response_format 写入请求体）",
    match: { service: "deepseek" },
    capabilities: { disableThinkingPatch: THINKING_OFF, enableThinkingPatch: THINKING_ON, structuredViaNative: true },
  },
  {
    id: "deepseek-compat",
    label: "声明 thinkingFormat=deepseek 的兼容端点",
    match: { thinkingFormat: "deepseek" },
    capabilities: { disableThinkingPatch: THINKING_OFF, enableThinkingPatch: THINKING_ON, structuredViaNative: true },
  },
  {
    id: "minimax-m3",
    label: "MiniMax M3：思考拆到独立字段，并默认关思考",
    match: { vendor: "minimax", model: "(?:^|/)minimax-m3(?:$|[-_.])" },
    capabilities: { alwaysPatch: { reasoning_split: true, ...THINKING_OFF }, enableThinkingPatch: THINKING_ON, disableThinkingPatch: THINKING_OFF },
  },
  {
    id: "minimax",
    label: "MiniMax M2.x：思考无法关闭，拆到独立字段避免混进正文（不支持 thinking 参数）",
    match: { vendor: "minimax" },
    capabilities: { alwaysPatch: { reasoning_split: true } },
  },
  {
    id: "minimax-official-transport",
    label: "MiniMax 官方通道：走原生 OpenAI 兼容传输",
    match: { service: "minimax" },
    capabilities: { nativeTransport: true },
  },
  {
    id: "kkaiapi",
    label: "kkaiapi：走原生 OpenAI 兼容传输",
    match: { service: "kkaiapi" },
    capabilities: { nativeTransport: true },
  },
  {
    id: "deepseek-family",
    label: "经中转站的 DeepSeek 家族（按模型名识别，如 deepseek-flash）",
    match: { vendor: "deepseek" },
    capabilities: { disableThinkingPatch: THINKING_OFF, enableThinkingPatch: THINKING_ON },
  },
  {
    // kimi-k3 官方不支持关闭思考（2026-10-09 文档核实）：reasoning_effort 仅 low/high/max、
    // 默认 max。low 是它的"关"——线上用户 381 直连 Moonshot 时草稿吃光 max_tokens 致
    // 正文 0 字符（llm_call_log usage 恒 3500）。按模型名匹配，直连/中转都生效；
    // 用户在 Composer 显式开思考时本补丁让位（K3 回默认 max）。
    id: "kimi-k3-thinking-off",
    label: "Kimi K3：思考无法关闭，reasoning_effort=low 作最低深度替代",
    match: { vendor: "moonshot", model: "(?:^|/)kimi-k3" },
    capabilities: { thinkingAlwaysOn: true, disableThinkingPatch: { reasoning_effort: "low" } },
  },
  {
    // GLM 5.3 全系列始终思考；覆盖 SDK 自动关闭思考与不支持的 medium 深度。
    id: "zhipu-glm-5.3-thinking-low",
    label: "智谱 GLM 5.3 系列：始终思考，关闭时使用最低深度",
    match: { vendor: "zhipu", model: "(?:^|/)glm[-_. ]?5\\.3(?:$|[-_. :])" },
    capabilities: { thinkingAlwaysOn: true, alwaysPatch: { thinking: { type: "enabled" }, reasoning_effort: "max" }, disableThinkingPatch: { reasoning_effort: "low" } },
  },
  {
    // GLM 5.3 由上面的型号规则覆盖；其余既有思考款沿用原厂默认参数。
    // 只给已知旧型号关思考，不把旧参数套到尚未验证的新型号。
    id: "zhipu-glm-thinking-off",
    label: "智谱 GLM 4.5 / 5.0–5.2：默认思考，请求可关",
    match: { vendor: "zhipu", model: "(?:^|/)glm[-_. ]?(?:4\\.5|5(?:\\.[012])?)(?:$|[-_ :])" },
    capabilities: { disableThinkingPatch: THINKING_OFF },
  },
  // —— Prompt Caching 规则：按协议匹配（不是按 baseUrl，生产走中转站时 baseUrl 会被覆盖） ——
  // 审计文档 §8 警告：按 baseUrl 匹配在中转站下根本不命中，必须按 endpoint.api 协议匹配。
  // 注意：这两条是协议级规则，中转站对标记字段的透传/兼容性尚未线上实测——llm_call_log
  // 的 cache_read 读取端上线后用命中率验证；若个别网关因未知字段 400，再收窄到按 service 匹配。
  {
    id: "anthropic-cache",
    label: "Anthropic Messages 协议：自动前缀缓存需顶层 cache_control: ephemeral（5min TTL）",
    match: { api: "anthropic-messages" },
    capabilities: { supportsPromptCaching: true },
  },
  {
    // prompt_cache_options 官方仅承诺 gpt-5.6+；更早模型遇严格网关可能对未知字段 400（且不重试），
    // 所以只匹配 5.6 及以后（含 openrouter 的 "openai/gpt-5.6" 前缀写法）。
    id: "openai-responses-cache",
    label: "OpenAI Responses 协议（gpt-5.6+）：prompt_cache_options implicit（30min TTL）",
    match: { api: "openai-responses", model: "(?:^|/)gpt-5\\.(?:[6-9]|[1-9]\\d)(?:$|[-_.:])" },
    capabilities: { supportsPromptCaching: true },
  },
  // openai-completions 协议：DeepSeek/Moonshot/Zhipu 等 29 个端点**自动前缀缓存**，无需额外标记。
  // google-generative-ai：隐式缓存默认开，零代码注入。
];

let customRules: ReadonlyArray<CapabilityRule> = [];

/** 平台配置追加的规则（后台编辑），优先于内置规则。非法条目在解析时已被丢弃。 */
export function setCustomCapabilityRules(rules: ReadonlyArray<CapabilityRule>): void {
  customRules = rules;
}

export function customCapabilityRules(): ReadonlyArray<CapabilityRule> {
  return customRules;
}

function matches(rule: CapabilityMatch, input: CapabilityInput): boolean {
  if (rule.vendor !== undefined && rule.vendor !== input.vendor) return false;
  if (rule.service !== undefined && rule.service !== input.service) return false;
  if (rule.thinkingFormat !== undefined && rule.thinkingFormat !== input.thinkingFormat) return false;
  if (rule.api !== undefined && rule.api !== input.api) return false;
  if (rule.baseUrlIncludes !== undefined && !(input.baseUrl ?? "").includes(rule.baseUrlIncludes)) return false;
  if (rule.model !== undefined) {
    try { if (!new RegExp(rule.model, "iu").test(input.model)) return false; }
    catch { return false; }
  }
  return rule.vendor !== undefined || rule.service !== undefined || rule.model !== undefined || rule.baseUrlIncludes !== undefined || rule.thinkingFormat !== undefined || rule.api !== undefined;
}

/**
 * 查表：自定义在前、内置在后；各层型号规则 > 通道/协议规则 > 厂商默认，同级保持配置顺序。
 * 逐字段合并，每个字段取第一条定义它的规则。
 * 都不命中返回空能力（不发任何额外参数）。ruleId = 第一条命中规则，ruleIds = 全部贡献过字段的规则。
 */
export function resolveRequestCapabilities(input: CapabilityInput): {
  readonly ruleId?: string;
  readonly ruleIds?: ReadonlyArray<string>;
  readonly capabilities: RequestCapabilities;
} {
  const vendor = input.vendor ?? VENDOR_MODELS.find(candidate => candidate.model.test(input.model))?.vendor
    ?? VENDOR_SERVICE_ALIASES[input.service ?? ""] ?? VENDOR_MODELS.find(candidate => candidate.vendor === input.service)?.vendor;
  const scoped = { ...input, vendor };
  const priority = (rule: CapabilityRule) => rule.match.vendor ? rule.match.model ? 2 : 0 : 1;
  const hits = [customRules, BUILTIN_CAPABILITY_RULES].flatMap(rules => rules
    .filter(candidate => matches(candidate.match, scoped)).sort((a, b) => priority(b) - priority(a)));
  if (!hits.length) return { capabilities: {} };
  const merged: Record<string, unknown> = {};
  const contributors = new Set<string>();
  for (const rule of hits) {
    for (const [key, value] of Object.entries(rule.capabilities)) {
      if (value === undefined || key in merged) continue;
      merged[key] = value;
      contributors.add(rule.id);
    }
  }
  return { ruleId: hits[0]!.id, ruleIds: [...contributors], capabilities: merged as RequestCapabilities };
}

/** 解析平台配置里的规则 JSON；非法条目丢弃并返回原因，不让一条坏规则拖垮全部。 */
export function parseCapabilityRules(raw: unknown): { readonly rules: CapabilityRule[]; readonly errors: string[] } {
  const rules: CapabilityRule[] = [];
  const errors: string[] = [];
  if (!Array.isArray(raw)) return { rules, errors: raw === undefined || raw === null ? [] : ["规则必须是数组"] };
  raw.forEach((entry, index) => {
    const record = entry as Partial<CapabilityRule> | null;
    const at = `第 ${index + 1} 条`;
    if (!record || typeof record !== "object") { errors.push(`${at}不是对象`); return; }
    if (typeof record.id !== "string" || !record.id.trim()) { errors.push(`${at}缺少 id`); return; }
    const match = record.match as CapabilityMatch | undefined;
    if (!match || typeof match !== "object" || !["vendor", "service", "model", "baseUrlIncludes", "thinkingFormat", "api"].some(key => typeof (match as Record<string, unknown>)[key] === "string")) {
      errors.push(`${at}（${record.id}）match 至少要有 vendor/service/model/baseUrlIncludes/thinkingFormat/api 之一`); return;
    }
    if (match.vendor !== undefined && (typeof match.vendor !== "string" || !match.vendor.trim())) {
      errors.push(`${at}（${record.id}）vendor 必须是非空厂商标识`); return;
    }
    if (typeof match.model === "string") {
      try { new RegExp(match.model, "iu"); } catch { errors.push(`${at}（${record.id}）model 不是合法正则`); return; }
    }
    const caps = (record.capabilities ?? {}) as RequestCapabilities;
    const objectOrUndefined = (value: unknown) => value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value));
    if (!objectOrUndefined(caps.disableThinkingPatch) || !objectOrUndefined(caps.enableThinkingPatch) || !objectOrUndefined(caps.alwaysPatch)) {
      errors.push(`${at}（${record.id}）disableThinkingPatch / enableThinkingPatch / alwaysPatch 必须是对象`); return;
    }
    if (caps.thinkingAlwaysOn !== undefined && typeof caps.thinkingAlwaysOn !== "boolean") {
      errors.push(`${at}（${record.id}）thinkingAlwaysOn 必须是布尔值`); return;
    }
    rules.push({
      id: record.id.trim(),
      label: typeof record.label === "string" ? record.label : record.id.trim(),
      match: Object.fromEntries(Object.entries(match).filter(([, value]) => typeof value === "string")) as CapabilityMatch,
      capabilities: {
        ...(caps.thinkingAlwaysOn !== undefined ? { thinkingAlwaysOn: caps.thinkingAlwaysOn } : {}),
        ...(caps.disableThinkingPatch ? { disableThinkingPatch: caps.disableThinkingPatch } : {}),
        ...(caps.enableThinkingPatch ? { enableThinkingPatch: caps.enableThinkingPatch } : {}),
        ...(caps.alwaysPatch ? { alwaysPatch: caps.alwaysPatch } : {}),
        ...(caps.structuredViaNative === true ? { structuredViaNative: true } : {}),
        ...(caps.nativeTransport === true ? { nativeTransport: true } : {}),
      },
    });
  });
  return { rules, errors };
}
