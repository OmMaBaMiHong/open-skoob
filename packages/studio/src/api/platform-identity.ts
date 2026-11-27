/**
 * 平台属主：平台触发的功能以谁的身份解析模型路由与 Key。
 * 谁触发谁付费（2026-10-06 口径）：平台付费的只有天魔脑洞批次与脑洞配图；天工检测、用户封面都走触发的用户。
 *
 * 平台消耗统一记在一个账号上，成本才好统计（2026-09-23 决定：记在 admin 账号）。
 * - 显式配置：platform_config `platform.owner_user_id`（须是存在的用户）；
 * - 未配置：最早注册的用户（线上即 admin，与此前行为一致）。
 */
import { getPlatformConfig, queryStrict } from "@skoob/core/db";

export const PLATFORM_OWNER_KEY = "platform.owner_user_id";

export async function platformOwnerId(): Promise<string> {
  const configured = (await getPlatformConfig(PLATFORM_OWNER_KEY).catch(() => null))?.trim();
  if (configured) {
    const rows = await queryStrict<{ id: string }>("SELECT slug AS id FROM app_user WHERE slug = $1", [configured]);
    if (rows[0]) return rows[0].id;
    console.warn(`[platform] ${PLATFORM_OWNER_KEY}=${configured} 不存在，退回最早注册的用户`);
  }
  const rows = await queryStrict<{ id: string }>(
    "SELECT slug AS id FROM app_user ORDER BY created_at ASC, slug ASC LIMIT 1",
    [],
  );
  if (!rows[0]) throw new Error("平台还没有任何用户，无法确定平台属主身份。");
  return rows[0].id;
}
