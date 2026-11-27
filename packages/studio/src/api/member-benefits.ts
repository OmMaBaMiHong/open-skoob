import { getPlatformConfig, setPlatformConfig } from "@skoob/core/db";

/**
 * 付费墙顶部「会员权益速览」标签条 —— 定价页展示文案，Admin 可编辑。
 * 存取照 free-plan 的同一套：platform_config 单键 + 保存时校验，
 * 空值视为未配置，前端回落内置默认（types/plans.ts 的 MEMBER_BENEFITS）。
 */
export const MEMBER_BENEFITS_CONFIG_KEY = "membership.member-benefits.v1";

/** 与定价页标签条的展示容量对齐：最多 10 条、每条 80 字。 */
const MAX_ITEMS = 10;
const MAX_LENGTH = 80;

/** 校验并去重；空清单返回 null（=未配置，用内置默认）。 */
export function parseMemberBenefits(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value
    .filter((line): line is string => typeof line === "string")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.length <= MAX_LENGTH)
    .slice(0, MAX_ITEMS);
  const unique = [...new Set(items)];
  return unique.length ? unique : null;
}

export async function loadMemberBenefits(): Promise<string[] | null> {
  const raw = await getPlatformConfig(MEMBER_BENEFITS_CONFIG_KEY);
  if (!raw) return null;
  try {
    return parseMemberBenefits(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** 全清 = 恢复内置默认：落一个空清单，读取侧按未配置处理。 */
export async function saveMemberBenefits(value: unknown): Promise<string[] | null> {
  const parsed = parseMemberBenefits(value);
  await setPlatformConfig(MEMBER_BENEFITS_CONFIG_KEY, JSON.stringify(parsed ?? []));
  return parsed;
}
