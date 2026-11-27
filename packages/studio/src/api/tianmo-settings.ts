/**
 * 天魔运行配置 —— 平台级 KV（platform_config），代码只放默认值。
 *
 * 运营改配置走 DB、60s 内生效，不用重启（用户裁决 2026-09-09：配置存 DB）。
 * 未写过的键 = 默认值；DB 不可用时也用默认值（采集/消费是后台任务，不能被配置读失败打死）。
 */
import { getPlatformConfig } from "@skoob/core/db";
import { NATIVE_SEARCH_PROVIDERS } from "./native-web/config.js";

export interface TianmoSettings {
  /** 采集间隔（分钟）。默认 120 = 2 小时（用户裁决 2026-09-09）。 */
  readonly collectIntervalMinutes: number;
  /** 脑洞生成总开关。默认开。 */
  readonly brainstormEnabled: boolean;
  /** 脑洞卡每日生成上限（按生成量计）。默认 9。 */
  readonly brainstormDailyCap: number;
  /** Skoob 内嵌原生联网来源；默认 public（免 key 免费聚合，用户裁决 2026-09-28：付费源暂不启用），旧搜索配置留存但不再消费。 */
  readonly searchProvider: string;
  readonly searchProviders?: readonly string[];
  /** 只读取当前原生来源的密钥，切换来源不转发其他服务凭据。 */
  readonly searchApiKey: string;
  /** 脑洞卡插画的质量尾缀（拼在策略插画模板之后），入库可改。 */
  readonly illustrationQuality: string;
  /** 脑洞卡简介的结构配方（书名/标签行/钩子链/符号规范），入库可改。 */
  readonly synopsisRecipe: string;
}

export const TIANMO_SETTINGS_DEFAULTS: TianmoSettings = {
  collectIntervalMinutes: 120,
  brainstormEnabled: true,
  brainstormDailyCap: 9,
  searchProvider: "public",
  searchProviders: NATIVE_SEARCH_PROVIDERS,
  searchApiKey: "",
  illustrationQuality:
    "最终质量要求：电影宣传海报质感，竖版3:4，主角与核心冲突清晰，真实皮肤与衣料、题材一致的场景和道具，"
    + "明确主光与轮廓光，克制配色与前中后景层次。顶部25%为低细节标题安全区，人物面部与核心道具位于中部。"
    + "底图不含文字、水印、标识，书名由后期独立排版；避免塑料皮肤、畸形手指、面部扭曲。",
  synopsisRecipe: [
    "简介是一条钩子链，对标起点/番茄畅销书简介的真实文风，按以下结构写：",
    "1) 第一行标签行：4-6 个【】标签用「+」连接，覆盖题材+金手指+风格，如【全民职业觉醒】+【唯一EX级职业】+【升级流】+【爽文】。",
    "2) 标签行后第一句就是全书最强钩子：一句话交代世界骤变或主角的极端遭遇，禁止铺垫、禁止背景介绍。",
    "3) 用对比或反问造落差：『觉醒战斗职业的人在副本大杀四方，生活职业者只能祈祷找工作好使……』『末法废世，灵气断绝？没关系。』",
    "4) 主角登场：身份+被低估或极端困境，一句话；反转处用「——」引出。",
    "5) 金手指揭晓：用【】系统面板/词条具体化（如【叮！检测到唯一EX级职业：奇迹根源使！】【魔力值：980/∞】），紧跟（）补一行规则说明；必须出现具体数字、等级词或词条名。",
    "6) 爽点收尾：一个具象大场面（觉醒之光撕裂天际、法阵笼罩人界）+ 一句情绪对白（「禁咒？当平A放！」）或复仇清单排比（狱内买凶、医院补刀、全城通缉……你们急着灭口，我急着变强。）。",
    "7) 全文 250-400 字，分行排版；每句必须有新信息；【】+（）+——+……+？！这些符号是排版的一部分必须出现；删掉一切空洞形容词堆砌。",
  ].join("\n"),
};

const KEYS = {
  collectIntervalMinutes: "tianmo.collect_interval_minutes",
  brainstormEnabled: "tianmo.brainstorm_enabled",
  brainstormDailyCap: "tianmo.brainstorm_daily_cap",
  searchProvider: "agent.native_search_provider",
  searchApiKey: "agent.native_search_api_key",
  illustrationQuality: "brainstorm.illustration_quality",
  synopsisRecipe: "brainstorm.synopsis_recipe",
} as const;

