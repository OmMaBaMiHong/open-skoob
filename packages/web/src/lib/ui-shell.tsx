import { createContext, useContext } from "react";

export type UiShell = "web" | "desktop";
export const UiShellContext = createContext<UiShell>("web");
export const useUiShell = () => useContext(UiShellContext);

/** Keep local client review in its shell after navigation and refresh. */
export function uiShellHref(to: string, search = ""): string {
  if (!import.meta.env.DEV || new URLSearchParams(search).get("previewShell") !== "desktop") return to;
  const [path, query = ""] = to.split("?");
  const params = new URLSearchParams(query);
  params.set("previewShell", "desktop");
  return `${path}?${params.toString()}`;
}

/** Same marker used by Tauri's isTauri(); screen width does not select the client shell. */
export function resolveUiShell(): UiShell {
  if (Boolean((globalThis as typeof globalThis & { isTauri?: boolean }).isTauri)) return "desktop";
  // Local visual acceptance can reproduce both approved compositions in a browser.
  if (import.meta.env.DEV && typeof window !== "undefined" && new URLSearchParams(window.location.search).get("previewShell") === "desktop") return "desktop";
  return "web";
}
