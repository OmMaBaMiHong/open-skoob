import {
  generateImageFromPrompt, inspectBrainstormCover, composeBrainstormPoster,
  resolveCoverGenerationRequest, resolveCoverProviderPreset, resolveUserApiKey,
  resolveUserModels, resolveUserServiceBaseUrl, resolveServicePreset, type ShortFictionCoverRequest,
} from "@skoob/core";
import { queryStrict, readCoverObject } from "@skoob/core/db";
import { runAsUser } from "./auth-context.js";
import { resolveCoverStyle, type CoverConfig, type CoverStyle } from "./cover-strategies.js";
import {
  configuredCoverArtDirection, createCoverBriefWriter, parseCoverBrief,
  buildBrainstormImagePrompt, buildRestyleImagePrompt, pickRestyleFinish, brainstormCoverSize, generateCheckedCover,
} from "./brainstorm-cover.js";

export interface ConfiguredCoverInput {
  title: string; genre: string; synopsis?: string; prompt?: string;
  styleId?: string; boundStyleId?: string; author?: string;
}

interface CoverReferenceImage { data: Uint8Array; contentType: string; assetTitle: string }

/** 只有实测过 `image` 参考图参数的服务商才带图生图；其余照走纯文生图。 */
const REFERENCE_CAPABLE = /agnes/iu;

/**
 * 图生图参考图：从公开模板封面池（天王模板那批）里随机挑一张。
 * 题材关键词命中就 在命中集里随机，没命中全池随机；参考图是增强不是依赖，
 * 池子空了/读图失败一律返回 null，封面照常走纯文生图。
 */
export async function pickCoverReference(genre: string): Promise<CoverReferenceImage | null> {
  try {
    const rows = await queryStrict<{ cover_key: string; title: string; category: string; tags: string[] }>(
      `SELECT cover_key, title, coalesce(category_slug,'') AS category, tags FROM asset
       WHERE type='book' AND visibility='public' AND review_status='approved'
         AND coalesce(cover_key,'') <> ''`, []);
    if (!rows.length) return null;
    const keywords = genre.split(/[·,，/、\s]+/u).map(word => word.trim()).filter(Boolean);
    const matched = rows.filter(row => {
      const hay = `${row.title} ${row.category} ${(row.tags ?? []).join(" ")}`;
      return keywords.some(keyword => keyword.length > 1 && hay.includes(keyword));
    });
    const pool = matched.length ? matched : rows;
    const picked = pool[Math.floor(Math.random() * pool.length)];
    const image = await readCoverObject(picked.cover_key);
    return image ? { data: image.body, contentType: image.contentType, assetTitle: picked.title } : null;
  } catch {
    return null;
  }
}

export interface CoverConnectionStatus {
  service: string; model: string; credentialsResolved: true;
  probeStatus: "not_probed" | "connected" | "unsupported" | "failed";
  modelListed?: boolean; message: string;
}
export interface CoverConnectionsResult {
  image: CoverConnectionStatus; text: CoverConnectionStatus; message: string;
}
const CONNECTION_LIMIT = "连接成功不证明实际出图或文字生成成功；请通过单张试生成验证模型能力。";
const rawContentType = (extension: string) => extension === "jpg" || extension === "jpeg" ? "image/jpeg" : extension === "webp" ? "image/webp" : "image/png";

function requirePlatformIdentity(config: CoverConfig): void {
  if (!config.platformOwnerId) throw new Error("请配置平台封面服务身份");
  if (!config.platformText.service || !config.platformText.model) throw new Error("请配置平台文字策划服务和模型");
}

