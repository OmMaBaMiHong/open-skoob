/**
 * 桌面授权登录链路（P0 密钥封堵，2026-10-12，客户端零 secret）：
 *   start 直连云端——cloudOrigin 由本机 /account/status 下发，拿不到回落官网默认值；
 *   returnTo 固定云端 own origin（白名单只认它，桌面流程不回跳页面，深链聚焦代替）；
 *   轮询走带 /api/v1/account 前缀的完整路径（短路径曾让桌面登录从未领到过交接码：
 *   SPA fallback 回 200 + HTML，res.ok 恒真而解析 JSON 必错，空转 10 分钟静默失败）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { startOAuthLogin } from "./account";
import { clearAuth, readAuth } from "./auth-storage";

const CHALLENGE = /^[a-f0-9]{64}$/u;
const tauriWindow = window as unknown as { isTauri?: boolean };

/** 收集系统浏览器打开的地址与本机轮询地址；status 按需下发云端源（null = 本机问不到）。 */
function stubDesktopEnvironment(cloudOrigin: string | null) {
  const opened: string[] = [];
  const polled: string[] = [];
  vi.spyOn(window, "open").mockImplementation((url?: string | URL) => { opened.push(String(url)); return null; });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/v1/account/status")) {
      return cloudOrigin === null ? new Response("", { status: 503 }) : Response.json({ loggedIn: false, cloudOrigin });
    }
    polled.push(url);
    return Response.json({ waiting: true });
  }));
  return { opened, polled };
}

describe("桌面端 OAuth 登录链路", () => {
  afterEach(() => {
    clearAuth();
    sessionStorage.removeItem("skoob.oauth.verifier");
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete tauriWindow.isTauri;
  });

  it.each(["http://localhost:9002", "http://127.0.0.1:9002"])("统一网页登录保持当前来源 %s", async (origin) => {
    vi.stubGlobal("crypto", webcrypto);
    const returnTo = `${origin}/create`;
    const location = { origin, href: returnTo };
    vi.stubGlobal("window", { location, dispatchEvent: () => true });

    await startOAuthLogin();

    const start = new URL(location.href);
    expect(start.origin).toBe(origin);
    expect(start.pathname).toBe("/api/v1/account/oauth/start");
    expect(start.searchParams.get("returnTo")).toBe(returnTo);
    expect(start.searchParams.get("challenge")).toMatch(CHALLENGE);
  });

  it("自定义云端同时用于 start 与 returnTo，授权后保存登录态", async () => {
    vi.stubGlobal("crypto", webcrypto);
    vi.useFakeTimers();
    const { opened } = stubDesktopEnvironment("https://cloud.example");
    tauriWindow.isTauri = true;
    await startOAuthLogin();
    expect(new URL(opened[0]!).searchParams.get("returnTo")).toBe("https://cloud.example/");
    const verifier = sessionStorage.getItem("skoob.oauth.verifier");
    vi.stubGlobal("fetch", vi.fn(async (input, init) => {
      if (String(input).includes("desktop-poll")) return Response.json({ code: "handoff" });
      expect(JSON.parse(String(init.body))).toEqual({ code: "handoff", verifier });
      return Response.json({ token: "qa-only", userId: "7" });
    }));
    await vi.advanceTimersByTimeAsync(1600);
    expect(readAuth()).toEqual({ token: "qa-only", userId: "7" });
    expect(sessionStorage.getItem("skoob.oauth.verifier")).toBeNull();
  });

  it("断网及时给出桌面错误提示，重试不会让旧轮询消费新登录", async () => {
    vi.stubGlobal("crypto", webcrypto);
    vi.useFakeTimers();
    stubDesktopEnvironment("https://skoob.cc");
    tauriWindow.isTauri = true;
    const errors: string[] = [];
    const listener = (event: Event) => errors.push((event as CustomEvent<string>).detail);
    window.addEventListener("skoob:oauth-error", listener);
    try {
      await startOAuthLogin();
      await startOAuthLogin();
      const fetcher = vi.fn().mockRejectedValue(new TypeError("network offline"));
      vi.stubGlobal("fetch", fetcher);
      await vi.advanceTimersByTimeAsync(1600);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("重新授权");
      expect(readAuth()).toBeNull();
    } finally { window.removeEventListener("skoob:oauth-error", listener); }
  });

  it.each(["desktop-poll", "exchange"])("重试后忽略上一次 %s 的迟到响应", async (stage) => {
    vi.stubGlobal("crypto", webcrypto);
    vi.useFakeTimers();
    stubDesktopEnvironment("https://skoob.cc");
    tauriWindow.isTauri = true;
    await startOAuthLogin();
    let complete!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { complete = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("/status")) return Response.json({ cloudOrigin: "https://skoob.cc" });
      if (url.includes(stage)) return pending;
      return Response.json(url.includes("desktop-poll") ? { code: "old-handoff" } : { token: "old-token", userId: "old-user" });
    }));
    await vi.advanceTimersByTimeAsync(1500);
    await startOAuthLogin();
    const currentVerifier = sessionStorage.getItem("skoob.oauth.verifier");
    complete(Response.json(stage === "desktop-poll" ? { code: "old-handoff" } : { token: "old-token", userId: "old-user" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(readAuth()).toBeNull();
    expect(sessionStorage.getItem("skoob.oauth.verifier")).toBe(currentVerifier);
  });

  it("Tauri：start 直连云端、returnTo 固定云端首页、轮询走带前缀的完整路径", async () => {
    vi.stubGlobal("crypto", webcrypto); // jsdom 的 crypto 没有 subtle，换 Node 的 webcrypto
    vi.useFakeTimers();
    const { opened, polled } = stubDesktopEnvironment("https://skoob.cc");
    tauriWindow.isTauri = true;

    await startOAuthLogin("http://127.0.0.1:9002/create");
    await vi.advanceTimersByTimeAsync(1600); // 轮询间隔 1500ms，第一跳即发出

    expect(opened).toHaveLength(1);
    const start = new URL(opened[0]!);
    expect(start.origin).toBe("https://skoob.cc");
    expect(start.pathname).toBe("/api/v1/account/oauth/start");
    expect(start.searchParams.get("desktop")).toBe("1");
    // 白名单只认云端 own origin；桌面流程不回跳页面（授权成功页 + 深链聚焦代替）
    expect(start.searchParams.get("returnTo")).toBe("https://skoob.cc/");
    expect(start.searchParams.get("challenge")).toMatch(CHALLENGE);

    expect(polled).toHaveLength(1);
    const poll = new URL(polled[0]!, window.location.origin);
    expect(poll.pathname).toBe("/api/v1/account/oauth/desktop-poll");
    expect(poll.searchParams.get("challenge")).toMatch(CHALLENGE);
  });

  it("云端地址问不到时回落官网默认值", async () => {
    vi.stubGlobal("crypto", webcrypto);
    vi.useFakeTimers();
    const { opened } = stubDesktopEnvironment(null);
    tauriWindow.isTauri = true;

    await startOAuthLogin();
    expect(opened).toHaveLength(1);
    expect(new URL(opened[0]!).origin).toBe("https://skoob.cc");
  });
});
