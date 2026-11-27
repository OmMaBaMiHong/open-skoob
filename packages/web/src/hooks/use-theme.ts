/** Global theme preference shared by every route, canvas and theme control. */
import { useCallback, useEffect, useState } from "react";
import { isPlatformWebsite } from "../lib/platform-mode";

export type Theme = "light" | "dark";
export type ThemePreference = Theme | "system";
const THEME_EVENT = "skoob:theme-changed";

/** 主题落点：DSH 面板里只改面板容器，绝不改宿主 documentElement。 */
function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  const panel = (globalThis as { __SKOOB_DSH_PANEL__?: boolean }).__SKOOB_DSH_PANEL__ === true
    ? document.querySelector<HTMLElement>(".skoob-web-panel")
    : null;
  (panel ?? document.documentElement).dataset.theme = theme;
}
const THEME_PREFERENCE_KEY = "v2-theme-preference";

function readPreference(): ThemePreference {
  // The old v2-theme also saved automatically detected colors, so it cannot
  // distinguish an explicit choice from the bug that stopped system following.
  // Leave that legacy value intact for rollback; default to system for this fix.
  const stored = localStorage.getItem(THEME_PREFERENCE_KEY);
  return stored === "light" || stored === "dark" ? stored : "system";
}

/** Used before React mounts so every route starts with the resolved theme. */
export function readStoredTheme(): Theme {
  // 官网品牌基准是暖纸白（首页批准稿），整站不做深色模式；复用组件靠根令牌取色，
  // 系统深色会把官网目录页染黑（2026-11-18 修复）。
  if (isPlatformWebsite) return "light";
  const preference = readPreference();
  // DSH 面板 = Skoob 自己的空间：品牌基准暖纸白，系统深色不作为默认（只有显式选择深色才深色）。
  if ((globalThis as { __SKOOB_DSH_PANEL__?: boolean }).__SKOOB_DSH_PANEL__ === true && preference === "system") return "light";
  return preference === "system"
    ? matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
    : preference;
}

function readThemeState() {
  return { preference: readPreference(), theme: readStoredTheme() };
}

export function useTheme(): {
  readonly theme: Theme;
  readonly preference: ThemePreference;
  readonly setTheme: (theme: ThemePreference) => void;
  readonly toggleTheme: () => void;
} {
  const [state, setState] = useState(readThemeState);

  useEffect(() => { applyTheme(state.theme); }, [state.theme]);

  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setState(readThemeState());
    mq.addEventListener("change", sync);
    window.addEventListener(THEME_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      mq.removeEventListener("change", sync);
      window.removeEventListener(THEME_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const setTheme = useCallback((preference: ThemePreference) => {
    // Only an explicit user choice is persisted, never a resolved system color.
    localStorage.setItem(THEME_PREFERENCE_KEY, preference);
    const next = readThemeState();
    applyTheme(next.theme);
    setState(next);
    window.dispatchEvent(new Event(THEME_EVENT));
  }, []);
  const toggleTheme = useCallback(() => {
    setTheme(readStoredTheme() === "dark" ? "light" : "dark");
  }, [setTheme]);

  return { ...state, setTheme, toggleTheme };
}
