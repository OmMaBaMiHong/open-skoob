import { getPlatformConfig, setPlatformConfig } from "@skoob/core/db";
import { FREE_ENTITLEMENTS } from "./free-plan.js";

/**
 * 权益注册表 —— 「能勾选哪些权益」本身入库，后台可自定义增删改。
 *
 * 内置 7 项（3 付费 + 4 免费）是代码闸门的锚点，不可删除、code 不可改，
 * 但显示名可在库里覆盖。自定义项由 Admin 添加，删除前必须先从所有套餐摘除。
 */
export const ENTITLEMENT_REGISTRY_CONFIG_KEY = "membership.entitlement-registry.v1";

export interface EntitlementDef {
  readonly code: string;
  readonly label: string;
  readonly description: string;
  /** 内置项：闸门在代码里，不可删。 */
  readonly builtin: boolean;
}

export const BUILTIN_ENTITLEMENTS: readonly EntitlementDef[] = [
  { code: "hot_news.adapt", label: "热点新闻改编", description: "把正在发生的热点改编成小说（扫榜报告同源）", builtin: true },
  { code: "world.simulate", label: "世界模拟引擎", description: "六师编排写书与天衍仿真创作", builtin: true },
  { code: "deai.rewrite", label: "天工 AI 检测与改写", description: "检出 AI 味并一键改写", builtin: true },
  ...Object.entries(FREE_ENTITLEMENTS).map(([code, label]) => ({
    code, label, description: "Free 只读能力", builtin: true as const,
  })),
];

const ENTITLEMENT_CODE_RE = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const MAX_CUSTOM = 50;
const MAX_LABEL = 40;

interface RegistryStore {
  /** 自定义权益：code → 展示信息。 */
  custom: Record<string, { label: string; description?: string }>;
  /** 内置项的显示名覆盖（不改 code）。 */
  labelOverrides: Record<string, string>;
}

function emptyStore(): RegistryStore {
  return { custom: {}, labelOverrides: {} };
}

export function parseRegistryStore(value: unknown): RegistryStore {
  const raw = value as Partial<RegistryStore> | null;
  if (!raw || typeof raw !== "object") return emptyStore();
  const store = emptyStore();
  const custom = raw.custom ?? {};
  if (typeof custom === "object" && !Array.isArray(custom)) {
    for (const [code, info] of Object.entries(custom as Record<string, unknown>)) {
      if (!ENTITLEMENT_CODE_RE.test(code)) continue;
      const info0 = info as { label?: unknown; description?: unknown } | null;
      const label = typeof info0?.label === "string" ? info0.label.trim() : "";
      if (!label || label.length > MAX_LABEL) continue;
      store.custom[code] = {
        label,
        description: typeof info0?.description === "string" ? info0.description.trim().slice(0, 120) : undefined,
      };
    }
    if (Object.keys(store.custom).length > MAX_CUSTOM) {
      store.custom = Object.fromEntries(Object.entries(store.custom).slice(0, MAX_CUSTOM));
    }
  }
  if (typeof raw.labelOverrides === "object" && raw.labelOverrides !== null && !Array.isArray(raw.labelOverrides)) {
    for (const [code, label] of Object.entries(raw.labelOverrides as Record<string, unknown>)) {
      if (typeof label === "string" && label.trim() && label.trim().length <= MAX_LABEL
        && BUILTIN_ENTITLEMENTS.some((b) => b.code === code)) {
        store.labelOverrides[code] = label.trim();
      }
    }
  }
  return store;
}

export async function loadEntitlementRegistryStore(): Promise<RegistryStore> {
  const raw = await getPlatformConfig(ENTITLEMENT_REGISTRY_CONFIG_KEY);
  if (!raw) return emptyStore();
  try {
    return parseRegistryStore(JSON.parse(raw));
  } catch {
    return emptyStore();
  }
}

export async function saveEntitlementRegistryStore(store: RegistryStore): Promise<void> {
  await setPlatformConfig(ENTITLEMENT_REGISTRY_CONFIG_KEY, JSON.stringify(store));
}

/** 合并后的完整权益注册表：内置 7 项（显示名可被覆盖）+ 自定义项。 */
export async function loadEntitlementRegistry(): Promise<EntitlementDef[]> {
  const store = await loadEntitlementRegistryStore();
  const builtins = BUILTIN_ENTITLEMENTS.map((def) => ({
    ...def,
    label: store.labelOverrides[def.code] ?? def.label,
  }));
  const custom = Object.entries(store.custom).map(([code, info]) => ({
    code, label: info.label, description: info.description ?? "", builtin: false,
  }));
  return [...builtins, ...custom];
}
