import { Lock, Crown } from "lucide-react";
import { Link } from "react-router-dom";
import { useEffect, type ReactNode } from "react";
import { useMembership } from "../hooks/use-membership";
import { startOAuthLogin } from "../lib/account";
import { useFeatureAllowed } from "../hooks/use-features";

/**
 * 页面级功能门 —— 配合「C端功能映射」使用。
 *
 * 产品原则（老板定案）：**导航入口永远展示**（获客面，用户得知道有什么能力）；
 * 点进页面时若当前用户没有对应权益，整页替换为升级引导——点击即转化点。
 *
 * 生成接口共用后端功能映射；登录与资产权限仍由接口验证。
 */
export function FeatureGatePage({ feature, title, description, children }: {
  feature: string;
  title: string;
  description: string;
  children: ReactNode;
}) {
  const allowed = useFeatureAllowed(feature);
  const membership = useMembership();
  if (allowed) return <>{children}</>;
  return (
    <div className="page">
      <div className="lib-empty">
        <Lock size={34} />
        <div className="lib-empty-t">{title}</div>
        <div className="lib-empty-s">{description}</div>
        {membership.loggedIn ? <Link to="/pricing" className="lib-empty-go"><Crown size={14} /> 查看会员套餐</Link>
          : <button type="button" className="lib-empty-go" onClick={() => startOAuthLogin(window.location.href)}>登录后使用</button>}
      </div>
    </div>
  );
}

/**
 * 列表内联会员锁（2026-10-04 专家团会员化定案）：
 * 浏览永远可见——锁只挂在动作上，点锁弹出升级引导，不整页拦截。
 */
export function MemberLockChip({ label }: { label?: string }) {
  return <span className="fgate-chip" role="img" aria-label="会员功能"><Lock size={11} />{label ?? "会员"}</span>;
}

/** 升级引导弹层：FeatureGatePage 的弹窗版，Esc/点遮罩关闭。 */
export function FeatureGateModal({ title, description, onClose }: {
  title: string;
  description: string;
  onClose: () => void;
}) {
  const membership = useMembership();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fgate-backdrop" role="dialog" aria-modal="true" aria-label={title} onClick={onClose}>
      <div className="fgate-card" onClick={(event) => event.stopPropagation()}>
        <Lock size={30} />
        <div className="lib-empty-t">{title}</div>
        <div className="lib-empty-s">{description}</div>
        {membership.loggedIn
          ? <Link to="/pricing" className="lib-empty-go" onClick={onClose}><Crown size={14} /> 查看会员套餐</Link>
          : <button type="button" className="lib-empty-go" onClick={() => startOAuthLogin(window.location.href)}>登录后使用</button>}
        <button type="button" className="fgate-dismiss" onClick={onClose}>暂不开通</button>
      </div>
    </div>
  );
}
