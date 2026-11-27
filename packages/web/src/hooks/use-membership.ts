import { AUTH_CHANGED_EVENT, clearAuth, readAuth } from "../lib/auth-storage";
/**
 * 会员状态 —— 登录态 + 官网订阅。
 *
 * 全局共享一份：多个组件同时挂载只发一次请求（inflight 去重），
 * 登录/登出后调 refresh() 让所有订阅者一起更新。
 */
import { useCallback, useEffect, useState } from "react";
import {
  fetchAccountStatus, fetchMembership,
  type AccountUser,
} from "../lib/account";
import { setLoginRequiredHandler } from "../lib/api";

export interface MembershipState {
  readonly loggedIn: boolean;
  readonly isMember: boolean;
  readonly plan: string | null;
  readonly expiresAt: string | null;
  readonly sub2apiUrl: string | null;
  readonly user: AccountUser | null;
  readonly loading: boolean;
  readonly entitlements: ReadonlyArray<string>;
  readonly stale: boolean;
  readonly featureAccess: Readonly<Record<string, boolean>> | null;
}

const INITIAL: MembershipState = {
  loggedIn: false, isMember: false, plan: null, expiresAt: null,
  sub2apiUrl: null, user: null, loading: true, entitlements: [], stale: false, featureAccess: null,
};

/* ── 模块级共享状态：避免每个组件各查一次 ── */
let shared: MembershipState = INITIAL;
let inflight: Promise<MembershipState> | null = null;
let revision = 0;
let accountId = readAuth()?.userId ?? null;
const subscribers = new Set<(s: MembershipState) => void>();
let heartbeat: ReturnType<typeof setInterval> | null = null;

function publish(next: MembershipState): void {
  shared = next;
  for (const fn of subscribers) fn(next);
}

async function load(force = false): Promise<MembershipState> {
  if (inflight) return inflight;
  const currentRevision = revision;
  inflight = (async () => {
    let next: MembershipState = { ...INITIAL, loading: false };
    try {
      const status = await fetchAccountStatus();
      // 注意：后端重启/部署**不**清前端永久缓存——数据在库里仍然有效，清了只会
      // 让每次本地重启后点开菜单都转圈（2026-10-05 实测踩过）。后端进程内缓存
      // 重启即空，天然重建；serverBootId 字段保留仅作诊断，不参与失效。
      if (!status.loggedIn) {
        next = { ...INITIAL, loading: false, sub2apiUrl: status.sub2apiUrl };
      } else {
        /*
         * 会员权益优先用 status 一次带全的那份（快照 5 分钟 TTL，纯本地读）；
         * 强刷（付完款回来）或旧后端没带时才单独打 /membership 补一跳。
         */
        const m = force || !status.membership
          ? await fetchMembership(force).catch(() => ({
            // Account identity was just confirmed. Subscription refresh failure is
            // an unknown entitlement state, not evidence that the user logged out.
            stale: true, isMember: false, plan: null, expiresAt: null,
            entitlements: [], featureAccess: null,
          }))
          : status.membership;
        next = {
          loggedIn: true,
          isMember: m.stale ? shared.isMember : m.isMember,
          plan: m.stale ? shared.plan : m.plan,
          expiresAt: m.stale ? shared.expiresAt : m.expiresAt,
          sub2apiUrl: status.sub2apiUrl,
          user: status.user,
          loading: false,
          entitlements: m?.entitlements ?? [],
          stale: m?.stale ?? true,
          featureAccess: m && !m.stale ? m.featureAccess ?? null : null,
        };
      }
    } catch {
      // 请求失败没有证明会话失效；保留已确认状态，暂时不作页面权限结论。
      next = { ...shared, loading: false, stale: true, featureAccess: null };
    } finally {
      if (revision === currentRevision) inflight = null;
    }
    if (revision !== currentRevision) return shared;
    publish(next);
    return next;
  })();
  return inflight;
}

/** 后端回 401 LOGIN_REQUIRED：本地登录态已失效，立刻翻成未登录，闸门随之切到登录页。 */
export function markLoggedOut(): void {
  if (readAuth()) { clearAuth(); return; }
  if (!shared.loggedIn && !shared.loading) return;
  revision += 1;
  inflight = null;
  publish({ ...INITIAL, loading: false, sub2apiUrl: shared.sub2apiUrl });
}
setLoginRequiredHandler(markLoggedOut);

if (typeof window !== "undefined") {
  const changed = () => {
    const auth = readAuth();
    const sameAccount = auth !== null && auth.userId === accountId;
    accountId = auth?.userId ?? null;
    revision += 1;
    inflight = null;
    publish(sameAccount && shared.loggedIn ? shared : { ...INITIAL, loading: Boolean(auth) });
    if (auth) void load();
  };
  window.addEventListener(AUTH_CHANGED_EVENT, changed);
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === "skoob.auth.token" || event.key === "skoob.auth.userId") changed();
  });
}

export function useMembership(): MembershipState & {
  readonly refresh: () => Promise<MembershipState>;
} {
  const [state, setState] = useState<MembershipState>(shared);

  useEffect(() => {
    subscribers.add(setState);
    if (!heartbeat) heartbeat = setInterval(() => {
      const auth = readAuth();
      if (!auth) return;
      void load();
    }, 4 * 60_000);
    // 首次挂载（或上次加载失败）时拉一次
    if (shared.loading) void load();
    else setState(shared);
    return () => {
      subscribers.delete(setState);
      if (!subscribers.size && heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    };
  }, []);

  const refresh = useCallback(async () => {
    publish({ ...shared, loading: true });
    return load(true);
  }, []);

  return { ...state, refresh };
}
