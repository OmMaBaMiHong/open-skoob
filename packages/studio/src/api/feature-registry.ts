import { getPlatformConfig, setPlatformConfig } from "@skoob/core/db";

/**
 * C端功能映射表 —— 前端每个功能点 ↔ 守护它的权益表达式，全部入库。
 *
 * entitlement 取值：
 *   null          免费功能（登录即可，通常连登录都不用）
 *   "member:any"  任意付费会员（isMember）
 *   权益表达式     持有该权益才可用（如 world.simulate）
 *
 * 注意分寸：这张表驱动 **C端入口显隐与功能开关**（feature flags 接口）。
 * 扫榜、脑洞改写、检测改写和创作模式的接口共用这份策略。
 * 登录、资产所有权、复用许可、模型 Key 与余额仍由各自模块校验。
 */
export const FEATURE_MAPPING_CONFIG_KEY = "membership.feature-mapping.v1";

export interface FeatureDef {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  /** 默认付费权益表达式；接口按保存的功能映射校验。 */
  readonly hardGate?: string;
  /** 公开内容：人人可看（获客面），不参与权限配置，映射固定免费。 */
  readonly public?: boolean;
  /** 登录免费档：注册即用，无需订阅。 */
  readonly tier?: "login";
}

/** C端功能清单（产品现有全部用户可感知功能点）。 */
export const FEATURE_CATALOG: readonly FeatureDef[] = [
  { key: "novel.fast", name: "快速直出写书", description: "意图卡→大纲→正文，无仿真", tier: "login" },
  { key: "novel.orchestrated", name: "六师编排写书", description: "工作台逐步确认成书，模型按量计费", tier: "login" },
  { key: "novel.simulate", name: "天衍仿真创作", description: "提前生成全书目录，角色与剧情推演", hardGate: "world.simulate" },
  // novel.auto（全自动模式）2026-10-20 用户裁决：不设会员门，人人可用——不再是功能清单项。
  { key: "novel.export", name: "作品导出 TXT/EPUB", description: "作品库导出", tier: "login" },
  { key: "deconstruct.run", name: "发起拆书", description: "上传书走七师流水线", tier: "login" },
  { key: "deconstruct.read", name: "拆书资产查看", description: "章纲、骨架、图谱、智能体卡", tier: "login" },
  { key: "deconstruct.publish", name: "拆书成果公开（得奖励）", description: "公开后他人可浏览", tier: "login" },
  { key: "templates.browse", name: "模板库浏览", description: "天王/流派/智能体/技能目录", public: true },
  { key: "templates.download", name: "官方模板与 Skill 下载安装", description: "官方内容装进本地", hardGate: "member:any" },
  { key: "templates.contribute", name: "模板贡献上传", description: "拆完上传得奖励", tier: "login" },
  // 专家团会员化（2026-10-04 老板拍板）：浏览永远免费，召唤编队与对话要会员；
  // 自己书长出来的团豁免（豁免在服务端召唤闸按属主判定，不放这里）。
  { key: "agents.summon", name: "智能体召唤编队", description: "流派/拆书专家团进创作，自己书的团免费", hardGate: "member:any" },
  { key: "agents.chat", name: "单智能体对话", description: "角色卡独立对话，自己的角色免费", hardGate: "member:any" },
  { key: "brainstorm.browse", name: "天魔脑洞卡浏览", description: "灵感卡与配图", public: true },
  { key: "hotboard.browse", name: "榜单浏览与搜索", description: "全网文榜单聚合", public: true },
  { key: "scan.report", name: "AI 扫榜报告", description: "登录可用，模型按量计费", tier: "login" },
  { key: "hotnews.adapt", name: "热点改编成书", description: "脑洞评估与改写，模型按量计费", tier: "login" },
  { key: "deai.check", name: "AI 味检测", description: "登录可用，模型审校按量计费", tier: "login" },
  { key: "deai.rewrite.tool", name: "一键改写", description: "改写正文去 AI 味，模型按量计费", tier: "login" },
  { key: "cover.generate", name: "AI 封面生成", description: "天工生图出书封", tier: "login" },
  { key: "models.byok", name: "自备 Key 接入", description: "DeepSeek/中转站/自定义", tier: "login" },
  { key: "models.managed", name: "官方模型代开", description: "无需自备 Key", hardGate: "member:any" },
];

