import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { SiteHomePage } from "./SiteHomePage";

const wall = vi.hoisted(() => vi.fn((..._args: unknown[]) => ({ ready: true })));
vi.mock("../components/BlockWallBackground", () => ({ useBlockWall: wall }));
vi.mock("../components/FluidFire", () => ({ FluidFire: ({ variant }: { variant?: string }) => <canvas data-testid="fire" data-variant={variant} /> }));
vi.mock("../components/SiteWorkbenchShowcase", () => ({ SiteWorkbenchShowcase: () => null }));
vi.mock("../hooks/use-plans-catalog", () => ({ usePlansCatalog: () => ({ plans: [] }) }));
vi.mock("../hooks/use-reduced-motion", () => ({ prefersReducedMotion: () => true }));
vi.mock("../hooks/use-drag-scroll", () => ({ useDragScroll: () => ({ current: null }) }));

afterEach(() => { vi.unstubAllGlobals(); wall.mockClear(); localStorage.clear(); });

it("uses the shared system theme for the website, wall and fire without changing the preference on navigation", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let dark = false;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", () => ({ get matches() { return dark; }, addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ authors: [] }) }));
  const host = document.createElement("div");document.body.append(host);const root = createRoot(host);
  try {
    await act(async () => root.render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><I18nProvider><SiteHomePage /></I18nProvider></MemoryRouter>));
    expect(host.querySelector(".nova-runtime")?.classList.contains("dark")).toBe(false);
    expect(wall.mock.calls.at(-1)?.[3]).toMatchObject({ variant: "light" });
    expect(host.querySelector('[data-testid="fire"]')?.getAttribute("data-variant")).toBe("light");
    await act(async () => { dark = true; listeners.forEach(fn => fn()); });
    expect(host.querySelector(".nova-runtime")?.classList.contains("dark")).toBe(true);
    expect(wall.mock.calls.at(-1)?.[3]).toMatchObject({ variant: "dark" });
    expect(host.querySelector('[data-testid="fire"]')?.getAttribute("data-variant")).toBe("dark");
    expect(localStorage.getItem("v2-theme-preference")).toBeNull();
  } finally { await act(async () => root.unmount());host.remove(); }
});
