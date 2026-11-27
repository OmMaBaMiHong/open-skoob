import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CreationCapabilityHero } from "./CreationCapabilityHero";

it("rotates without controls or mode resets, honors reduced motion, and clears timers", async () => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let changed!: () => void;
  const media = { matches: false, addEventListener: (_: string, callback: () => void) => { changed = callback; }, removeEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", () => media);
  const host = document.createElement("div");document.body.append(host);const root = createRoot(host);
  try {
    await act(async () => root.render(<CreationCapabilityHero />));
    expect(host.querySelectorAll("button")).toHaveLength(0);
    await act(async () => vi.advanceTimersByTime(3600));
    const heading = host.querySelector("h1")!;
    expect(heading.dataset.phase).toBe("typing");
    expect(heading.textContent!.length).toBeLessThan(heading.getAttribute("aria-label")!.length);
    const topic = heading.dataset.topic;
    await act(async () => root.render(<CreationCapabilityHero initialTopic={3} />));
    expect(heading.dataset.topic).toBe(topic);
    await act(async () => { media.matches = true; changed(); vi.advanceTimersByTime(20000); });
    expect(heading.dataset.topic).toBe(topic);
    expect(heading.dataset.phase).toBe("hold");
    await act(async () => { media.matches = false; changed(); vi.advanceTimersByTime(3600); });
    expect(heading.dataset.topic).not.toBe(topic);
  } finally {
    await act(async () => root.unmount());host.remove();
    expect(vi.getTimerCount()).toBe(0);vi.useRealTimers();vi.unstubAllGlobals();
  }
});
