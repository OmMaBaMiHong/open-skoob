import { Hono } from "hono";
import {
  resolveServiceBaseUrl, resolveServiceModelsBaseUrl, resolveUserApiKey, resolveUserModels, resolveUserServiceBaseUrl,
  type ProductionVideoModel, type ProductionVideoModelCatalog,
} from "@skoob/core";
import { isRentalVideoService } from "@skoob/core/llm/rental-video-service";
import { currentIdentity } from "./auth-context.js";
import { ApiError } from "./errors.js";
import { localH3Catalog } from "./production-h3-candidate.js";

/** Known relay video protocols; catalog metadata only, generation stays with the configured service. */
const GROK_VIDEO_MODELS = new Set(["grok-imagine-video", "grok-imagine-video-1.5"]);
const GROK_VIDEO_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2"] as const;
function grokVideoModel(id: string): ProductionVideoModel | null {
  if (!GROK_VIDEO_MODELS.has(id)) return null;
  return {
    id, label: id, protocol: "grok-video", supportsReferenceImage: true,
    durationRange: { min: 1, max: 15 },
    resolutions: id === "grok-imagine-video-1.5" ? ["480p", "720p", "1080p"] : ["480p", "720p"],
    referenceAspectRatio: "source_image", generationModes: ["text", "reference"], aspectRatios: GROK_VIDEO_ASPECT_RATIOS,
    note: `角色参考图走 reference_images，支持多角色同场与对白；首帧图片走 image，比例沿用原图。声音随视频模型生成。${id === "grok-imagine-video" ? "视频编辑使用MP4原视频，时长不超过8.7秒，输出沿源规格、最高720p。" : ""}`,
    ...(id === "grok-imagine-video" ? {videoInput:{kind:"edit" as const,maxSourceDurationSeconds:8.7,inheritsSourceSpecs:true,requiresPublicUrl:false}} : {}),
  };
}

const AGNES_VIDEO_MODELS = new Set(["agnes-video-2.5", "agnes-video-2.5-flash"]);
const AGNES_VIDEO_ASPECT_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
function agnesVideoModel(id: string): ProductionVideoModel | null {
  if (!AGNES_VIDEO_MODELS.has(id)) return null;
  return {
    id, label: id, protocol: "agnes-video", supportsReferenceImage: true,
    durationRange: { min: 4, max: 12 },
    resolutions: id === "agnes-video-2.5-flash" ? ["720P"] : ["720P", "1080P", "1K", "2K"],
    referenceAspectRatio: "requested", generationModes: ["text", "reference", "keyframe"], aspectRatios: AGNES_VIDEO_ASPECT_RATIOS,
    note: `支持文生、角色参考和单首帧；${id === "agnes-video-2.5-flash" ? "Flash最多5" : "普通版最多8"}张角色参考图。参考原件使用同一私有桶的限时签名地址，需要配置供应商可读取的S3公网入口；声音随视频模型生成。`,
    ...(id === "agnes-video-2.5" ? {videoInput:{kind:"reference" as const,maxSourceDurationSeconds:12,inheritsSourceSpecs:false,requiresPublicUrl:true}} : {}),
  };
}

const METASO_VIDEO_MODELS = new Set(["MiniMax-H3"]);
const METASO_VIDEO_ASPECT_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
function isMetasoVideoService(baseUrl: string): boolean {
  try { const url = new URL(baseUrl); return url.protocol === "https:" && url.hostname === "metaso.cn" && /^\/api\/minimax(?:\/v2)?\/?$/u.test(url.pathname); }
  catch { return false; }
}
function metasoVideoModel(id: string): ProductionVideoModel | null {
  if (!METASO_VIDEO_MODELS.has(id)) return null;
  return {
    id, label: "MiniMax-H3", protocol: "metaso-minimax-video", supportsReferenceImage: true,
    durationRange: { min: 4, max: 30 }, resolutions: ["480p", "768P", "1080p", "2K"],
    resolutionDurationRanges: { "2K": {min:4,max:15} },
    referenceAspectRatio: "requested", generationModes: ["text", "reference", "keyframe"], aspectRatios: METASO_VIDEO_ASPECT_RATIOS,
    videoInput:{kind:"reference",maxSourceDurationSeconds:15,inheritsSourceSpecs:false,requiresPublicUrl:false},
    note: "秘塔原生V2：文生视频、最多9张角色参考图及首帧；声音随视频原生生成。角色原图以data URI发送，无需公网S3。2K为4—15秒，其余规格为4—30秒；默认标准通道，并关闭额外收费的Context IR提示词改写；使用项目已编译的完整分镜与对白。",
  };
}

