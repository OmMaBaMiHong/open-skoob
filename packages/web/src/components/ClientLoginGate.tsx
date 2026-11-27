import { useContext, useEffect, useState, type ReactNode } from "react";
import { useMembership } from "../hooks/use-membership";
import { OAUTH_ERROR_EVENT, startOAuthLogin } from "../lib/account";
import { UiShellContext } from "../lib/ui-shell";
import { ClientLoginPage } from "../pages/ClientLoginPage";

/**
 * ClientLoginGate —— 客户端（DMG）全局登录门（老板 2026-10-06 拍板：客户端必须登录后才能用）。
 *
 * 仅 desktop 壳生效：未登录挡在品牌登录页（官网首页同款：人脸方块墙特效 + 流体火焰，
 * 复制 ClientLoginPage 砍掉多余区块），点「授权登录」跳系统浏览器到中转站，
 * 授权回调后自动返回客户端进书房。网页端不受影响（先逛后拦的获客逻辑不变）。
 */
export function ClientLoginGate({ children }: { children: ReactNode }) {
  const shell = useContext(UiShellContext);
  const membership = useMembership();
  const [error, setError] = useState("");
  useEffect(() => {
    const onError = (event: Event) => setError((event as CustomEvent<string>).detail);
    window.addEventListener(OAUTH_ERROR_EVENT, onError);
    return () => window.removeEventListener(OAUTH_ERROR_EVENT, onError);
  }, []);

  if (shell !== "desktop" || membership.loading || membership.loggedIn) return <>{children}</>;

  return (
    <ClientLoginPage error={error} onLogin={() => {
      setError("");
      void startOAuthLogin(window.location.href).catch(() => setError("授权连接失败，请检查网络后重新授权。"));
    }} />
  );
}
