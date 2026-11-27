import { useMembership } from "./use-membership";

/**
 * C端功能开关 —— 与账户菜单共享同一次会员判定。
 *
 * 运营平台（若依）配置的「C端功能映射」落库后，这个接口按当前用户实时算出
 * 每个功能可用与否。入口处 `useFeatureAllowed(key)` 不通过就不渲染入口。
 *
 * 取值口径：
 *   - 接口失败/加载中 → 按可用处理（fail-open）：配置数据另有接口硬闸门兜底，
 *     显隐层不把用户锁在门外。
 *   - 登录身份变更/主动刷新会员时，权限随共享状态一起更新。
 */

/** 该功能当前用户是否可用。加载中/未知 → true（不闪隐入口）。 */
export function useFeatureAllowed(key: string): boolean {
  const membership = useMembership();
  return membership.loading || membership.stale ? true : membership.featureAccess?.[key] ?? true;
}
