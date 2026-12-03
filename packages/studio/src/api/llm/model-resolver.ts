import { isRentalVideoService, type RentalVideoPaths } from "@skoob/core/llm/rental-video-service";
import { createLLMClient, chatCompletion } from "@skoob/core";
import { runAsUser } from "../auth-context.js";
import { platformOwnerId } from "../platform-identity.js";

/**
 * 模型调度器（治理 P2-1/P2-2 统一组件）：全库「按谁的身份、用哪套配置建 LLM 客户端」
 * 的唯一入口。身份两档——owner=平台属主（后台任务没有请求身份，不挂属主就只能拿到
 * 占位配置 example.invalid）；current=当前请求身份（谁触发谁付费）。
 * 严禁再复制 `runAsUser(属主)→loadProjectConfig→resolveUserModels→createLLMClient` 骨架。
 */
export interface ResolvedCallerLLM {
  readonly service: string;
  readonly model: string;
  readonly client: ReturnType<typeof createLLMClient>;
  /** complete() 每次调用的 usage 都会 push 进这里；调用方持有引用做成本记账。 */
  readonly usages: unknown[];
  complete(system: string, user: string): Promise<string>;
}

export interface ResolveCallerLLMOptions {
  projectRoot: string;
  /** "owner"=平台属主（默认，后台任务）；"current"=当前请求身份。 */
  identity?: "owner" | "current";
  /** true=resolveUserModels 失败直接抛（在线交互）；默认容忍回落到项目配置。 */
  selectionRequired?: boolean;
  /** true=全链路容忍（项目配置读失败/模型未配→返回 null，Key 读失败当缺省）；
   *  仅供「没配就退回让调用方提示」的查询型场景（resolveCurrentUserLLM）。createLLMClient 的错误仍照常抛。 */
  tolerant?: boolean;
  signal?: AbortSignal;
  /** 模型/Key 缺失时的业务报错文案（按调用面定制提示）。 */
  missingConfigMessage?: string;
  /** 解析失败诊断（后台任务排障）。 */
  onDiagnose?: (info: { owner?: string; selectionService: string | null; service: string; model: string; hasApiKey: boolean }) => void;
}

export async function resolveCallerLLM(options: ResolveCallerLLMOptions & { tolerant?: false }): Promise<ResolvedCallerLLM>;
export async function resolveCallerLLM(options: ResolveCallerLLMOptions & { tolerant: true }): Promise<ResolvedCallerLLM | null>;
export async function resolveCallerLLM(options: ResolveCallerLLMOptions & { tolerant?: boolean }): Promise<ResolvedCallerLLM | null> {
  const build = async (owner?: string): Promise<ResolvedCallerLLM | null> => {
    const { loadProjectConfig, resolveUserModels, resolveUserApiKey } = await import("@skoob/core");
    const base = options.tolerant
      ? await loadProjectConfig(options.projectRoot, { consumer: "studio", requireApiKey: false }).catch(() => null)
      : await loadProjectConfig(options.projectRoot, { consumer: "studio", requireApiKey: false });
    if (!base) return null;
    const selection = options.tolerant || !options.selectionRequired
      ? await resolveUserModels().catch(() => null)
      : await resolveUserModels();
    const service = selection?.serviceKey ?? (typeof base.llm.service === "string" ? base.llm.service : "");
    const model = selection?.defaultModel ?? base.llm.model;
    const apiKey = service
      ? (options.tolerant ? await resolveUserApiKey(service).catch(() => undefined) : await resolveUserApiKey(service))
      : undefined;
    if (!service || !model || !apiKey) {
      if (options.tolerant) return null;
      options.onDiagnose?.({ owner, selectionService: selection?.serviceKey ?? null, service: service || "(空)", model: model || "(空)", hasApiKey: Boolean(apiKey) });
      throw new Error(options.missingConfigMessage ?? "平台属主未配置可用的模型服务/Key（设置 → 模型配置）");
    }
    const client = createLLMClient({ ...base.llm, service, model, apiKey });
    const usages: unknown[] = [];
    const deadline = AbortSignal.timeout(240_000);
    return {
      service,
      model,
      client,
      usages,
      complete: async (system: string, user: string) => {
        const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
        const res = await chatCompletion(client, model, [
          { role: "system", content: system },
          { role: "user", content: user },
        ], { temperature: 0.6, responseFormat: { type: "json_object" }, signal });
        usages.push(res.usage);
        return res.content;
      },
    };
  };

  if (options.identity === "current") return build();
  const owner = await platformOwnerId();
  if (!owner) throw new Error("平台还没有任何用户，无法确定属主身份。");
  return runAsUser(owner, () => build(owner));
}

