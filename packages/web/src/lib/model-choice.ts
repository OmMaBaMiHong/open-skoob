/** 临时模型仅存本窗口内存；用户默认只由数据库持久化。 */
import { readAuth, AUTH_CHANGED_EVENT } from "./auth-storage";

export interface StoredModelChoice {
  readonly service: string;
  readonly serviceLabel: string;
  readonly id: string;
  readonly name: string;
}
const EVENT = "skoob:model-choice";
const IMAGE_EVENT = "skoob:image-model-choice";
export const MODEL_THINKING_EVENT = "skoob:model-thinking-changed";
export const MODEL_CONFIG_CHANGED = "skoob:model-config-changed";
let choice: StoredModelChoice | null = null;
let owner: string | undefined;
let imageChoice: StoredModelChoice | null = null;
let imageOwner: string | undefined;

const IMAGE_SERVICE_RE = /(?:生图|绘画|画图|制图|image|flux|midjourney|ideogram|jimeng|seedream|dall[-_]?e)/iu;
const IMAGE_MODEL_RE = /(?:^|[-_/.:])(?:agnes-image|gpt-image|dall[-_]?e|flux|sdxl|stable-diffusion|seedream|kolors|imagen|ideogram|recraft|wanx|cogview|midjourney|mj|jimeng|kling-image|qwen-image|gemini-[^/\s]*image)(?:$|[-_/.:\d])|(?:^image-|[-_]image(?:$|[-_\d]))/iu;
const VIDEO_MODEL_RE = /(?:^|[-_/.:])(?:agnes-video|sora|veo|kling|runway|pika|minimax-h3|hailuo|vidu|wan2|luma|seedance|grok-imagine-video)(?:$|[-_/.:\d])|(?:^video-|[-_]video(?:$|[-_\d]))/iu;

export function isImageOnlyModel(serviceLabel: string, serviceKey: string, modelId: string, modelName = ""): boolean {
  if (isVideoOnlyModel(modelId, modelName)) return false;
  return IMAGE_SERVICE_RE.test(`${serviceLabel} ${serviceKey}`) || IMAGE_MODEL_RE.test(`${modelId} ${modelName}`);
}

export function isVideoOnlyModel(modelId: string, modelName = ""): boolean {
  return VIDEO_MODEL_RE.test(`${modelId} ${modelName}`);
}

/*
 * 思考模式（2026-10-04）：用户在模型菜单顶部的显式表态，随聊天请求透传。
 * true=开思考，false=明确关思考，null=窗口尚未保存选择（界面默认开启）。
 * 存 localStorage 按用户隔离（刷新与跨窗口保留）；null仅用于兼容尚未保存的窗口；发送时固化界面显示的有效bool，
 * 服务端省略参数的旧请求仍沿用同任务保存值和既有默认。
 */
const THINKING_KEY = "skoob.composer.thinking";
let thinking: boolean | null | undefined; // undefined = 尚未从 storage 读过
let thinkingOwner: string | undefined;

export function readThinkingChoice(): boolean | null {
  const currentOwner = readAuth()?.userId;
  if (thinkingOwner !== currentOwner || thinking === undefined) {
    thinkingOwner = currentOwner;
    try {
      const raw = currentOwner ? localStorage.getItem(`${THINKING_KEY}.${currentOwner}`) : null;
      thinking = raw === "on" ? true : raw === "off" ? false : null;
    } catch { thinking = null; }
  }
  return thinking;
}

export function writeThinkingChoice(value: boolean | null): void {
  const currentOwner = readAuth()?.userId;
  thinkingOwner = currentOwner;
  thinking = value;
  try {
    if (currentOwner) {
      if (value === null) localStorage.removeItem(`${THINKING_KEY}.${currentOwner}`);
      else localStorage.setItem(`${THINKING_KEY}.${currentOwner}`, value ? "on" : "off");
    }
  } catch { /* privacy mode */ }
  window.dispatchEvent(new Event(MODEL_THINKING_EVENT));
}
// 清掉旧版本的跨窗口持久选择，绝不读取它。
function clearLegacyChoice(): void {
  try { localStorage.removeItem("skoob.composer.model-choice"); } catch { /* privacy mode */ }
}
export function readModelChoice(): StoredModelChoice | null {
  clearLegacyChoice();
  const currentOwner = readAuth()?.userId;
  if (owner !== currentOwner) { choice = null; owner = currentOwner; }
  return choice;
}
export function writeModelChoice(value: StoredModelChoice | null): void {
  clearLegacyChoice();
  owner = readAuth()?.userId;
  choice = value;
  window.dispatchEvent(new Event(EVENT));
}
export function subscribeModelChoice(cb: () => void): () => void {
  window.addEventListener(EVENT, cb);
  window.addEventListener(AUTH_CHANGED_EVENT, cb);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener(AUTH_CHANGED_EVENT, cb);
  };
}
export function readImageModelChoice(): StoredModelChoice | null {
  const currentOwner = readAuth()?.userId;
  if (imageOwner !== currentOwner) { imageChoice = null; imageOwner = currentOwner; }
  return imageChoice;
}
export function writeImageModelChoice(value: StoredModelChoice | null): void {
  imageOwner = readAuth()?.userId;
  imageChoice = value;
  window.dispatchEvent(new Event(IMAGE_EVENT));
}
export function subscribeImageModelChoice(cb: () => void): () => void {
  window.addEventListener(IMAGE_EVENT, cb);
  window.addEventListener(AUTH_CHANGED_EVENT, cb);
  return () => {
    window.removeEventListener(IMAGE_EVENT, cb);
    window.removeEventListener(AUTH_CHANGED_EVENT, cb);
  };
}
if (typeof window !== "undefined") window.addEventListener(AUTH_CHANGED_EVENT, () => {
  writeModelChoice(null);
  writeImageModelChoice(null);
  // 登录身份切换：思考表态缓存立即失效，下次读从新身份的 storage 重新加载。
  thinking = undefined;
  thinkingOwner = undefined;
});
// 跨窗口只传递刷新信号，目录和选择由各窗口按当前用户读取。
const configChannel = typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
  ? new BroadcastChannel(MODEL_CONFIG_CHANGED) : null;
if (configChannel) configChannel.onmessage = event => {
  if (event.data?.resetChoice === true) { writeModelChoice(null); writeImageModelChoice(null); }
  dispatchModelConfigChanged(event.data?.refreshedService);
};
function dispatchModelConfigChanged(refreshedService?: string, source?: unknown): void {
  const detail = source !== undefined ? { refreshedService, source } : refreshedService;
  window.dispatchEvent(new CustomEvent(MODEL_CONFIG_CHANGED, { detail }));
}
export function notifyModelConfigChanged(resetChoice = false, refreshedService?: string, source?: unknown): void {
  if (resetChoice) { writeModelChoice(null); writeImageModelChoice(null); }
  dispatchModelConfigChanged(refreshedService, source);
  configChannel?.postMessage({ resetChoice, refreshedService });
}
export function modelChoiceParams(): { model?: string; service?: string } {
  const current = readModelChoice();
  return current ? { model: current.id, service: current.service } : {};
}

/**
 * 聊天/编排请求统一携带：临时模型 + 思考模式。
 * 没碰过拨杆 = 默认开（2026-10-20 裁决：所见即所发，不再有"跟随平台"第三态；
 * 平台配置只管后台流水线调用，不再掺和聊天请求）。
 */
export function chatRequestParams(): { model?: string; service?: string; thinking: boolean } {
  return {
    ...modelChoiceParams(),
    thinking: readThinkingChoice() !== false,
  };
}
