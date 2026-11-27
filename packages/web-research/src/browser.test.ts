import { beforeEach, describe, expect, it, vi } from "vitest";

const puppeteerLaunch = vi.hoisted(() => vi.fn());
vi.mock("puppeteer-core", () => ({ default: { launch: puppeteerLaunch } }));

import { renderNativeSearchPage } from "./browser.js";

function browserHarness(html = "<html>ok</html>") {
  let onRequest: ((request: any) => void) | undefined;
  const page = {
    setViewport: vi.fn(async () => undefined),
    setBypassServiceWorker: vi.fn(async () => undefined),
    setCacheEnabled: vi.fn(async () => undefined),
    createCDPSession: vi.fn(async () => ({ send: vi.fn(async () => undefined) })),
    setRequestInterception: vi.fn(async () => undefined),
    evaluateOnNewDocument: vi.fn(async () => undefined),
    on: vi.fn((event: string, callback: (request: any) => void) => { if (event === "request") onRequest = callback; }),
    goto: vi.fn(async (url: string) => {
      if (url.includes("/search")) onRequest?.(outboundRequest("https://example.org/slow.js"));
      return { status: () => 200 };
    }),
    waitForSelector: vi.fn(async () => undefined),
    content: vi.fn(async () => html),
    url: vi.fn(() => "https://google.com/search?q=story"),
    $: vi.fn(async () => null),
  };
  const browser = { newPage: vi.fn(async () => page), close: vi.fn(async () => undefined), process: vi.fn(() => null) };
  puppeteerLaunch.mockResolvedValue(browser);
  return { page, browser };
}

function outboundRequest(url: string) {
  return {
    url: () => url,
    method: () => "GET",
    headers: () => ({}),
    isInterceptResolutionHandled: () => false,
    abort: vi.fn(async () => undefined),
    respond: vi.fn(async () => undefined),
  };
}

describe("native search-page browser", () => {
  beforeEach(() => {
    puppeteerLaunch.mockReset();
    vi.stubEnv("PUPPETEER_EXECUTABLE_PATH", process.execPath);
  });

  it("confines browser networking to the host fetch and returns rendered HTML", async () => {
    const { browser } = browserHarness();
    const fetchHost = vi.fn(async () => new Response("resource"));
    const result = await renderNativeSearchPage({
      provider: "google", homeUrl: "https://google.com/", url: "https://google.com/search?q=story",
    }, fetchHost, new AbortController().signal);

    expect(result).toMatchObject({ html: "<html>ok</html>", status: 200, url: "https://google.com/search?q=story" });
    expect(fetchHost).toHaveBeenCalledWith("https://example.org/slow.js", expect.objectContaining({ method: "GET", signal: expect.any(AbortSignal) }));
    expect(browser.close).toHaveBeenCalledOnce();
    const options = puppeteerLaunch.mock.calls[0]![0];
    expect(options.args).toContain("--disable-quic");
    expect(options.args.some((arg: string) => arg.startsWith("--proxy-server=http://127.0.0.1:"))).toBe(true);
  });

  it("blocks non-HTTP browser requests before they reach host fetch", async () => {
    const { page } = browserHarness();
    page.goto.mockImplementation(async (url: string) => {
      if (url.includes("/search")) {
        const request = outboundRequest("file:///etc/passwd");
        page.on.mock.calls.at(-1)?.[1](request);
        await Promise.resolve();
        expect(request.abort).toHaveBeenCalledWith("blockedbyclient");
      }
      return { status: () => 200 };
    });
    const fetchHost = vi.fn(async () => new Response("unexpected"));
    await renderNativeSearchPage({
      provider: "google", homeUrl: "https://google.com/", url: "https://google.com/search?q=story",
    }, fetchHost, new AbortController().signal);
    expect(fetchHost).not.toHaveBeenCalled();
  });

  it("returns without draining an unresponsive host resource request and aborts it on teardown", async () => {
    browserHarness();
    let resourceSignal: AbortSignal | undefined;
    const fetchHost = vi.fn((_input, init?: RequestInit) => {
      resourceSignal = init?.signal as AbortSignal;
      return new Promise<Response>(() => undefined);
    });
    const result = await renderNativeSearchPage({
      provider: "google", homeUrl: "https://google.com/", url: "https://google.com/search?q=story",
    }, fetchHost, new AbortController().signal);
    expect(result.html).toBe("<html>ok</html>");
    expect(resourceSignal?.aborted).toBe(true);
  });

  it("cancels a never-resolving browser page setup call", async () => {
    const { browser, page } = browserHarness();
    browser.newPage.mockImplementation(() => new Promise<any>(() => undefined));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(renderNativeSearchPage({
      provider: "google", homeUrl: "https://google.com/", url: "https://google.com/search?q=story",
    }, vi.fn(async () => new Response("resource")), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(browser.close).toHaveBeenCalledOnce();
    expect(page.goto).not.toHaveBeenCalled();
  });

  it("kills the owned Chromium process if browser close never settles", async () => {
    const { browser } = browserHarness();
    const kill = vi.fn();
    browser.process.mockReturnValue({ kill });
    browser.close.mockImplementation(() => new Promise<void>(() => undefined));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(renderNativeSearchPage({
      provider: "google", homeUrl: "https://google.com/", url: "https://google.com/search?q=story",
    }, vi.fn(async () => new Response("resource")), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(kill).toHaveBeenCalledWith("SIGKILL");
  }, 7000);

  it("retries a Mojeek ALTCHA page once before returning the last page", async () => {
    const { page } = browserHarness("<html><body>altcha-widget CAPTCHA</body></html>");
    const goto = page.goto;
    page.goto = vi.fn(async (url: string) => {
      if (url.includes("/search")) return { status: () => 200 };
      return goto(url);
    });
    const result = await renderNativeSearchPage({
      provider: "mojeek", homeUrl: "https://www.mojeek.de/", url: "https://www.mojeek.de/search?q=story",
    }, vi.fn(async () => new Response("resource")), new AbortController().signal);
    expect(page.goto).toHaveBeenCalledTimes(3);
    expect(result.html).toContain("altcha-widget");
  });
});