/** Local resolution only: neither a model listing nor a paid generation call. */
export async function validatePlatformCoverConnections(root: string, input: CoverConfig): Promise<CoverConnectionsResult> {
  const config = structuredClone(input);
  requirePlatformIdentity(config);
  return runAsUser(config.platformOwnerId, async () => {
    const image = await resolvePlatformCoverRequest(config);
    const text = await createCoverBriefWriter(root, config.platformText);
    return {
      image: { service: config.platformImage.service, model: image.model, credentialsResolved: true, probeStatus: "not_probed", message: "生图凭证与连接配置解析通过，未请求上游服务。" },
      text: { service: config.platformText.service, model: text.model, credentialsResolved: true, probeStatus: "not_probed", message: "文字策划凭证与连接配置解析通过，未请求上游服务。" },
      message: CONNECTION_LIMIT,
    };
  });
}

async function probeModels(connection: { service: string; model: string; baseUrl: string; apiKey: string; api: "images" | "responses" | "gemini" | "anthropic" }): Promise<CoverConnectionStatus> {
  const status: CoverConnectionStatus = { service: connection.service, model: connection.model, credentialsResolved: true, probeStatus: "not_probed", message: "凭证解析通过，未探活。" };
  const headers: Record<string, string> = connection.api === "gemini"
    ? { "x-goog-api-key": connection.apiKey }
    : connection.api === "anthropic"
      ? { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01" }
      : { Authorization: `Bearer ${connection.apiKey}` };
  try {
    const response = await fetch(`${connection.baseUrl.replace(/\/+$/u, "")}/models`, { method: "GET", headers, signal: AbortSignal.timeout(10_000), redirect: "error" });
    if (!response.ok) return { ...status, probeStatus: response.status === 404 || response.status === 405 ? "unsupported" : "failed", message: `模型目录返回 HTTP ${response.status}；未验证生成能力。` };
    const payload = await response.json() as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown }> } | null;
    const listed = Array.isArray(payload?.data) ? payload.data.map(item => item?.id).filter((id): id is string => typeof id === "string")
      : Array.isArray(payload?.models) ? payload.models.map(item => item?.name).filter((id): id is string => typeof id === "string").map(id => id.replace(/^models\//u, "")) : null;
    if (!listed) return { ...status, probeStatus: "unsupported", message: "服务已响应，但返回值不是可识别的模型目录，未完成探活。" };
    const modelListed = listed.includes(connection.api === "gemini" ? connection.model.replace(/^models\//u, "") : connection.model);
    return { ...status, probeStatus: "connected", modelListed, message: modelListed ? "模型目录连接成功，目录包含所选模型；尚未验证生成能力。" : "模型目录连接成功，但未列出所选模型；尚未验证模型可用性。" };
  } catch {
    return { ...status, probeStatus: "failed", message: "模型目录连接失败、超时或返回无效数据；未验证生成能力。" };
  }
}

/** Probe /models only, using each selected connection's authentication protocol. */
export async function probePlatformCoverConnections(root: string, input: CoverConfig): Promise<CoverConnectionsResult> {
  const config = structuredClone(input);
  requirePlatformIdentity(config);
  return runAsUser(config.platformOwnerId, async () => {
    const imageRequest = await resolvePlatformCoverRequest(config);
    await createCoverBriefWriter(root, config.platformText);
    const service = config.platformText.service;
    const selection = await resolveUserModels();
    const preset = resolveServicePreset(service);
    const baseUrl = service.startsWith("custom:")
      ? selection?.services.find(entry => `custom:${entry.name}` === service)?.baseUrl?.trim() || await resolveUserServiceBaseUrl(service)
      : preset?.baseUrl;
    const apiKey = await resolveUserApiKey(service);
    if (!baseUrl || !apiKey) throw new Error("文字策划连接配置已变化，请重新检查");
    const [image, text] = await Promise.all([
      probeModels({ ...imageRequest, service: config.platformImage.service }),
      probeModels({ service, model: config.platformText.model, baseUrl, apiKey, api: service === "google" ? "gemini" : preset?.providerFamily === "anthropic" ? "anthropic" : "responses" }),
    ]);
    return { image, text, message: CONNECTION_LIMIT };
  });
}

/** Resolve only the selected platform connection under the configured owner. */
export async function resolvePlatformCoverRequest(config: CoverConfig): Promise<ShortFictionCoverRequest> {
  const { service, model } = config.platformImage;
  if (!service || !model) throw new Error("请配置平台生图服务和模型");
  const apiKey = await resolveUserApiKey(`cover:${service}`) || await resolveUserApiKey(service);
  if (!apiKey) throw new Error(`平台服务身份未配置 ${service} 的生图密钥`);
  if (service.startsWith("custom:")) {
    const models = await resolveUserModels();
    const baseUrl = models?.services.find(s => `custom:${s.name}` === service)?.baseUrl?.trim() || await resolveUserServiceBaseUrl(service);
    if (!baseUrl) throw new Error(`平台服务身份未配置 ${service} 的连接地址`);
    return { api: "images", baseUrl, endpoint: `${baseUrl.replace(/\/+$/u, "")}/images/generations`, apiKey, model };
  }
  const preset = resolveCoverProviderPreset(service);
  if (!preset) throw new Error(`不支持的平台生图服务：${service}`);
  return { api: preset.api, baseUrl: preset.baseUrl, apiKey, model };
}

export async function generateConfiguredCover(root: string, input: ConfiguredCoverInput, options: {
  config: CoverConfig; platform?: boolean; onStage?: (stage: string) => Promise<void>;
  onRaw?: (raw: { buffer: Buffer; contentType: string; extension: string }, metadata: { style: CoverStyle; reason: string; textModel: string; imageModel: string; brief: unknown; prompt: string; restyle: boolean; referenceTitle: string | null }) => Promise<void>;
}) {
  // Copy before the first await: a caller editing its object cannot alter this task.
  const config = structuredClone(options.config);
  const { style, reason } = resolveCoverStyle(config, input);
  if (!input.title.trim() || !input.genre.trim()) throw new Error("请填写真实书名和题材");
  const run = async () => {
    const request = options.platform ? await resolvePlatformCoverRequest(config) : await resolveCoverGenerationRequest({ root });
    const writer = await createCoverBriefWriter(root, options.platform ? config.platformText : undefined);
    await options.onStage?.("planning");
    const brief = parseCoverBrief(await writer.complete(configuredCoverArtDirection(style), JSON.stringify({ title: input.title, genre: input.genre, synopsis: input.synopsis ?? "", visualNotes: input.prompt ?? "" })));
    await options.onStage?.("generating");
    // 图生图换皮：参考封面在手时，模型照参考排版直书新书名，成品即封面；
    // 没参考（服务商不支持/池子空）退回纯文生图 + 后期排字的老路。
    const reference = REFERENCE_CAPABLE.test(request.model) && request.api === "images"
      ? await pickCoverReference(input.genre)
      : null;
    const prompt = reference
      ? buildRestyleImagePrompt({ title: input.title, author: input.author }, brief, pickRestyleFinish())
      : buildBrainstormImagePrompt({ ...input, cardId: "" }, brief, style);
    const raw = await generateCheckedCover(
      () => generateImageFromPrompt(request, prompt, brainstormCoverSize(request.model), AbortSignal.timeout(180_000), {
        quality: options.platform ? "low" : "high", aspectRatio: "3:4", imageSize: options.platform ? "1K" : "2K",
        ...(reference ? { referenceImage: { data: reference.data, contentType: reference.contentType } } : {}),
      }),
      image => inspectBrainstormCover(image.buffer),
    );
    const image = { ...raw, contentType: rawContentType(raw.extension) };
    await options.onRaw?.(image, { brief, prompt, style, reason, textModel: writer.model, imageModel: request.model, restyle: Boolean(reference), referenceTitle: reference?.assetTitle ?? null });
    if (!reference) {
      await options.onStage?.("composing");
    }
    const poster = reference ? raw.buffer : await composeBrainstormPoster(raw.buffer, input.title, style.typography);
    return { poster, raw: image, brief, prompt, style, reason, textModel: writer.model, imageModel: request.model, restyle: Boolean(reference) };
  };
  if (!options.platform) return run();
  requirePlatformIdentity(config);
  return runAsUser(config.platformOwnerId, run);
}
