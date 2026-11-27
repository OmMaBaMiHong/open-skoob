/**
 * 算法配置 truth 文件(天衍推演三块算法:平台推荐算法 + 金融修炼算法)。
 *
 * 全局 vs 书:PLATFORM_CONFIGS / STAGE_* / DEFAULT_FORTUNE_MARKET_CONFIG 是
 * **全局基础模板**(永不随书删);books/<id>/story/tianyan/algorithm_configs.json
 * 只是书级覆盖层(书可改,缺省回退全局模板)。
 *
 * 页面「算法配置」可视化编辑 → 写 books/<id>/story/tianyan/algorithm_configs.json;
 * 推演时 server 读入 → creation-pipeline → wonderwall(平台权重覆盖 recsysWeights,
 * market 配置覆盖气运市场 AMM 参数)。缺省回退 PLATFORM_CONFIGS / DEFAULT_FORTUNE_MARKET_CONFIG。
 */
import type { RecsysWeights } from "../wonderwall/platform/recsys/recsys.utils.js";
import type { FortuneMarketConfig } from "../wonderwall/simulations/fortune-market.js";

/** 平台推荐算法配置(覆盖平台注册表 recsysWeights)。 */
export interface PlatformAlgorithmConfig extends RecsysWeights {
  readonly name: string;
}

/** 七步编排阶段仿真平台配置(覆盖 rounds-config STAGE_PLATFORMS 默认值)。 */
export interface StagePlatformConfig {
  readonly stage: string;
  readonly platform: string;
  /** 仿真轮次覆盖(缺省用 rounds-config STAGE_ROUNDS)。 */
  readonly rounds?: number;
  /** 仿真开关(false 停用该阶段仿真——相当于 rounds=0)。 */
  readonly enabled?: boolean;
}

/** 书级仿真参演名单(仿真设置卡)：非空时每次仿真只让名单内的角色下场。 */
export type SimulationCast = ReadonlyArray<string>;

export interface AlgorithmConfigFile {
  /** 总开关：false 跳过本书所有仿真入口，保留已完成数据。 */
  readonly enabled?: boolean;
  /** 平台推荐算法覆盖(缺省用平台注册表)。 */
  readonly platforms: ReadonlyArray<PlatformAlgorithmConfig>;
  /** 七步编排各阶段仿真平台/轮次/开关(缺省用 rounds-config STAGE_*)。 */
  readonly stages?: ReadonlyArray<StagePlatformConfig>;
  /** 金融修炼算法(气运市场 AMM)。 */
  readonly market?: FortuneMarketConfig;
  /** 书级仿真参演名单(按智能体名；缺省/空=全员下场)。 */
  readonly cast?: SimulationCast;
}

export function serializeAlgorithmConfig(config: AlgorithmConfigFile): string {
  return JSON.stringify(config, null, 2);
}

export function parseAlgorithmConfig(raw: string): AlgorithmConfigFile | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Partial<AlgorithmConfigFile>;
    const platforms = Array.isArray(obj.platforms)
      ? obj.platforms.filter((p): p is PlatformAlgorithmConfig => Boolean(p && typeof p === "object" && typeof p.name === "string"))
      : [];
    const stages = Array.isArray(obj.stages)
      ? obj.stages.filter((s): s is StagePlatformConfig => Boolean(s && typeof s === "object" && typeof s.stage === "string"))
      : undefined;
    const market = obj.market && typeof obj.market === "object" ? obj.market as FortuneMarketConfig : undefined;
    const cast = Array.isArray(obj.cast) ? obj.cast.filter((n): n is string => typeof n === "string" && !!n.trim()).map(n => n.trim()) : undefined;
    return { platforms, ...(typeof obj.enabled === "boolean" ? { enabled: obj.enabled } : {}), ...(stages ? { stages } : {}), ...(market ? { market } : {}), ...(cast ? { cast } : {}) };
  } catch {
    return null;
  }
}

/*
 * 平台级算法配置（后台「仿真配置」，存 platform_config）——与书级文件同形。
 * 生效顺序：书级 algorithm_configs.json > 平台级 > rounds-config / 平台注册表默认值。
 * 进程内持有，由 studio 启动时加载并定时刷新；未配置时为 null，行为与默认值完全一致。
 */
let platformAlgorithmConfig: AlgorithmConfigFile | null = null;

export function setPlatformAlgorithmConfig(config: AlgorithmConfigFile | null): void {
  platformAlgorithmConfig = config;
}

export function getPlatformAlgorithmConfig(): AlgorithmConfigFile | null {
  return platformAlgorithmConfig;
}

/** 书级覆盖平台级：stages 按 stage、platforms 按 name 逐项覆盖，market 字段级覆盖。 */
export function mergeAlgorithmConfig(base: AlgorithmConfigFile | null, override: AlgorithmConfigFile | null): AlgorithmConfigFile | null {
  if (!base) return override;
  if (!override) return base;
  const byKey = <T>(items: ReadonlyArray<T>, over: ReadonlyArray<T>, key: (item: T) => string): T[] => {
    const map = new Map(items.map((item) => [key(item), item] as const));
    for (const item of over) map.set(key(item), { ...map.get(key(item)), ...item });
    return [...map.values()];
  };
  const stages = base.stages || override.stages ? byKey(base.stages ?? [], override.stages ?? [], (s) => s.stage) : undefined;
  const market = base.market || override.market ? { ...base.market, ...override.market } as FortuneMarketConfig : undefined;
  const enabled = override.enabled ?? base.enabled;
  const cast = override.cast ?? base.cast;
  return {
    platforms: byKey(base.platforms, override.platforms, (p) => p.name),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(cast ? { cast } : {}),
    ...(stages ? { stages } : {}),
    ...(market ? { market } : {}),
  };
}

export function simulationEnabled(config: AlgorithmConfigFile | null, stage?: string): boolean {
  if (config?.enabled === false) return false;
  // 旧设置卡用五个阶段全部关闭表示总开关，存量书继续按关闭处理。
  if (config?.enabled === undefined && ["worldview", "outline", "chapterPlan", "volume", "chapterWrite"]
    .every(name => config?.stages?.find(entry => entry.stage === name)?.enabled === false)) return false;
  return !stage || config?.stages?.find(entry => entry.stage === stage)?.enabled !== false;
}

/** 读书级原文并叠加平台级：所有消费端统一走这里。 */
export function effectiveAlgorithmConfig(bookRaw: string | null | undefined): AlgorithmConfigFile | null {
  return mergeAlgorithmConfig(platformAlgorithmConfig, bookRaw ? parseAlgorithmConfig(bookRaw) : null);
}