// ─────────────────────────────────────────────────────────────────────────────
// 创作回退梯策略族（治理 P2-2 自 server.ts 物理迁入，字节不变）：
// 严格档=resolveGeneralModel(零回退) / 回退梯=resolveAgentLLM(显式选择→默认→探活→legacy)
// / 用户档=resolveCreationLLM(user_model_config+executionModel ALS)。
// 与上方 resolveCallerLLM 同属模型调度器唯一入口，禁止再在别处构建 LLMConfig。
// ─────────────────────────────────────────────────────────────────────────────
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveServiceModel, listModelsForService, resolveServicePreset, resolveServiceBaseUrl, NOOP_MODEL_ID, type ResolvedModel, type ProjectConfig } from "@skoob/core";
import { readUserModelConfig, GeneralAgentError } from "@skoob/core/db";
import { currentIdentity } from "../auth-context.js";
import { currentUserSecrets } from "../credential-adapter.js";
import { executionModel } from "../execution-model.js";
import { resolveGeneralModel } from "../general-agent/model-selection.js";

export async function loadRawConfig(root: string): Promise<Record<string, unknown>> {
  const configPath = join(root, "skoob.json");
  const raw = await readFile(configPath, "utf-8");
  return JSON.parse(raw) as Record<string, unknown>;
}

/** 模型设置和发现共用当前用户的数据库覆盖；原始文件仅作为平台默认。 */
export async function loadUserModelConfigView(root: string): Promise<Record<string, unknown>> {
  const raw = await loadRawConfig(root);
  const userId = currentIdentity().userId;
  if (!userId) return raw;
  const mine = await readUserModelConfig(userId);
  const llm = (raw.llm ?? {}) as Record<string, unknown>;
  return { ...raw, llm: {
    ...llm,
    service: mine.serviceKey,
    defaultModel: mine.defaultModel,
    // Authenticated users own their configuration. A deleted custom service
    // must not reappear from the server's historical project file.
    services: normalizeServiceConfig(mine.services),
  } };
}

export function isTextChatModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return false;
  // MiniMax H3 is a video-generation model even though its id omits "video".
  if (/(?:^|\/)minimax-h3(?:$|[-_])/u.test(normalized)) return false;
  return !NON_TEXT_MODEL_ID_PARTS.some((part) => normalized.includes(part));
}

export function filterTextChatModels<T extends { readonly id: string }>(models: ReadonlyArray<T>): T[] {
  return models.filter((model) => isTextChatModelId(model.id));
}

export function isCustomServiceId(serviceId: string): boolean {
  return serviceId === "custom" || serviceId.startsWith("custom:");
}

export function serviceConfigKey(entry: ServiceConfigEntry): string {
  return entry.service === "custom" ? `custom:${entry.name ?? "Custom"}` : entry.service;
}

/**
 * 归一化服务条目里的静态模型 id 列表：去空白、去空串、去重，非数组一律返回空数组。
 * 数组/对象两种 services 写法共用，避免两处各写一遍解析。
 */
function normalizeStaticModelIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
  }
  return [...seen];
}

function normalizeServiceEntry(serviceId: string, value: Record<string, unknown>): ServiceConfigEntry {
  if (serviceId.startsWith("custom:")) {
    return {
      service: "custom",
      name: decodeURIComponent(serviceId.slice("custom:".length)),
      ...(typeof value.baseUrl === "string" && value.baseUrl.length > 0 ? { baseUrl: value.baseUrl } : {}),
      ...(typeof value.temperature === "number" ? { temperature: value.temperature } : {}),
      ...(value.apiFormat === "chat" || value.apiFormat === "responses" ? { apiFormat: value.apiFormat } : {}),
      ...(typeof value.stream === "boolean" ? { stream: value.stream } : {}),
      ...(normalizeStaticModelIds(value.models).length > 0 ? { models: normalizeStaticModelIds(value.models) } : {}),
    };
  }

  if (serviceId === "custom") {
    return {
      service: "custom",
      ...(typeof value.name === "string" && value.name.length > 0 ? { name: value.name } : {}),
      ...(typeof value.baseUrl === "string" && value.baseUrl.length > 0 ? { baseUrl: value.baseUrl } : {}),
      ...(typeof value.temperature === "number" ? { temperature: value.temperature } : {}),
      ...(value.apiFormat === "chat" || value.apiFormat === "responses" ? { apiFormat: value.apiFormat } : {}),
      ...(typeof value.stream === "boolean" ? { stream: value.stream } : {}),
      ...(normalizeStaticModelIds(value.models).length > 0 ? { models: normalizeStaticModelIds(value.models) } : {}),
    };
  }

  return {
    service: serviceId,
    ...(typeof value.temperature === "number" ? { temperature: value.temperature } : {}),
    ...(value.apiFormat === "chat" || value.apiFormat === "responses" ? { apiFormat: value.apiFormat } : {}),
    ...(typeof value.stream === "boolean" ? { stream: value.stream } : {}),
  };
}

