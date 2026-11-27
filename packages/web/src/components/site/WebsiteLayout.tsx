import { useState } from "react";
import { Link, Outlet, useLocation } from "react-router-dom";
import { Menu, X } from "lucide-react";
import { SkoobLogo } from "../SkoobLogo";
import { IcpNotice } from "../IcpNotice";
import { createResourceHref } from "../../lib/create-resources";
import { CLIENT_DOWNLOAD_URL, isPlatformWebsite } from "../../lib/platform-mode";
import "../../styles/site-marketing.css";

function Brand() {
  return <Link to="/site" className="sw-brand" aria-label="焚诀 Skoob 首页"><SkoobLogo decorative /><strong>焚诀 <span>SKOOB</span></strong></Link>;
}

export function WebsiteHeader() {
  const [open, setOpen] = useState(false);
  return <header className="sw-header"><div className="sw-header-inner"><Brand />
    <nav className={open ? "is-open" : ""} aria-label="官网导航" onClick={() => setOpen(false)}>
      <Link to="/site#capabilities">产品能力</Link><Link to="/resources">模板与脑洞</Link>
      <Link to="/tasks">奖励任务</Link><Link to="/knowledge-graph">知识图谱</Link><Link to="/site/docs">使用文档</Link><Link to="/pricing">会员</Link>
    </nav><div className="sw-header-actions">
      {/* 2026-11-21 裁决：云端也开放网页版工作台，账号/网页版入口两形态一致；下载仍是官网主行动。 */}
      <Link className="sw-login" to="/settings/account">账号</Link>
      <a className={isPlatformWebsite ? "sw-button sw-button-small" : "sw-button sw-button-small sw-button-outline"} href={CLIENT_DOWNLOAD_URL} download>下载客户端</a>
      <Link className="sw-button sw-button-small" to="/create">使用网页版</Link>
      <button type="button" className="sw-menu-toggle sw-icon-button" aria-label={open ? "关闭菜单" : "打开菜单"} aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? <X size={22} /> : <Menu size={22} />}</button>
    </div></div></header>;
}
export function WebsiteFooter() {
  return <footer className="sw-footer"><div className="sw-footer-main"><div><Brand /><p>让想象成为作品。</p></div><div><strong>创作工具</strong><Link to="/workbench">小说 Agent</Link><Link to="/screenplays">剧本 Agent</Link><Link to="/productions">影像制作</Link></div><div><strong>资源与灵感</strong><Link to={createResourceHref('book')}>天王模板</Link><Link to={createResourceHref('hot')}>天魔脑洞</Link><Link to={createResourceHref('genre')}>天王流派</Link><Link to="/knowledge-graph">知识图谱</Link></div><div><strong>支持与服务</strong><Link to="/site/docs">使用文档</Link><Link to="/pricing">会员权益</Link><Link to={"/library"}>云端资产</Link><a href="https://gaotk.com" target="_blank" rel="noreferrer">模型服务 GaoTK ↗</a></div></div><div className="sw-footer-bottom"><span>© {new Date().getFullYear()} 焚诀 SKOOB</span><IcpNotice /></div></footer>;
}
export function WebsiteLayout() {
  const { pathname, search } = useLocation();
  if (pathname === "/knowledge-graph" && new URLSearchParams(search).get("embed") === "1") {
    return <main className="sw-home sw-graph-main sw-graph-embed"><Outlet /></main>;
  }
  // 图谱整页铺满，不进目录页的留白容器。
  const mainClass = pathname.startsWith("/knowledge-graph") ? "sw-graph-main"
    : pathname === "/tasks" ? "sw-section sw-catalog sw-reward-catalog" : "sw-section sw-catalog";
  return <div className="sw-home"><WebsiteHeader /><main id="sw-main" className={mainClass}><Outlet /></main><WebsiteFooter /></div>;
}
