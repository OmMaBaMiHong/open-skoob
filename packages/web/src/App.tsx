/** Website and DSH panel share the same business UI; the cloud website build silences the workbench entry. */
import { Routes, Route, Navigate, Outlet } from "react-router-dom";
import { ClientLoginGate } from "./components/ClientLoginGate";
import { useTheme } from "./hooks/use-theme";
import { PricingPage } from "./pages/PricingPage";
import { CloudAuthorizePage } from "./pages/CloudAuthorizePage";
import { workbenchRoutes } from "./WorkbenchRoutes";
import { websiteRoutes } from "./WebsiteRoutes";
import { ClientWebsiteRoute } from "./components/site/ClientWebsiteRoute";
import { isPlatformWebsite } from "./lib/platform-mode";
import { DesktopCompanion } from "./components/companion/DesktopCompanion";
import { WebsiteLayout } from "./components/site/WebsiteLayout";
import { PlatformTasksPage } from "./pages/PlatformTasksPage";

export function App({ website = true }: { website?: boolean }) {
  useTheme();
  return <><Routes>
    {website ? websiteRoutes() : <>
      <Route path="/" element={<Navigate to="/create" replace />} />
      {["/site/*", "/resources"].map(path => <Route key={path} path={path} element={<ClientWebsiteRoute />} />)}
    </>}
    <Route element={<WebsiteLayout />}><Route path="/tasks" element={<PlatformTasksPage />} /></Route>
    {workbenchRoutes({ includeKnowledgeGraph: !website || !isPlatformWebsite })}
    <Route element={<ClientLoginGate><Outlet /></ClientLoginGate>}>
      <Route path="/pricing" element={<PricingPage />} />
    </Route>
    <Route path="/site/connect" element={<CloudAuthorizePage />} />
    <Route path="*" element={<Navigate to={isPlatformWebsite ? "/" : "/create"} replace />} />
  </Routes><DesktopCompanion /></>;
}
