/**
 * AnnouncementBar —— 顶栏上方全宽常驻公告条（参考 OiiOii 形态）。
 *
 * 数据走 notification 表（type='announcement'，后台发给全员），不另建设施。
 * 关闭只对本机生效（localStorage 记住公告 id），新公告（新 id）会重新弹出——
 * 运营「换一条新的」即可再次触达，不需要用户清缓存。
 *
 * 行动位（2026-10-10）：需要用户行动的事不能躺在铃铛里（老板定稿：行动型 > 资讯型）。
 * 递进三档，完成一档自动升下一档，全部完成让位给普通公告：
 *   ① 未登录 → 注册/授权登录（弹窗式，本页不丢）
 *   ② 已登录未开会员 → 开通会员（→ /pricing）
 *   ③ 有会员没密钥 → 绑定密钥（→ 接入弹窗）
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { KeyRound, LogIn, X } from "lucide-react";
import { fetchAnnouncements, fetchJson, type NotificationItem } from "../lib/api";
import { AUTH_CHANGED_EVENT, readAuth } from "../lib/auth-storage";
import { useMembership } from "../hooks/use-membership";
import { startOAuthLogin } from "../lib/account";

const DISMISS_KEY = "skoob.announcement.dismissed";

export function AnnouncementBar() {
  const membership = useMembership();
  const [items, setItems] = useState<ReadonlyArray<NotificationItem>>([]);
  const [dismissed, setDismissed] = useState<string[] | null>(null);
  const [noKey, setNoKey] = useState(false);

  useEffect(() => {
    try { setDismissed(JSON.parse(localStorage.getItem(DISMISS_KEY) ?? "[]")); } catch { setDismissed([]); }
    let live = true;
    fetchAnnouncements()
      .then((d) => {
        if (!live) return;
        setItems(d.notifications);
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  /** 行动位判定：登录但 access-gate 说没有可用密钥 → 显示绑定行动条。 */
  useEffect(() => {
    let live = true;
    const check = (refresh?: boolean) => {
      if (!readAuth()) { if (live) setNoKey(false); return; }
      if (membership.loading) return;
      fetchJson<{ loggedIn: boolean; hasKey: boolean }>(`/account/access-gate${refresh ? "?refresh=1" : ""}`)
        .then((d) => { if (live) setNoKey(Boolean(d.loggedIn && !d.hasKey)); })
        .catch(() => undefined);
    };
    check();
    // 用户去中转站建完 Key 切回来：聚焦即带 refresh 重判，行动条自动消失
    const refetch = () => { if (document.visibilityState === "visible") check(true); };
    const onAuthChanged = () => check(false);
    window.addEventListener(AUTH_CHANGED_EVENT, onAuthChanged);
    window.addEventListener("focus", refetch);
    document.addEventListener("visibilitychange", refetch);
    return () => {
      live = false;
      window.removeEventListener(AUTH_CHANGED_EVENT, onAuthChanged);
      window.removeEventListener("focus", refetch);
      document.removeEventListener("visibilitychange", refetch);
    };
  }, [membership.loading]);

  const current = dismissed == null ? null : items.find((item) => !dismissed.includes(item.id));

  // 行动阶梯：登录 → 会员 → 密钥；会话未知（stale）或加载中不显示，避免误报。
  const rung = (() => {
    if (membership.loading || membership.stale) return null;
    if (!membership.loggedIn) return "login" as const;
    if (noKey) return "key" as const;
    if (!membership.isMember) return "member" as const;
    return null;
  })();

  if (rung === "login") {
    return (
      <div className="announce-bar is-action" role="region" aria-label="注册登录提醒">
        <div className="announce-bar-inner">
          <span className="announce-bar-text"><LogIn size={13} /> 注册 / 登录，免费开始你的第一部小说</span>
          <button type="button" className="announce-bar-cta" onClick={() => startOAuthLogin(window.location.href)}>授权登录</button>
        </div>
      </div>
    );
  }
  if (rung === "member") {
    return (
      <div className="announce-bar is-action" role="region" aria-label="开通会员提醒">
        <div className="announce-bar-inner">
          <span className="announce-bar-text">开通会员 · 解锁旗舰模型与全自动写书</span>
          <Link className="announce-bar-cta" to="/pricing">查看套餐</Link>
        </div>
      </div>
    );
  }
  if (rung === "key") {
    const who = membership.isMember ? `你的${membership.plan ?? "会员"}已生效` : "开始创作前";
    const keysUrl = `${(membership.sub2apiUrl || "https://gaotk.com").replace(/\/$/, "")}/keys`;
    return (
      <div className="announce-bar is-action" role="region" aria-label="绑定密钥提醒">
        <div className="announce-bar-inner">
          <span className="announce-bar-text"><KeyRound size={13} /> {who}，还差一把密钥：绑定后模型才能跑起来</span>
          <a className="announce-bar-cta" href={keysUrl} target="_blank" rel="noreferrer noopener">去创建密钥</a>
        </div>
      </div>
    );
  }
  if (!current) return null;

  const link = (current.ref as { link?: string; linkText?: string }) ?? {};

  const dismiss = () => {
    const next = [...(dismissed ?? []), current.id].slice(-10);
    setDismissed(next);
    try { localStorage.setItem(DISMISS_KEY, JSON.stringify(next)); } catch { /* 隐私模式随缘 */ }
  };

  return (
    <div className="announce-bar" role="region" aria-label="平台公告">
      <div className="announce-bar-inner">
        <span className="announce-bar-text">{current.title}</span>
        {link.link && (
          <a className="announce-bar-cta" href={link.link} target="_blank" rel="noreferrer noopener">
            {link.linkText ?? "查看详情"}
          </a>
        )}
      </div>
      <button className="announce-bar-close" aria-label="关闭公告" onClick={dismiss}>
        <X size={15} />
      </button>
    </div>
  );
}
