/**
 * 开发预览（临时，验收后删除）：在真实 vite 管线 + 真实 global.css 里
 * 渲染 WorkbenchPage 顶栏的两个角色图标（WbTopIcons），供浏览器实测。
 * 不进入任何路由与产品页面。
 */
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import "./styles/tokens.css";
import "./styles/global.css";
import { LiaoyuanToggle, TuiyanBadge, TheaterMasks } from "./components/WbTopIcons";

const RAIL = ["意图卡", "世界观生成", "书名与简介", "全书大纲", "卷与循环", "章节正文"];

function Preview() {
  const [on, setOn] = useState(true);
  return (
    <MemoryRouter>
      <div style={{ padding: 24, display: "grid", gap: 18 }}>
        <button
          type="button"
          onClick={() => {
            const el = document.documentElement;
            el.dataset.theme = el.dataset.theme === "dark" ? "light" : "dark";
          }}
          style={{ justifySelf: "start", fontSize: 12, padding: "6px 12px", cursor: "pointer" }}
        >
          深浅切换
        </button>

        <div className="wb">
          <header className="wb-top">
            <LiaoyuanToggle on={on} disabled={false} onChange={setOn} />
            <TuiyanBadge visible />
            <div className="wb-brand">铸造一个世界</div>
            <nav className="wb-rail">
              {RAIL.map((name, i) => (
                <div key={name} className={`wb-rail-step ${i < 4 ? "is-done" : i === 4 ? "is-active" : ""}`}>
                  <span className="wb-rail-dot">{i < 4 ? "完" : i + 1}</span>
                  <span className="wb-rail-name">{name}</span>
                </div>
              ))}
            </nav>
            <div className="wb-top-right">
              <button type="button" className="wb-switch wb-status-link">
                <span role="status">运行中</span>
              </button>
              <span className="wb-progress">4 / 6</span>
              <TheaterMasks to="/conversation/preview" />
            </div>
          </header>
        </div>

        <div style={{ fontSize: 12, color: "var(--muted)" }}>
          第一颗 = 点亮的「燎原」（小火人活蹦乱跳）；点它看熄火态（灰、耷拉、zzz）；
          右边「剧场」的三张脸谱每 2.8 秒变一次脸。悬停两个图标，说明立刻出现。
        </div>
      </div>
    </MemoryRouter>
  );
}

createRoot(document.getElementById("root")!).render(<Preview />);
