/**
 * 私人工作区的登录门。保留外层导航，未登录时不挂载个人数据页面。
 * 沿用原三步授权弹窗；取消时回公开首页，避免留下空白。
 */
import type { ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "./ui/Button";
import { OnboardingModal } from "./OnboardingModal";
import { useMembership } from "../hooks/use-membership";

export function RequireLogin({ children }: { readonly children: ReactNode }) {
  const membership = useMembership();
  const navigate = useNavigate();

  if (membership.loading && !membership.loggedIn) {
    return (
      <div className="lib-empty" role="status">
        <Loader2 size={22} className="spin" />
        <span>正在确认登录状态…</span>
      </div>
    );
  }

  if (!membership.loggedIn) {
    if (membership.stale) return <div className="lib-empty" role="alert"><span>登录状态暂时无法确认，请重试。</span><Button onClick={() => void membership.refresh()}>重试</Button></div>;
    return (
      <OnboardingModal onDismiss={() => navigate("/create", { replace: true })} />
    );
  }

  return <>{children}</>;
}
