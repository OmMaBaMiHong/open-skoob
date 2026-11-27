import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attemptClientLaunch } from "./launch-client";
import { CLIENT_DOWNLOAD_URL } from "./platform-mode";

describe("attemptClientLaunch", () => {
  let stub: { href: string };
  beforeEach(() => {
    vi.useFakeTimers();
    stub = { href: "http://localhost:5173/resources" };
    Object.defineProperty(window, "location", { value: stub, writable: true, configurable: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("downloads directly if launch does not transfer focus", () => {
    attemptClientLaunch("/create?tianmo=book&template=x");
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.getAttribute("href")).toBe(CLIENT_DOWNLOAD_URL);
      expect(this.hasAttribute("download")).toBe(true);
    });
    const frame = document.querySelector("iframe");
    expect(frame?.getAttribute("src")).toBe("skoob://open/create?tianmo=book&template=x");
    expect(frame?.style.display).toBe("none");
    expect(stub.href).toBe("http://localhost:5173/resources");
    expect(download).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(download).toHaveBeenCalledTimes(1);
    expect(document.querySelector("iframe")).toBeNull();
    expect(stub.href).toBe("http://localhost:5173/resources");
  });

  it.each(["blur", "visibilitychange"])("skips download after %s signals handoff", (event) => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    attemptClientLaunch("/create?tianmo=book&template=x");

    if (event === "blur") {
      window.dispatchEvent(new Event(event));
    } else {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event(event));
    }

    vi.advanceTimersByTime(2000);
    expect(download).not.toHaveBeenCalled();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("uses the latest deep link and downloads once on a repeat click", () => {
    attemptClientLaunch("/create?tianmo=genre&genre=%E7%8E%84%E5%B9%BB");
    expect(document.querySelector("iframe")?.getAttribute("src"))
      .toBe("skoob://open/create?tianmo=genre&genre=%E7%8E%84%E5%B9%BB");
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    attemptClientLaunch("/create?tianmo=agent");
    expect(document.querySelector("iframe")?.getAttribute("src")).toBe("skoob://open/create?tianmo=agent");
    vi.advanceTimersByTime(2000);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(download).toHaveBeenCalledTimes(1);
  });
});