export function normalizeServiceConfig(raw: unknown): ServiceConfigEntry[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .map((entry) => ({
        service: typeof entry.service === "string" && entry.service.length > 0 ? entry.service : "custom",
        ...(typeof entry.name === "string" && entry.name.length > 0 ? { name: entry.name } : {}),
        ...(typeof entry.service === "string" && isRentalVideoService(entry.service)
          && (entry.kind === "video" || typeof entry.runtimeProfilePath === "string" || typeof entry.sshEndpoint === "string")
          ? { kind: "video" as const, ...(typeof entry.sshEndpoint === "string" ? { sshEndpoint: entry.sshEndpoint } : {}),
              ...(entry.rentalPaths && typeof entry.rentalPaths === "object" ? { rentalPaths: entry.rentalPaths as RentalVideoPaths } : {}) } : {}),
        ...(typeof entry.baseUrl === "string" && entry.baseUrl.length > 0 ? { baseUrl: entry.baseUrl } : {}),
        ...(typeof entry.temperature === "number" ? { temperature: entry.temperature } : {}),
        ...(entry.apiFormat === "chat" || entry.apiFormat === "responses" ? { apiFormat: entry.apiFormat } : {}),
        ...(typeof entry.stream === "boolean" ? { stream: entry.stream } : {}),
        ...(normalizeStaticModelIds(entry.models).length > 0 ? { models: normalizeStaticModelIds(entry.models) } : {}),
      }));
  }

  if (raw && typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([, value]) => value && typeof value === "object")
      .map(([serviceId, value]) => normalizeServiceEntry(serviceId, value as Record<string, unknown>));
  }

  return [];
}

export async function resolveConfiguredServiceBaseUrl(root: string, serviceId: string, inlineBaseUrl?: string): Promise<string | undefined> {
  if (serviceId === "gaotk" && process.env.SKOOB_DEV_DATA_SOURCES === "1") return resolveServiceBaseUrl(serviceId, inlineBaseUrl);
  if (inlineBaseUrl?.trim()) return inlineBaseUrl.trim();

  if (!isCustomServiceId(serviceId)) {
    return resolveServicePreset(serviceId)?.baseUrl;
  }

  try {
    const config = await loadUserModelConfigView(root);
    const services = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services);
    const matched = services.find((entry) => serviceConfigKey(entry) === serviceId);
    return matched?.baseUrl;
  } catch {
    return undefined;
  }
}

export async function resolveConfiguredServiceEntry(root: string, serviceId: string): Promise<ServiceConfigEntry | undefined> {
  try {
    const config = await loadUserModelConfigView(root);
    const services = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services);
    return services.find((entry) => serviceConfigKey(entry) === serviceId);
  } catch {
    return undefined;
  }
}

/**
 * 统一的 LLM client 解析(意图卡主路径 + 七步编排共用):
 * 1) 前端显式选的服务+模型 → 2) 项目默认模型 → 3) secrets 第一个有 key 的服务
 * → 4) 兜底 createLLMClient。每次现查,不缓存 key/模型。
 */
