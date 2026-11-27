// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ExecutionPulse } from "./ExecutionPulse";

it("keeps elapsed time when a real activity update replaces the line", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ExecutionPulse running message="正在读取材料" />));
    await act(async () => vi.advanceTimersByTime(4000));
    expect(host.querySelector("small")?.textContent).toBe("4 秒");
    await act(async () => root.render(<ExecutionPulse running message="正在解析章节" />));
    expect(host.querySelector("small")?.textContent).toBe("4 秒");
    expect(host.querySelector(".execution-pulse-text")?.textContent).toBe("正在解析章节");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});