/** Read-only catalog probe of the selected service; never submits a generation. */
export async function productionVideoCatalog(service: string): Promise<ProductionVideoModelCatalog> {
  const models = await resolveUserModels();
  const selected = models?.services.find(entry => entry.service === service || service === `custom:${entry.name}`)?.baseUrl;
  const configured = selected?.trim() || await resolveUserServiceBaseUrl(service) || resolveServiceModelsBaseUrl(service);
  const baseUrl = resolveServiceBaseUrl(service, configured).replace(/\/+$/u, "");
  if (!baseUrl) throw new ApiError(400, "VIDEO_SERVICE_BASE_URL_MISSING", "所选服务缺少媒体接口地址。");
  if (isMetasoVideoService(baseUrl)) return {service,models:[metasoVideoModel("MiniMax-H3")!],unsupportedModels:[],
    message:"秘塔原生V2使用已接入的MiniMax-H3目录，未伪造/models接口；账号可用性与扣费以实际任务回执为准。"};
  const apiKey = await resolveUserApiKey(service);
  if (!apiKey) throw new ApiError(400, "VIDEO_SERVICE_KEY_MISSING", "所选服务尚未保存当前用户的 API 凭据。");
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error" });
  } catch {
    throw new ApiError(502, "VIDEO_CATALOG_UNREACHABLE", "视频中转站暂时无法连接，请稍后重试。");
  }
  if (!response.ok) throw new ApiError(502, "VIDEO_CATALOG_HTTP_ERROR", `视频中转站返回 HTTP ${response.status}。`);
  const value = await response.json() as { data?: Array<{ id?: unknown; name?: unknown }>; models?: Array<{ id?: unknown; name?: unknown }> };
  const rows = value.data ?? value.models;
  if (!Array.isArray(rows)) throw new ApiError(502, "VIDEO_CATALOG_INVALID", "中转站未返回可识别的模型目录。");
  const ids = [...new Set(rows.flatMap(row => typeof row.id === "string" ? [row.id] : typeof row.name === "string" ? [row.name] : []))];
  const known = ids.flatMap(id => {const model=agnesVideoModel(id) ?? grokVideoModel(id);return model ? [model] : [];});
  return { service, models: known, unsupportedModels: ids.filter(id => !GROK_VIDEO_MODELS.has(id)&&!AGNES_VIDEO_MODELS.has(id)),
    ...(known.length ? { message: "目录来自当前所选服务与账号；各模型支持的模式、规格分别显示，真实可用性以提交回执和视频原件为准。" }
      : { message: "当前账号的中转站目录没有已接入协议的视频模型，未自动替换账号或模型。" }) };
}

export function registerProductionVideoCatalogRoutes(parent: Hono): void {
  const app = new Hono();
  app.get("/api/v1/productions/media-models", async c => {
    const identity = currentIdentity();
    if (!identity.loggedIn || !identity.userId) throw new ApiError(401, "LOGIN_REQUIRED", "请先登录。");
    const service = c.req.query("service")?.trim() || "gaotk";
    return c.json(isRentalVideoService(service) ? await localH3Catalog(identity.userId, service) : await productionVideoCatalog(service));
  });
  parent.route("/", app);
}