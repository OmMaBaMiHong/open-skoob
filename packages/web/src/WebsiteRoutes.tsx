import { Route, Navigate } from "react-router-dom";
import { useMembership } from "./hooks/use-membership";
import { readAuth } from "./lib/auth-storage";
import { resolveUiShell, uiShellHref } from "./lib/ui-shell";
import { KnowledgeGraphPage } from "./pages/KnowledgeGraphPage";
import { PlatformResourcesPage } from "./pages/PlatformResourcesPage";
import { SiteMarketingPage as SiteHomePage } from "./pages/SiteMarketingPage";
import { SiteDocsPage } from "./pages/SiteDocsPage";
import { WebsiteLayout } from "./components/site/WebsiteLayout";
import { isPlatformWebsite } from "./lib/platform-mode";

/**
 * 根路径分流（老板 2026-10-07 拍板）：没登录的网页访客看官网，登录的直接进创作台。
 * 桌面壳不落官网（登录闸在 AppLayout 里，根路径不在其内，须自己让路）。
 * 本机有令牌时先空屏等登录态，避免登录用户闪一帧官网；纯访客立即出官网。
 */
function RootRoute() {
  const membership = useMembership();
  // 不用 useUiShell()：Provider 挂在 AppLayout 内部，根路径在它外面读到的恒为 "web"，
  // 直接调纯函数 resolveUiShell()（Tauri 标记 / dev 预览参数）；跳转经 uiShellHref
  // 把 previewShell 参数带上，dev 预览才不会在落点丢壳。
  if (resolveUiShell() === "desktop") {
    return <Navigate to={uiShellHref("/create", window.location.search)} replace />;
  }
  if (membership.loading) return readAuth() ? null : <SiteHomePage />;
  if (membership.loggedIn) return <Navigate to="/create" replace />;
  return <SiteHomePage />;
}


/** Website pages are assembled separately from the shared business workbench. */
export function websiteRoutes() {
  return <>
    <Route path="/" element={<RootRoute />} />
    <Route element={<WebsiteLayout />}>
      <Route path="/resources" element={<PlatformResourcesPage />} />
      {isPlatformWebsite && <Route path="/knowledge-graph" element={<KnowledgeGraphPage />} />}
    </Route>
    <Route path="/site" element={<SiteHomePage />} />
    <Route path="/site/docs" element={<SiteDocsPage />} />
    <Route path="/site/docs/:docId" element={<SiteDocsPage />} />
  </>;
}