/* 运营配置页可改的范围护栏：间隔最短 10 分钟（保护上游平台），最长 7 天。 */
const INTERVAL_MIN = 10;
const INTERVAL_MAX = 10_080;
const CAP_MIN = 0;
const CAP_MAX = 100;

const CACHE_TTL_MS = 60_000;
let cache: { at: number; value: TianmoSettings } | undefined;

export function isNativeSearchProvider(value: unknown): value is string {
  return typeof value === "string"
    && (NATIVE_SEARCH_PROVIDERS as readonly string[]).includes(value.trim().toLowerCase());
}

export function normalizeNativeSearchProvider(value: string): string {
  const provider = value.trim().toLowerCase();
  if (!isNativeSearchProvider(provider)) {
    throw new Error("请选择支持的原生联网来源；旧搜索后端已退役。");
  }
  return provider;
}

function parseCount(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function parseBool(raw: string | null, fallback: boolean): boolean {
  if (raw === null) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(normalized)) return true;
  if (["0", "false", "off", "no"].includes(normalized)) return false;
  return fallback;
}

/** 读天魔配置（60s 进程内缓存）。DB 不可用时回默认值并告警。 */
export async function getTianmoSettings(): Promise<TianmoSettings> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;
  const value: {
    -readonly [K in keyof TianmoSettings]: TianmoSettings[K];
  } = { ...TIANMO_SETTINGS_DEFAULTS };
  try {
    const [interval, enabled, cap, quality, recipe] = await Promise.all([
      getPlatformConfig(KEYS.collectIntervalMinutes),
      getPlatformConfig(KEYS.brainstormEnabled),
      getPlatformConfig(KEYS.brainstormDailyCap),
      getPlatformConfig(KEYS.illustrationQuality),
      getPlatformConfig(KEYS.synopsisRecipe),
    ]);
    value.collectIntervalMinutes = parseCount(interval, value.collectIntervalMinutes, INTERVAL_MIN, INTERVAL_MAX);
    value.brainstormEnabled = parseBool(enabled, value.brainstormEnabled);
    value.brainstormDailyCap = parseCount(cap, value.brainstormDailyCap, CAP_MIN, CAP_MAX);
    if (quality?.trim()) value.illustrationQuality = quality.trim();
    if (recipe?.trim()) value.synopsisRecipe = recipe.trim();
    if (quality?.trim()) value.illustrationQuality = quality.trim();
  } catch (error) {
    console.warn(
      "[tianmo-settings] 读取平台配置失败，使用默认值:",
      error instanceof Error ? error.message : String(error),
    );
  }
  try {
    const configuredProvider = await getPlatformConfig(KEYS.searchProvider);
    const provider = configuredProvider?.trim().toLowerCase() || TIANMO_SETTINGS_DEFAULTS.searchProvider;
    const apiKey = await getPlatformConfig(`${KEYS.searchApiKey}.${provider}`);
    value.searchProvider = provider;
    value.searchApiKey = apiKey?.trim() ?? "";
  } catch (error) {
    value.searchProvider = "unavailable";
    value.searchApiKey = "";
    console.warn(
      "[tianmo-settings] 读取原生联网配置失败，关闭本次搜索:",
      error instanceof Error ? error.message : String(error),
    );
  }
  cache = { at: Date.now(), value };
  return value;
}

/** 配置写入入口（配置页/管理接口用），同时失效缓存。 */
export async function setTianmoSetting(key: keyof typeof KEYS, value: string, selectedProvider?: string): Promise<void> {
  const { setPlatformConfig } = await import("@skoob/core/db");
  const settingValue = key === "searchProvider" ? normalizeNativeSearchProvider(value) : value;
  const provider = key === "searchApiKey"
    ? normalizeNativeSearchProvider(selectedProvider
      ?? (await getPlatformConfig(KEYS.searchProvider))
      ?? TIANMO_SETTINGS_DEFAULTS.searchProvider)
    : undefined;
  await setPlatformConfig(provider ? `${KEYS[key]}.${provider}` : KEYS[key], settingValue);
  cache = undefined;
}