export type FeatureEntitlement = string | null;
/** "member:any" = 任意付费会员；"login" = 登录免费（注册即用）。 */
export const MEMBER_ANY = "member:any";
export const LOGIN_FREE = "login";

/** key → 权益表达式（null=免费）。 */
export type FeatureMapping = Record<string, FeatureEntitlement>;

/**
 * 默认映射：每个功能守护**同名表达式**（功能=权益，一一对应，Free/付费套餐靠勾选发放）；
 * 与内置免费权益自然配对的四个（脑洞/榜单/模板/自备Key）直接挂内置表达式。
 * 套餐勾了哪个表达式，哪个功能就对那个档位可用。
 */
export function defaultFeatureMapping(): FeatureMapping {
  const mapping: FeatureMapping = {};
  for (const feature of FEATURE_CATALOG) {
    // 三档：公开（匿名可看）/ 登录免费（注册即用）/ 付费（硬闸门表达式或会员）。
    mapping[feature.key] = feature.public ? null
      : feature.tier === "login" ? LOGIN_FREE
      : feature.hardGate ?? null;
  }
  return mapping;
}

/** 功能 ↔ 内置免费权益的自然配对（其余默认同名表达式）。 */
const FEATURE_NATURAL_PAIR: Record<string, string> = {
  "brainstorm.browse": "brainstorm.read",
  "hotboard.browse": "hotboard.read",
  "templates.browse": "templates.read",
  "models.byok": "models.use",
};

export function parseFeatureMapping(value: unknown, validCodes: ReadonlySet<string>): FeatureMapping {
  const raw = value as Record<string, unknown> | null;
  const base = defaultFeatureMapping();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const mapping: FeatureMapping = {};
  for (const feature of FEATURE_CATALOG) {
    const v = raw[feature.key];
    if (feature.public) { mapping[feature.key] = null; continue; }
    if (v === undefined) { mapping[feature.key] = base[feature.key]; continue; }
    if (v === null || v === "") { mapping[feature.key] = null; continue; }
    if (v === MEMBER_ANY) { mapping[feature.key] = MEMBER_ANY; continue; }
    if (v === LOGIN_FREE) { mapping[feature.key] = LOGIN_FREE; continue; }
    if (typeof v === "string" && validCodes.has(v)) { mapping[feature.key] = v; continue; }
    mapping[feature.key] = base[feature.key] ?? null;
  }
  return mapping;
}

/** 同一份表达式用于前端功能状态、HTTP 校验与持久化任务授权。 */
export function featureAccessAllowed(need: FeatureEntitlement, access: {
  loggedIn: boolean; isMember: boolean; entitlements: readonly string[]; stale: boolean;
}): boolean {
  if (need === null) return true;
  if (!access.loggedIn) return false;
  if (need === LOGIN_FREE) return true;
  if (access.stale) return false;
  return need === MEMBER_ANY ? access.isMember : access.entitlements.includes(need);
}

export async function featureRequirement(featureKey: string): Promise<FeatureEntitlement> {
  const feature = FEATURE_CATALOG.find(f => f.key === featureKey);
  if (!feature) throw new Error(`Unknown feature: ${featureKey}`);
  if (feature.public) return null;
  const { loadEntitlementRegistry } = await import("./entitlement-registry.js");
  const validCodes = new Set([...(await loadEntitlementRegistry()).map(d => d.code), ...FEATURE_CATALOG.map(f => f.key)]);
  return (await loadFeatureMapping(validCodes))[featureKey];
}

export async function loadFeatureMapping(validCodes: ReadonlySet<string>): Promise<FeatureMapping> {
  const raw = await getPlatformConfig(FEATURE_MAPPING_CONFIG_KEY);
  if (!raw) return defaultFeatureMapping();
  try {
    return parseFeatureMapping(JSON.parse(raw), validCodes);
  } catch {
    return defaultFeatureMapping();
  }
}

export async function saveFeatureMapping(mapping: FeatureMapping): Promise<void> {
  await setPlatformConfig(FEATURE_MAPPING_CONFIG_KEY, JSON.stringify(mapping));
}
