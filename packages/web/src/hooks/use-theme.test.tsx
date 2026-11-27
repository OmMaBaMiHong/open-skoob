import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readStoredTheme, useTheme } from "./use-theme";

let root: Root;
let host: HTMLDivElement;
let dark: boolean;
let changes: Set<() => void>;
const preferenceKey = "v2-theme-preference";

function ThemeProbe({ name }: { name: string }) {
  const { theme, setTheme } = useTheme();
  return <section aria-label={name}><output>{theme}</output>
    <button onClick={() => setTheme("dark")}>dark</button>
    <button onClick={() => setTheme("light")}>light</button>
    <button onClick={() => setTheme("system")}>system</button>
  </section>;
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear(); dark = true; changes = new Set();
  vi.stubGlobal("matchMedia", () => ({ get matches() { return dark; },
    addEventListener: (_: string, listener: () => void) => changes.add(listener),
    removeEventListener: (_: string, listener: () => void) => changes.delete(listener),
  }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const mount = () => act(async () => root.render(<StrictMode><ThemeProbe name="wall" /><ThemeProbe name="menu" /></StrictMode>));
const system = (next: boolean) => act(async () => { dark = next; for (const listener of changes) listener(); });
const click = (text: string) => act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === text)!.click());
const themes = () => [...host.querySelectorAll("output")].map(x => x.textContent);

it("follows system changes after mounting without persisting a detected color", async () => {
  await mount(); expect(themes()).toEqual(["dark", "dark"]);
  expect(localStorage.getItem("v2-theme")).toBeNull();
  expect(localStorage.getItem(preferenceKey)).toBeNull();
  await system(false); expect(themes()).toEqual(["light", "light"]);
  expect(document.documentElement.dataset.theme).toBe("light");
  await system(true); expect(themes()).toEqual(["dark", "dark"]);
});

it("restores system mode instead of trusting an ambiguous old automatically saved dark value", async () => {
  localStorage.setItem("v2-theme", "dark"); dark = false;
  expect(readStoredTheme()).toBe("light");
  await mount(); expect(themes()).toEqual(["light", "light"]);
  expect(localStorage.getItem("v2-theme")).toBe("dark");
});

it("persists an explicit color and can return both mounted consumers to system mode", async () => {
  await mount(); await click("light");
  expect(localStorage.getItem(preferenceKey)).toBe("light");
  await system(true); expect(themes()).toEqual(["light", "light"]);
  await click("system"); expect(themes()).toEqual(["dark", "dark"]);
  await system(false); expect(themes()).toEqual(["light", "light"]);
});

it("restores explicit preference after a reload and follows changes made in another tab", async () => {
  localStorage.setItem(preferenceKey, "light");
  await mount(); expect(themes()).toEqual(["light", "light"]);
  await act(async () => { localStorage.setItem(preferenceKey, "dark"); window.dispatchEvent(new StorageEvent("storage", { key: preferenceKey })); });
  expect(themes()).toEqual(["dark", "dark"]);
  await act(async () => { localStorage.setItem(preferenceKey, "system"); window.dispatchEvent(new StorageEvent("storage", { key: preferenceKey })); });
  await system(false); expect(themes()).toEqual(["light", "light"]);
});
