import { afterEach, describe, expect, it, vi } from "vitest";
import { oauthCallbackUrl, oauthCookieName } from "./oauth-handoff.js";
import { publicSub2apiUrl, resolveSub2apiUrl } from "./sub2api-url.js";

describe("OAuth callback origin", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("浏览器授权使用公开地址，后端仍使用原服务地址", async () => {
    vi.stubEnv("SKOOB_SUB2API_URL", "http://sub2api:8080");
    vi.stubEnv("SKOOB_SUB2API_PUBLIC_URL", "http://127.0.0.1:8080/");
    const loadProjectConfig = async () => ({} as never);
    const internal = await resolveSub2apiUrl(loadProjectConfig);
    expect(internal).toBe("http://sub2api:8080");
    expect(publicSub2apiUrl(internal)).toBe("http://127.0.0.1:8080");
  });

  it("未单独配置浏览器地址时沿用原地址", () => {
    vi.stubEnv("SKOOB_SUB2API_PUBLIC_URL", "");
    expect(publicSub2apiUrl("https://gaotk.com")).toBe("https://gaotk.com");
  });
  it("keeps authorization cookies separate on the same localhost hostname", () => {
    const local = { SKOOB_DEV_DATA_SOURCES: "1", SKOOB_DATA_SOURCE: "local" };
    const online = { SKOOB_DEV_DATA_SOURCES: "1", SKOOB_DATA_SOURCE: "online" };
    for (const name of ["skoob_oauth_state", "skoob_oauth_return", "skoob_oauth_browser"]) {
      expect(oauthCookieName(name, local)).not.toBe(oauthCookieName(name, online));
      expect(oauthCookieName(name, {})).toBe(name);
    }
  });
  it("follows the local server port and hostname despite stale split-dev configuration", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(oauthCallbackUrl(`http://${host}:9002/api/v1/account/oauth/start`, "http://127.0.0.1:4579"))
        .toBe(`http://${host}:9002/api/v1/account/oauth/callback`);
    }
  });

  it("preserves the configured public callback behind a reverse proxy", () => {
    expect(oauthCallbackUrl("http://127.0.0.1:4579/api/v1/account/oauth/start", "https://skoob.cc/"))
      .toBe("https://skoob.cc/api/v1/account/oauth/callback");
  });

  it("uses the request origin when there is no public base", () => {
    expect(oauthCallbackUrl("http://localhost:9002/api/v1/account/oauth/start", ""))
      .toBe("http://localhost:9002/api/v1/account/oauth/callback");
  });
});
