/**
 * 会员套餐 —— 官网与购买页共用。
 *
 * 定位（沿用 2026-08-20 定案）：订单/支付/权限下发全部在中转站，
 * 本端只做「承接」——展示套餐 + 当前会员状态，购买深链中转站收银。
 *
 * 套餐卡文案与展示价由 Admin「会员权益」配置下发（membership_group 展示字段，
 * 经 GET /api/v1/account/free-plan 的 plans 字段带出）；下面是内置默认，
 * 只在「后端没有任何分组认领套餐位」或请求失败时兜底，页面永不开天窗。
 */

export type PlanCode = "free" | "month" | "quarter" | "year";

/** 定价卡展示（后端配置优先，此处为内置默认）。 */
export interface PlanDisplay {
  readonly groupId: number;
  readonly planId: number | null;
  readonly planCode: PlanCode;
  readonly name: string;
  readonly tagline: string;
  readonly price: number | null;
  readonly unit: string;
  readonly featured: boolean;
  readonly benefits: ReadonlyArray<string>;
}

const COMMON_MEMBER_BENEFITS = [
  "全自动写书 · 跳过逐步确认，从脑洞、大纲到正文自动推进",
  "仿真模拟 · 提前生成全书目录，推演角色互动与剧情发展",
  "专家团 · 召唤流派/拆书专家团进创作，与角色卡对话（自己书的团免费）",
  "官方模板 · 使用会员模板与 Skill",
];

export const DEFAULT_PLANS: Readonly<Record<"month" | "chengzhang" | "flagship", PlanDisplay>> = {
  month: {
    groupId: 12, planId: 2, planCode: "month", name: "焚诀·启笔·月卡",
    tagline: "含 ¥10 DeepSeek 额度，开始你的创作", price: 30, unit: "/月", featured: false,
    benefits: ["模型额度 · 30 天有效，含 ¥10 调用额度", "可用模型 · DeepSeek Flash", ...COMMON_MEMBER_BENEFITS],
  },
  chengzhang: {
    groupId: 22, planId: 6, planCode: "month", name: "焚诀·成章·月卡",
    tagline: "含 ¥40 DeepSeek / GLM 额度，多模型写作", price: 69, unit: "/月", featured: false,
    benefits: ["模型额度 · 30 天有效，含 ¥40 共享额度", "可用模型 · DeepSeek Flash、GLM-5.3-Flash", ...COMMON_MEMBER_BENEFITS, "免费模型 · 精选免费模型不扣套餐额度"],
  },
  flagship: {
    groupId: 24, planId: 8, planCode: "month", name: "焚诀·旗舰·月卡",
    tagline: "¥150 全模型旗舰额度，六大厂顶尖模型畅写", price: 299, unit: "/月", featured: true,
    benefits: ["模型额度 · 30 天有效，含 ¥150 全模型共享额度", "可用模型 · DeepSeek Flash/Pro、GLM-5.3、Kimi K3、Gemini 3.7/3.8、Claude Opus、GPT-6", ...COMMON_MEMBER_BENEFITS, "免费模型 · 额度耗尽后可切免费分组继续使用"],
  },
};

/** 后端配置下发的套餐卡（membership_group 展示字段）。 */
export interface ConfiguredPlan {
  readonly groupId: number;
  readonly planId?: number | null;
  readonly planCode: PlanCode;
  readonly name: string;
  readonly tagline: string | null;
  readonly price: number | null;
  readonly unit: string | null;
  readonly featured: boolean;
  readonly benefits: ReadonlyArray<string>;
}

/**
 * Free 对比卡（内置默认）：Free 不是中转站的订阅套餐，只在 Skoob 侧展示参与对比，
 * 定位 = 注册即用 + 一种不稳定的免费模型。文案按 2026-10-08 定案从简。
 */
export const DEFAULT_FREE_CARD: PlanDisplay = {
  groupId: 0, planId: null, planCode: "free", name: "Free 免费套餐",
  tagline: "提供一种不稳定的免费模型", price: 0, unit: "注册即用", featured: false,
  benefits: ["免费模型 · 提供一种不稳定的免费模型，稳定性和额度不作保证"],
};

/** 后端有任一分组认领套餐位 → 付费卡用配置的；Free 卡恒为内置（不在中转站建订阅）。 */
export function resolvePlans(configured: ReadonlyArray<ConfiguredPlan> | undefined): ReadonlyArray<PlanDisplay> {
  const paid = (configured ?? []).filter((plan) => plan.planCode !== "free");
  const paidCards: ReadonlyArray<PlanDisplay> = paid.map((plan) => ({
    groupId: plan.groupId,
    planId: Number.isSafeInteger(plan.planId) && (plan.planId ?? 0) > 0 ? plan.planId! : null,
    planCode: plan.planCode,
    name: plan.name,
    tagline: plan.tagline ?? "",
    price: plan.price,
    unit: plan.unit ?? "",
    featured: plan.featured,
    benefits: plan.benefits,
  }));
  if (paidCards.length > 0) return [DEFAULT_FREE_CARD, ...paidCards];
  return [DEFAULT_FREE_CARD, DEFAULT_PLANS.month, DEFAULT_PLANS.chengzhang, DEFAULT_PLANS.flagship];
}

/** 会员权益速览（付费墙顶部的标签条）。 */
export const MEMBER_BENEFITS: ReadonlyArray<string> = [
  "全自动写书 · 跳过逐步确认，自动推进创作",
  "仿真模拟 · 提前生成全书目录，推演角色互动与剧情发展",
  "官方模板 · 使用会员模板与 Skill",
];

/** Free 套餐展示文案的内置默认（Admin 可在会员权益里覆盖）。口径与 Free 对比卡一致：从简。 */
export const DEFAULT_FREE_COPY = {
  tagline: "注册即用 · 提供一种不稳定的免费模型",
  footnote: "注册即用；免费模型稳定性与额度不作保证，模型用量以中转站 Key 授权为准。",
  labels: {
    "brainstorm.read": "天魔脑洞 · 全网热点熬成的灵感卡，配图与书名简介随便看",
    "hotboard.read": "天魔扫榜 · 网文榜单、搜索与平台扫榜，什么题材在爆一目了然",
    "templates.read": "模板库 · 天王小说模板、流派设定、智能体角色卡与技能，全部可逛",
    "models.use": "免费模型 · 提供一种不稳定的免费模型",
  } as Readonly<Record<string, string>>,
} as const;