export async function resolveAgentLLM(
  root: string,
  config: ProjectConfig,
  reqService?: string,
  reqModel?: string,
  strictSelection = false,
): Promise<{ model: ResolvedModel["model"]; apiKey: string; client: ReturnType<typeof createLLMClient>; selection: { service: string; model: string } }> {
  if (!strictSelection && !reqService && !reqModel && currentIdentity().userId) {
    // No temporary selection: use the database default, never a project-file
    // fallback or the first available credential.
    return resolveCreationLLM(root, config);
  }
  if (strictSelection || (reqService && reqModel)) {
    if (!reqService || !reqModel) throw new GeneralAgentError("MODEL_SELECTION_MISSING", "创作任务缺少已确认的模型，不能使用默认模型");
    const entry = await resolveConfiguredServiceEntry(root, reqService);
    if (isCustomServiceId(reqService) && !entry) throw new GeneralAgentError("MODEL_SERVICE_REMOVED", "模型服务配置已删除，请在模型设置中重新选择默认服务和模型。");
    return resolveGeneralModel(root, config, { service: reqService, model: reqModel }, entry);
  }
  const client = createLLMClient(config.llm);
  let resolvedModel: ResolvedModel["model"] | undefined;
  let resolvedApiKey: string | undefined;
  let selectedService: string | undefined;

  if (reqService && reqModel) {
    // 1. Frontend explicitly selected a service+model.
    try {
      const configuredEntry = await resolveConfiguredServiceEntry(root, reqService);
      const resolved = await resolveServiceModel(
        reqService,
        reqModel,
        root,
        await resolveConfiguredServiceBaseUrl(root, reqService),
        configuredEntry?.apiFormat,
      );
      resolvedModel = resolved.model;
      resolvedApiKey = resolved.apiKey;
      selectedService = reqService;
    } catch {
      /* fall through */
    }
  }

  if (!resolvedModel) {
    // 2. Try defaultModel from new config format.
    const rawConfig = config.llm as unknown as Record<string, unknown>;
    const defaultModel = rawConfig.defaultModel as string | undefined;
    const servicesArr = normalizeServiceConfig(rawConfig.services);
    // 优先取配置当前选中的服务(llm.service),而不是 services 数组第一个:
    // 第一个通常是 Local LLM(无 key),用它会拿不到 apiKey → 世界观步调用 401/空 key。
    const activeServiceName =
      typeof rawConfig.service === "string" && rawConfig.service ? rawConfig.service : null;
    const activeService = activeServiceName
      ? servicesArr.find((s) => serviceConfigKey(s) === activeServiceName || s.service === activeServiceName)
      : undefined;
    const firstService = activeService ?? servicesArr[0];
    if (firstService?.service && defaultModel && isTextChatModelId(defaultModel)) {
      try {
        const resolved = await resolveServiceModel(
          serviceConfigKey(firstService),
          defaultModel,
          root,
          firstService.baseUrl,
          firstService.apiFormat,
        );
        resolvedModel = resolved.model;
        resolvedApiKey = resolved.apiKey;
        selectedService = serviceConfigKey(firstService);
      } catch { /* fall through */ }
    }
  }

  if (!resolvedModel) {
    // 3. Try first connected service from secrets.
    const secrets = await currentUserSecrets();
    for (const [svcName, svcData] of Object.entries(secrets.services)) {
      if (svcData?.apiKey) {
        try {
          const models = await listModelsForService(svcName, svcData.apiKey);
          const textModels = filterTextChatModels(models);
          if (textModels.length > 0) {
            const configuredEntry = await resolveConfiguredServiceEntry(root, svcName);
            const resolved = await resolveServiceModel(
              svcName,
              textModels[0]!.id,
              root,
              await resolveConfiguredServiceBaseUrl(root, svcName),
              configuredEntry?.apiFormat,
            );
            resolvedModel = resolved.model;
            resolvedApiKey = resolved.apiKey;
            selectedService = svcName;
            break;
          }
        } catch { /* try next */ }
      }
    }
  }

  if (!resolvedModel) {
    // 4. Legacy fallback: use createLLMClient.
    resolvedModel = client._piModel
      ? client._piModel
      : { provider: config.llm.provider ?? "anthropic", modelId: config.llm.model } as never;
    resolvedApiKey = client._apiKey;
    selectedService = config.llm.service;
  }

  // Rebuild client with the resolved model/service so sub-tools use the same one.
  const configuredEntry = reqService ? await resolveConfiguredServiceEntry(root, reqService) : undefined;
  const pipelineClient = (reqService && reqModel && resolvedModel)
    ? createLLMClient({
        ...config.llm,
        service: configuredEntry?.service ?? reqService,
        model: reqModel,
        apiKey: resolvedApiKey ?? "",
        ...(configuredEntry?.apiFormat ? { apiFormat: configuredEntry.apiFormat } : {}),
        ...(configuredEntry?.stream !== undefined ? { stream: configuredEntry.stream } : {}),
        baseUrl: configuredEntry?.baseUrl ?? "",
      } as never)
    : client;
  return { model: resolvedModel!, apiKey: resolvedApiKey ?? "", client: pipelineClient,
    selection: { service: selectedService ?? config.llm.service, model: "id" in resolvedModel! ? resolvedModel!.id : config.llm.model } };
}

