/** Shared workbench route assembly. */
import { Route, Navigate, Outlet } from "react-router-dom";
import { AppLayout } from "./components/AppLayout";
import { RequireLogin } from "./components/RequireLogin";
import { ClientLoginGate } from "./components/ClientLoginGate";
import { CreateHomePage } from "./pages/CreateHomePage";
import { AgentConversationPage } from "./pages/AgentConversationPage";
import { WorkbenchPage } from "./pages/WorkbenchPage";
import { WorkbenchGraphPage } from "./pages/WorkbenchGraphPage";
import { ConversationRoute } from "./pages/ConversationRoute";
import { SharedTheaterPage } from "./pages/SharedTheaterPage";
import { InvitePage } from "./pages/InvitePage";
import { SharedDeconstructionLandingPage as SharedDeconstructionPage } from "./pages/SharedWorkLandingPage";
import { SharedBookLandingPage as SharedBookPage } from "./pages/SharedWorkLandingPage";
import { SharedLibraryWorkPage } from "./pages/SharedLibraryWorkPage";
import { FilmHomePage } from "./pages/FilmHomePage";
import { FilmPlayerPage } from "./pages/FilmPlayerPage";
import { AutoMode } from "./pages/AutoMode";
import { AgentsPage } from "./pages/AgentsPage";
import { AddAgentPage } from "./pages/AddAgentPage";
import { SettingsPage } from "./pages/SettingsPage";
import { CoversPage } from "./pages/CoversPage";
import { LibraryPage } from "./pages/LibraryPage";
import { LibraryTemplatePage, LibraryTemplatesPage } from "./pages/LibraryTemplatesPage";
import { OpenBookPage } from "./pages/OpenBookPage";
import { BookDetailPage } from "./pages/BookDetailPage";
import { ShortStoryPage } from "./pages/ShortStoryPage";
import { DeconstructionPage } from "./pages/DeconstructionPage";
import { DeconstructionSessionPage } from "./pages/DeconstructionSessionPage";
import { KnowledgeGraphPage } from "./pages/KnowledgeGraphPage";
import { DeAiPage } from "./pages/DeAiPage";
import { ScanPage } from "./pages/ScanPage";
import { ModelEvalPage } from "./pages/ModelEvalPage";
import { ModelEvalDetailPage } from "./pages/ModelEvalDetailPage";
import { DashboardPage } from "./pages/DashboardPage";
import { ProjectSettingsPage } from "./pages/ProjectSettingsPage";
import { TruthFilesPage } from "./pages/TruthFilesPage";


function SettingsLayout() { return <Outlet />; }

/** Shared business routes for the website and the native DSH plugin. */
export function workbenchRoutes({ includeKnowledgeGraph = true } = {}) {
  return <>
      {/* 分享页：网页端公开只读（在登录闸门外）；客户端（desktop 壳）由 ClientLoginGate 全局拦到登录页 */}
      <Route element={<ClientLoginGate><Outlet /></ClientLoginGate>}>
        <Route path="/share/:token" element={<SharedTheaterPage />} />
        <Route path="/share/decon/:token" element={<SharedDeconstructionPage />} />
        <Route path="/share/book/:token" element={<SharedBookPage />} />
        <Route path="/share/work/:kind/:token" element={<SharedLibraryWorkPage />} />
      </Route>

      {/* 创作首页本身公开可浏览（产品流程：点真正的创作动作时才拦登录，
          拦截点在 CreateHomePage 的发送动作里，直接跳中转站授权页） */}
      <Route element={<AppLayout />}>
        <Route path="/create" element={<CreateHomePage />} />
        <Route path="/library/templates" element={<LibraryTemplatesPage />} />
        <Route path="/library/templates/:templateId" element={<LibraryTemplatePage />} />
        {/* 模型评测工作台 — 公共数据，不锁登录。 */}
        <Route path="/model-eval" element={<ModelEvalPage />} />
        <Route path="/model-eval/:slug" element={<ModelEvalDetailPage />} />
        {/* 知识图谱：小说领域知识库的全库展示层，公开只读（与创作首页同一闸门策略） */}
        {includeKnowledgeGraph && <Route path="/knowledge-graph" element={<KnowledgeGraphPage />} />}
        <Route path="/deai" element={<DeAiPage />} />
        <Route path="/scan" element={<ScanPage />} />
      </Route>

      {/* 登录闸门：工作台其余路由都在闸内；/pricing 与 /site* 公开 */}
      <Route element={<AppLayout />}>
      <Route element={<RequireLogin><Outlet /></RequireLogin>}>
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/agent" element={<AgentConversationPage />} />
        <Route path="/agent/:sessionId" element={<AgentConversationPage />} />
        {/* 无 bookId：先走意图卡建书，确认后再带真 id 回到本路由 */}
        <Route path="/workbench" element={<WorkbenchPage />} />
        <Route path="/workbench/:bookId" element={<WorkbenchPage />} />
        {/* 写书侧独立图谱页：左侧「图谱档案」入口跳到这里 */}
        <Route path="/workbench/:bookId/graph" element={<WorkbenchGraphPage />} />
        <Route path="/auto" element={<AutoMode />} />
        <Route path="/auto/:bookId" element={<AutoMode />} />
        <Route path="/agents" element={<AgentsPage />} />
        <Route path="/agents/new" element={<AddAgentPage />} />
        <Route path="/covers" element={<CoversPage />} />
        <Route path="/library" element={<LibraryPage />} />
        <Route path="/library/:bookId/open" element={<OpenBookPage />} />
        <Route path="/library/:bookId" element={<BookDetailPage />} />
        {/* 短篇小说阅读页：一次性生成的成品，没有工作台 */}
        <Route path="/short/:shortId" element={<ShortStoryPage />} />
        {/* 共创邀请：登录后看清是哪本书、什么身份，再接受 */}
        <Route path="/invite/:token" element={<InvitePage />} />
        <Route path="/deconstruction" element={<LibraryPage initialTab="deconstruction" />} />
        <Route path="/deconstruction/:slug" element={<DeconstructionPage />} />
        <Route path="/deconstruction/session/:sessionId" element={<DeconstructionSessionPage />} />
        <Route path="/truth/:bookId" element={<TruthFilesPage />} />
        <Route path="/project-settings" element={<ProjectSettingsPage />} />

        {/* 设置直接打开模型配置，沿用子页的一排 Tab 导航。 */}
        <Route path="/settings" element={<SettingsLayout />}>
          <Route index element={<Navigate to="models" replace />} />
          <Route path="models" element={<SettingsPage tab="models" />} />
          <Route path="routing" element={<SettingsPage tab="routing" />} />
          <Route path="account" element={<SettingsPage tab="account" />} />
          <Route path="agent" element={<SettingsPage tab="agent" />} />
          <Route path="costs" element={<SettingsPage tab="costs" />} />
        </Route>
      </Route>
      </Route>

      {/* 剧场模式保留独立入口，布局内只显示一个浮动返回按钮 */}
      <Route element={<AppLayout />}>
      <Route element={<RequireLogin><Outlet /></RequireLogin>}>
        <Route path="/conversation" element={<ConversationRoute />} />
        <Route path="/conversation/:bookId" element={<ConversationRoute />} />
        {/* 互动影游：四种模式之一。运行时与剧场相反 —— 确定性状态机，播放零 LLM。 */}
        <Route path="/film" element={<FilmHomePage />} />
        <Route path="/film/:projectId" element={<FilmPlayerPage />} />
      </Route>
      </Route>

  </>;
}
