import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import type { ComponentType } from "react";
import { completeOAuthLogin } from "./lib/account";
import { I18nProvider } from "./i18n/index";
import { readStoredTheme } from "./hooks/use-theme";
import "./styles/tokens.css";
import "./styles/client-fonts.css";
import "./styles/global.css";
import "./styles/pages.css";
import "./styles/navigation-glass.css";
import "./styles/liquid-glass.css";
import "./styles/client-shell.css";
import "./styles/create-home-approved.css";
import { resolveUiShell } from "./lib/ui-shell";

// 启动即落主题：所有路由（含不挂 useTheme 的定价/登录闸）首帧就有正确的明暗。
document.documentElement.dataset.theme = readStoredTheme();

// 液态玻璃外观（评审期开关）：?ui=liquid 打开，?ui=classic 关闭，选择记在本机。
try {
  const ui = new URLSearchParams(location.search).get("ui");
  if (ui === "liquid" || ui === "classic") localStorage.setItem("skoob.ui", ui);
  // 客户端壳有自己的一套设计系统（styles/client-shell.css），液态玻璃只作用于网页端
  if (localStorage.getItem("skoob.ui") === "liquid" && resolveUiShell() !== "desktop") {
    document.documentElement.dataset.ui = "liquid";
    document.documentElement.id = "skoob-liquid"; // 控件规则的特异性锚点，见 styles/liquid-glass.css 头注
  }
} catch { /* 存储不可用时保持经典外观 */ }

// 先用浏览器绑定的一次性凭证换取令牌，再渲染依赖登录态的页面。
export function mountApplication(App: ComponentType) {
void completeOAuthLogin().then(() => {
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </I18nProvider>
  </StrictMode>
);
});

}