export async function resolveCreationLLM(root: string, config: ProjectConfig) {
  const userId = currentIdentity().userId;
  const mine = userId ? await readUserModelConfig(userId) : null;
  const selection = executionModel(userId);
  const service = selection?.service ?? (userId ? mine?.serviceKey : config.llm.service);
  const model = selection?.model ?? (userId ? mine?.defaultModel : config.llm.model);
  /*
   * 没配模型按身份分话术，绝不放 noop 占位往下流（requireApiKey=false 的
   * 配置探测会给没配模型的身份填 service=custom / model=noop-model 占位，
   * 流到严格校验会被误报成"模型服务配置已删除"）：
   *   未登录         → 401 LOGIN_REQUIRED，前端全局回调直接切登录页
   *   已登录没选默认 → 提示去模型设置保存
   */
  const notConfigured = !service || !model || model === NOOP_MODEL_ID;
  if (notConfigured) {
    if (!userId) throw new GeneralAgentError("LOGIN_REQUIRED", "请先登录后再使用。", 401);
    throw new GeneralAgentError("MODEL_SELECTION_MISSING", "请先在模型设置中保存默认服务和模型。");
  }
  return resolveAgentLLM(root, config, service, model, true);
}

const NON_TEXT_MODEL_ID_PARTS = [
  "image",
  "embedding",
  "embed",
  "rerank",
  "tts",
  "speech",
  "audio",
  "moderation",
] as const;

const IMAGE_SERVICE_RE = /(?:生图|绘画|画图|制图|image|flux|midjourney|ideogram|jimeng|seedream|dall[-_]?e)/iu;
const IMAGE_MODEL_RE = /(?:^|[-_/.:])(?:agnes-image|gpt-image|dall[-_]?e|flux|sdxl|stable-diffusion|seedream|kolors|imagen|ideogram|recraft|wanx|cogview|midjourney|mj|jimeng|kling-image|qwen-image|gemini-[^/\s]*image)(?:$|[-_/.:\d])|(?:^image-|[-_]image(?:$|[-_\d]))/iu;
const VIDEO_MODEL_RE = /(?:^|[-_/.:])(?:agnes-video|sora|veo|kling|runway|pika|minimax-h3|hailuo|vidu|wan2|luma|seedance|grok-imagine-video)(?:$|[-_/.:\d])|(?:^video-|[-_]video(?:$|[-_\d]))/iu;

export function isImageGenerationModelId(modelId: string, serviceLabel = "", serviceKey = ""): boolean {
  const normalized = modelId.trim();
  if (!normalized || VIDEO_MODEL_RE.test(normalized)) return false;
  if (/(?:embedding|embed|rerank|tts|speech|audio|moderation)/iu.test(normalized)) return false;
  return IMAGE_MODEL_RE.test(normalized) || IMAGE_SERVICE_RE.test(`${serviceLabel} ${serviceKey}`);
}

export const modelListCache = new Map<string, { models: Array<{ id: string; name: string; maxOutput?: number; contextWindow?: number }>; at: number }>();
export const rawServiceModelCache = new Map<string, { models: Array<{ id: string; name: string }>; at: number; stale?: boolean }>();
export const modelListByService = new Map<string, { models: Array<{ id: string }>; at: number }>();

export function clearUserModelListCache(userId?: string | null, service?: string): void {
  if (!userId) {
    modelListCache.clear();
    rawServiceModelCache.clear();
    modelListByService.clear();
    return;
  }
  const normalizedService = service?.startsWith("cover:") ? service.slice("cover:".length) : service;
  const matchesServiceKey = (key: string): boolean => {
    if (!normalizedService) return key.startsWith(`[${JSON.stringify(userId)},`);
    const exact = JSON.stringify([userId, normalizedService]);
    const coverExact = JSON.stringify([userId, `cover:${normalizedService}`]);
    return key === exact || key === coverExact || key.startsWith(`${exact}::`) || key.startsWith(`${coverExact}::`);
  };
  for (const key of [...modelListCache.keys()]) if (matchesServiceKey(key)) modelListCache.delete(key);
  for (const key of [...rawServiceModelCache.keys()]) if (matchesServiceKey(key)) rawServiceModelCache.delete(key);
  for (const key of [...modelListByService.keys()]) if (matchesServiceKey(key)) modelListByService.delete(key);
}

export interface ServiceConfigEntry {
  service: string;
  name?: string;
  kind?: "video";
  sshEndpoint?: string;
  rentalPaths?: RentalVideoPaths;
  baseUrl?: string;
  temperature?: number;
  apiFormat?: "chat" | "responses";
  stream?: boolean;
  /**
   * skoob.json 里为该服务显式声明的模型 id 列表（静态兜底）。
   * 上游 /models 探测失败时(鉴权/限流/网络不通)，模型菜单靠它列出多个模型，
   * 而不是退化成只剩一个 defaultModel。与 core 的 LLMServiceEntrySchema.models 对应。
   */
  models?: string[];
}
