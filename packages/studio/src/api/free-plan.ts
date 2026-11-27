import { getPlatformConfig, setPlatformConfig } from "@skoob/core/db";

export const FREE_PLAN_CONFIG_KEY = "membership.free-plan.v1";
export const FREE_ENTITLEMENTS = {
  "brainstorm.read": "脑洞卡片与配图浏览",
  "hotboard.read": "热点榜单、搜索与扫榜平台浏览",
  "templates.read": "官方模板、流派、智能体与技能浏览",
  "models.use": "官方模型接入（免费模型范围与额度以 Key 授权为准）",
} as const;
export type FreeEntitlement = keyof typeof FREE_ENTITLEMENTS;

export interface FreePlan {
  id: "free"; name: string; enabled: boolean; entitlements: FreeEntitlement[];
  /** 定价页展示文案（可选）：缺省时前端用内置默认文案。 */
  tagline?: string;
  footnote?: string;
  labels?: Partial<Record<FreeEntitlement, string>>;
}

function cleanCopyText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= max ? text : undefined;
}

function parseLabels(value: unknown): Partial<Record<FreeEntitlement, string>> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const labels: Partial<Record<FreeEntitlement, string>> = {};
  for (const [code, label] of Object.entries(value as Record<string, unknown>)) {
    const text = cleanCopyText(label, 120);
    if (text && Object.hasOwn(FREE_ENTITLEMENTS, code)) labels[code as FreeEntitlement] = text;
  }
  return Object.keys(labels).length ? labels : undefined;
}

// These routes are code-reviewed. Administrators choose entitlements, not arbitrary proxy targets.
export const FREE_ROUTES: readonly { entitlement: FreeEntitlement; method: "GET"; path: string }[] = [
  { entitlement: "models.use", method: "GET", path: "/models" },
  { entitlement: "brainstorm.read", method: "GET", path: "/tianmo/brainstorm/cards" },
  { entitlement: "brainstorm.read", method: "GET", path: "/tianmo/brainstorm/cards/:id/image" },
  { entitlement: "brainstorm.read", method: "GET", path: "/tianmo/brainstorm/cards/:id" },
  ...["boards", "aggregate", "search"].map(path => ({ entitlement: "hotboard.read" as const, method: "GET" as const, path: `/tianmo/hotboard/${path}` })),
  { entitlement: "hotboard.read", method: "GET", path: "/tianmo/scan/platforms" },
  ...["/tianwang/catalog", "/tianwang-library/templates", "/tianwang-library/templates/:id", "/genres", "/genres/:id", "/genres/:id/cluster", "/agent-prototypes", "/agent-prototypes/:slug", "/agent-templates", "/skills", "/covers/file/asset/:id"].map(path => ({ entitlement: "templates.read" as const, method: "GET" as const, path })),
];
export function freeRouteEntitlement(method: string, path: string): FreeEntitlement | null {
  if (method !== "GET" || /%2f|%5c|%2e|\\|\.\./i.test(path)) return null;
  return FREE_ROUTES.find(route => new RegExp("^" + route.path.replace(":id", "[^/]+") + "$", "u").test(path))?.entitlement ?? null;
}
export function parseFreePlan(value: unknown): FreePlan {
  const plan = value as Partial<FreePlan> | null;
  if (!plan || plan.id !== "free" || typeof plan.name !== "string" || !plan.name.trim() || plan.name.length > 80
    || typeof plan.enabled !== "boolean" || !Array.isArray(plan.entitlements)
    || plan.entitlements.some(code => typeof code !== "string" || !Object.hasOwn(FREE_ENTITLEMENTS, code))) throw new Error("INVALID_FREE_PLAN");
  const parsed: FreePlan = { id: "free", name: plan.name.trim(), enabled: plan.enabled, entitlements: [...new Set(plan.entitlements)] };
  const tagline = cleanCopyText(plan.tagline, 120);
  const footnote = cleanCopyText(plan.footnote, 200);
  const labels = parseLabels(plan.labels);
  if (tagline) parsed.tagline = tagline;
  if (footnote) parsed.footnote = footnote;
  if (labels) parsed.labels = labels;
  return parsed;
}
export async function loadFreePlan(): Promise<FreePlan> {
  const raw = await getPlatformConfig(FREE_PLAN_CONFIG_KEY);
  return raw ? parseFreePlan(JSON.parse(raw)) : { id: "free", name: "Free 免费套餐", enabled: false, entitlements: [] };
}
export async function saveFreePlan(value: unknown): Promise<void> {
  await setPlatformConfig(FREE_PLAN_CONFIG_KEY, JSON.stringify(parseFreePlan(value)));
}
