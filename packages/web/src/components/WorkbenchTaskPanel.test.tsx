// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { WorkbenchTaskPanel } from "./WorkbenchTaskPanel";

it("preserves the writing task panel's anchor placement, dismissal and focus return", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"), anchor = document.createElement("button"), root = createRoot(host);
  document.body.append(host, anchor);
  anchor.getBoundingClientRect = () => ({ x: 560, y: 200, left: 560, top: 200, width: 40, height: 28, right: 600, bottom: 228, toJSON() {} });
  const close = vi.fn();
  try {
    await act(async () => root.render(<WorkbenchTaskPanel open anchor={anchor} onClose={close}>原写书任务</WorkbenchTaskPanel>));
    const panel = document.querySelector<HTMLElement>('[role="dialog"][aria-label="创作任务"]')!;
    expect(panel.style.width).toBe("400px"); expect(panel.style.left).toBe("200px");
    expect(panel.textContent).toContain("原写书任务");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(close).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(anchor);
  } finally { await act(async () => root.unmount()); host.remove(); anchor.remove(); vi.unstubAllGlobals(); }
});
