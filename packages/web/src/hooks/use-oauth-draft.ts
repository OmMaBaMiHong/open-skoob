import { useEffect, useRef } from "react";
import { API_ORIGIN } from "../lib/api-origin";
import { readAuth } from "../lib/auth-storage";
import { OAUTH_START_EVENT } from "../lib/account";

const storageKey = (page: string) => `skoob.oauth.draft:${API_ORIGIN}:${page}`;
export const DATA_SOURCE_NAVIGATION_EVENT = "skoob:data-source-navigation";
const sourceDraftKey = (page: string) => `${storageKey(page)}:owner:${readAuth()?.userId ?? "anonymous"}`;
export const HOME_NAVIGATION_EVENT = "skoob:home-navigation";
let navigationDraft: { page: string; owner: string | null; value: object } | null = null;

/** 同一标签页授权回跳的草稿；读取不删除，兼容 StrictMode 的重复初始化。 */
export function readOAuthDraft<T extends object>(page: string): Partial<T> | null {
  if (navigationDraft?.page === page && navigationDraft.owner === (readAuth()?.userId ?? null)) return navigationDraft.value as Partial<T>;
  try {
    const value = JSON.parse(sessionStorage.getItem(sourceDraftKey(page)) ?? sessionStorage.getItem(storageKey(page)) ?? "null");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/** 在授权或数据源跳转前保存当前输入；数据源草稿按当前账号保存。 */
export function useOAuthDraft(page: string, value: object, onError: (message: string) => void) {
  const current = useRef(value);
  current.current = value;
  useEffect(() => {
    if (navigationDraft?.page === page) navigationDraft = null;
    try { sessionStorage.removeItem(storageKey(page)); sessionStorage.removeItem(sourceDraftKey(page)); } catch { /* 没有草稿时仍可浏览。 */ }
    const save = (event: Event) => {
      if (readAuth()) return;
      try { sessionStorage.setItem(storageKey(page), JSON.stringify(current.current)); }
      catch {
        event.preventDefault();
        onError("草稿暂时无法保存，尚未跳转登录。请先备份输入，或减少附件后重试。");
      }
    };
    const switchSource = (event: Event) => {
      try { sessionStorage.setItem(sourceDraftKey(page), JSON.stringify(current.current)); }
      catch { event.preventDefault(); onError("草稿暂时无法保存，当前数据源未切换。请保留输入后重试。"); }
    };
    window.addEventListener(DATA_SOURCE_NAVIGATION_EVENT, switchSource);
    // SPA website round trips keep the existing snapshot in memory, scoped to its owner.
    const navigate = () => {
      navigationDraft = { page, owner: readAuth()?.userId ?? null, value: current.current };
      // Switching to another creation form must also survive a refresh there.
      try { sessionStorage.setItem(sourceDraftKey(page), JSON.stringify(current.current)); }
      catch { onError("当前浏览器不能持久保存草稿，刷新前请保留输入。"); }
    };
    window.addEventListener(OAUTH_START_EVENT, save);
    window.addEventListener(HOME_NAVIGATION_EVENT, navigate);
    return () => { window.removeEventListener(DATA_SOURCE_NAVIGATION_EVENT, switchSource); window.removeEventListener(OAUTH_START_EVENT, save); window.removeEventListener(HOME_NAVIGATION_EVENT, navigate); };
  }, [page, onError]);
}
