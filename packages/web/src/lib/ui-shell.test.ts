// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { resolveUiShell, uiShellHref } from "./ui-shell";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); window.history.replaceState(null, "", "/"); });

it("an ordinary browser uses the web composition at every width", () => {
  for (const width of [390, 1546, 2560]) {
    vi.stubGlobal("innerWidth", width);
    expect(resolveUiShell()).toBe("web");
  }
});

it("the Tauri runtime marker selects the client composition", () => {
  vi.stubGlobal("isTauri", true);
  expect(resolveUiShell()).toBe("desktop");
});

it("local visual review can select the desktop composition", () => {
  vi.stubEnv("DEV", true);
  window.history.replaceState(null, "", "/create?previewShell=desktop");
  expect(resolveUiShell()).toBe("desktop");
});

it("a production browser cannot select a client shell with the preview query", () => {
  vi.stubEnv("DEV", false);
  window.history.replaceState(null, "", "/create?previewShell=desktop");
  expect(resolveUiShell()).toBe("web");
});

it("retains the local client shell across navigation without copying resource filters", () => {
  vi.stubEnv("DEV", true);
  expect(uiShellHref("/create", "?tianmo=book&previewShell=desktop")).toBe("/create?previewShell=desktop");
  expect(uiShellHref("/create?intent=deconstruct", "?previewShell=desktop")).toBe("/create?intent=deconstruct&previewShell=desktop");
  vi.stubEnv("DEV", false);
  expect(uiShellHref("/agents", "?previewShell=desktop")).toBe("/agents");
});
