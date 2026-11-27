import { access, constants } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import puppeteer, { type Browser, type HTTPRequest } from "puppeteer-core";
import type { BrowserSearchPage, BrowserSearchRequest, WebFetch } from "./types.js";

const BROWSER_CLOSE_TIMEOUT_MS = 5_000;
const BROWSER_VIEWPORT = { width: 1365, height: 768, deviceScaleFactor: 1.25 };
const BROWSER_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const closeOperations = new WeakMap<Browser, Promise<void>>();

async function createNetworkSink(): Promise<Server> {
  const server = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return server;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    };
    function done() {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function untilAborted<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const pending = Promise.resolve().then(operation);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([pending, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

function closeBrowser(browser: Browser): Promise<void> {
  const existing = closeOperations.get(browser);
  if (existing) return existing;
  const closing = (async () => {
    let closed = false;
    const close = Promise.resolve().then(() => browser.close()).then(() => { closed = true; }, () => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([close, new Promise<void>(resolve => { timer = setTimeout(resolve, BROWSER_CLOSE_TIMEOUT_MS); })]);
    if (timer) clearTimeout(timer);
    if (!closed) {
      try { browser.process()?.kill("SIGKILL"); } catch { /* The owned Chromium process already exited. */ }
    }
  })();
  closeOperations.set(browser, closing);
  return closing;
}

/** Render only provider search pages; every browser request is fulfilled by the host's guarded fetch. */
export async function renderNativeSearchPage(
  request: BrowserSearchRequest,
  fetchHost: WebFetch,
  signal: AbortSignal,
): Promise<BrowserSearchPage> {
  signal.throwIfAborted();
  const requestController = new AbortController();
  const requestSignal = AbortSignal.any([signal, requestController.signal]);
  const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH
    ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/chromium");
  await access(executablePath, constants.X_OK);
  const sink = await createNetworkSink();
  const address = sink.address();
  if (!address || typeof address === "string") {
    await new Promise<void>(resolve => sink.close(() => resolve()));
    throw new Error("Native browser network sink unavailable");
  }

  let browser: Browser | undefined;
  let abortBrowser: (() => void) | undefined;
  try {
  const launch = puppeteer.launch({
      executablePath, headless: true,
      args: [
        "--no-sandbox", "--disable-setuid-sandbox", "--disable-blink-features=AutomationControlled", "--hide-scrollbars",
        `--proxy-server=http://127.0.0.1:${address.port}`, "--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-background-networking", "--disable-extensions",
      ],
      ignoreDefaultArgs: ["--enable-automation"],
    });
    void launch.then(opened => { if (signal.aborted) void closeBrowser(opened); }, () => undefined);
    browser = await Promise.race([
      launch,
      new Promise<never>((_resolve, reject) => {
        abortBrowser = () => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
        signal.addEventListener("abort", abortBrowser, { once: true });
        if (signal.aborted) abortBrowser();
      }),
    ]);
    signal.removeEventListener("abort", abortBrowser!);
    const activeBrowser = browser;
    abortBrowser = () => { void closeBrowser(activeBrowser); };
    signal.addEventListener("abort", abortBrowser, { once: true });
    signal.throwIfAborted();
    const page = await untilAborted(signal, () => activeBrowser.newPage());
    await untilAborted(signal, () => page.setViewport(BROWSER_VIEWPORT));
    await untilAborted(signal, () => page.setBypassServiceWorker(true));
    await untilAborted(signal, () => page.setCacheEnabled(false));
    await untilAborted(signal, () => page.evaluateOnNewDocument(() => {
      Object.defineProperty(Navigator.prototype, "webdriver", { get: () => undefined });
      Object.defineProperty(Navigator.prototype, "languages", { get: () => ["en-US", "en"] });
    }));
    const session = await untilAborted(signal, () => page.createCDPSession());
    await untilAborted(signal, () => session.send("Network.setUserAgentOverride", {
      userAgent: BROWSER_USER_AGENT, acceptLanguage: "en-US,en;q=0.9", platform: "MacIntel",
    }));
    await untilAborted(signal, () => session.send("Network.enable"));
    await untilAborted(signal, () => session.send("Network.setBlockedURLs", { urls: ["file:*", "ftp:*", "ws:*", "wss:*", "chrome:*", "devtools:*"] }));
    await untilAborted(signal, () => page.setRequestInterception(true));

    const pending = new Set<Promise<void>>();
    const respond = async (outbound: HTTPRequest): Promise<void> => {
      try {
        requestSignal.throwIfAborted();
        if (!/^https?:\/\//i.test(outbound.url())) {
          await outbound.abort("blockedbyclient");
          return;
        }
        const method = outbound.method();
        const body = method === "GET" || method === "HEAD" ? undefined : await outbound.fetchPostData();
        const response = await fetchHost(outbound.url(), {
          method,
          headers: outbound.headers(),
          ...(body !== undefined ? { body } : {}),
          signal: requestSignal,
        });
        if (response.url && response.url !== outbound.url()) {
          await outbound.respond({ status: 302, headers: { location: response.url } });
          return;
        }
        const headers: Record<string, string | string[]> = Object.fromEntries(response.headers);
        delete headers["content-encoding"];
        delete headers["content-length"];
        delete headers["transfer-encoding"];
        const cookies = response.headers.getSetCookie();
        if (cookies.length) headers["set-cookie"] = cookies;
        const confinement = "worker-src 'none'; connect-src http: https:; object-src 'none'; frame-src http: https:";
        headers["content-security-policy"] = headers["content-security-policy"]
          ? `${headers["content-security-policy"]}, ${confinement}` : confinement;
        const bytes = Buffer.from(await response.arrayBuffer());
        requestSignal.throwIfAborted();
        await outbound.respond({ status: response.status, headers, body: bytes });
      } catch {
        if (!outbound.isInterceptResolutionHandled()) await outbound.abort("blockedbyclient").catch(() => undefined);
      }
    };
    page.on("request", outbound => {
      const task = respond(outbound).finally(() => pending.delete(task));
      pending.add(task);
    });

    await untilAborted(signal, () => page.goto(request.homeUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }));
    signal.throwIfAborted();
    const attempts = request.provider === "mojeek" ? 2 : 1;
    let pageResult: BrowserSearchPage | undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const response = await untilAborted(signal, () => page.goto(request.url, { waitUntil: "domcontentloaded", timeout: 30_000 }));
      signal.throwIfAborted();
      if (request.provider === "mojeek") {
        const results = await untilAborted(signal, () => page.$("ul.results-standard li"));
        const checkbox = results ? null : await untilAborted(signal, () => page.$("altcha-widget input[type=checkbox]"));
        if (checkbox) {
          const navigation = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => null);
          await untilAborted(signal, () => checkbox.click());
          await untilAborted(signal, () => navigation);
          await untilAborted(signal, () => page.waitForSelector("ul.results-standard li", { timeout: 45_000 })).catch(() => null);
        }
      } else {
        const selector = request.provider === "google" ? "a h3" : 'article[data-test-id="organic-result"]';
        await untilAborted(signal, () => page.waitForSelector(selector, { timeout: 10_000 })).catch(() => null);
      }
      signal.throwIfAborted();
      const html = await untilAborted(signal, () => page.content());
      pageResult = { html, status: response?.status() ?? 200, url: page.url() };
      const robotPage = request.provider === "mojeek"
        && /altcha-widget|captcha-wrap|sending automated queries/i.test(html)
        && !html.includes("results-standard");
      if (!robotPage || attempt === attempts - 1) break;
      await wait(1_000, signal);
    }
    return pageResult!;
  } finally {
    requestController.abort();
    if (abortBrowser) signal.removeEventListener("abort", abortBrowser);
    if (browser) await closeBrowser(browser);
    await new Promise<void>(resolve => sink.close(() => resolve()));
    signal.throwIfAborted();
  }
}
