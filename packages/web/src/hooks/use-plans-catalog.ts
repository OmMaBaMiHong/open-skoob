/**
 * 套餐展示目录 —— /pricing、官网定价区、设置页三处共用的单一数据源。
 *
 * 数据来自后端 GET /api/v1/account/free-plan（匿名可读）：Admin 在「会员权益」
 * 里配置的分组展示文案（plans 字段）和 Free 套餐文案（plan.tagline/footnote/labels）。
 * 请求失败或后端没有配置时回落内置默认（types/plans.ts），页面永不开天窗。
 */
import { useEffect, useState } from "react";
import { fetchJson } from "../lib/api";
import {
  DEFAULT_FREE_COPY, resolvePlans,
  type ConfiguredPlan, type PlanCode, type PlanDisplay,
} from "../types/plans";

export interface FreePlanSummary {
  readonly name: string;
  readonly enabled: boolean;
  readonly entitlements: ReadonlyArray<string>;
  readonly tagline: string;
  readonly footnote: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface PlansCatalog {
  readonly plans: ReadonlyArray<PlanDisplay>;
  /** 套餐卡是否来自 Admin 配置（false = 内置默认兜底）。 */
  readonly fromConfig: boolean;
  readonly free: FreePlanSummary | null;
  /** 付费墙顶部速览条（Admin 可配）；null = 未配置，页面回落内置默认。 */
  readonly memberBenefits: ReadonlyArray<string> | null;
}

interface FreePlanPayload {
  plan?: { id?: string; name?: string; enabled?: boolean; entitlements?: string[]; tagline?: string; footnote?: string; labels?: Record<string, string> };
  plans?: ConfiguredPlan[];
  memberBenefits?: string[];
}

const PLAN_CODES: ReadonlyArray<PlanCode> = ["free", "month", "quarter", "year"];

/** 无效套餐位直接丢掉，别把脏数据渲染到定价页。 */
function sanitizePlans(value: ConfiguredPlan[] | undefined): ConfiguredPlan[] {
  return (value ?? []).filter((plan) => plan && PLAN_CODES.includes(plan.planCode) && typeof plan.name === "string");
}

let cached: PlansCatalog | null = null;
let inflight: Promise<PlansCatalog> | null = null;

const FALLBACK: PlansCatalog = { plans: resolvePlans(undefined), fromConfig: false, free: null, memberBenefits: null };

/** 速览条与后端同口径：非空字符串、去空格，最多 10 条。 */
function sanitizeMemberBenefits(value: string[] | undefined): ReadonlyArray<string> | null {
  const items = (value ?? [])
    .filter((line): line is string => typeof line === "string")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 10);
  return items.length ? items : null;
}

function toCatalog(payload: FreePlanPayload | null): PlansCatalog {
  const configured = sanitizePlans(payload?.plans);
  const plan = payload?.plan;
  const free = plan?.id === "free" ? {
    name: plan.name ?? "Free 免费套餐",
    enabled: Boolean(plan.enabled),
    entitlements: plan.entitlements ?? [],
    tagline: plan.tagline?.trim() || DEFAULT_FREE_COPY.tagline,
    footnote: plan.footnote?.trim() || DEFAULT_FREE_COPY.footnote,
    labels: { ...DEFAULT_FREE_COPY.labels, ...(plan.labels ?? {}) },
  } satisfies FreePlanSummary : null;
  return { plans: resolvePlans(configured), fromConfig: configured.length > 0, free, memberBenefits: sanitizeMemberBenefits(payload?.memberBenefits) };
}

async function loadCatalog(): Promise<PlansCatalog> {
  if (cached) return cached;
  if (!inflight) {
    // 匿名可读接口；未登录也拉得到。失败一律回落内置默认。
    inflight = fetchJson<FreePlanPayload>("/account/free-plan")
      .then((payload) => { cached = toCatalog(payload); return cached; })
      .catch(() => FALLBACK)
      .finally(() => { inflight = null; });
  }
  return inflight;
}

export function usePlansCatalog(): PlansCatalog {
  const [catalog, setCatalog] = useState<PlansCatalog>(cached ?? FALLBACK);
  useEffect(() => {
    let alive = true;
    void loadCatalog().then((next) => { if (alive) setCatalog(next); });
    return () => { alive = false; };
  }, []);
  return catalog;
}
