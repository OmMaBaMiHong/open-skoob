// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { SettingsPage } from "./SettingsPage";
import { fetchServiceModels } from "../lib/api";
import { resetApiCacheIdentity } from "../lib/api-cache";
import { MODEL_CONFIG_CHANGED } from "../lib/model-choice";
vi.mock("../hooks/use-features", () => ({ useFeatureAllowed: () => true }));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (s: string) => s }) }));
vi.mock("../lib/account", () => ({ fetchAccountStatus: async () => ({}) }));
vi.mock("../components/ServiceQuickLinks", () => ({ ServiceQuickLinks: () => null }));
vi.mock("../lib/auth-storage", () => ({ readAuth: () => ({ userId: "fixture", token: "test" }), authHeaders: () => ({}), getVisitorId: () => "fixture", AUTH_CHANGED_EVENT: "test:auth" }));
let root: Root, host: HTMLDivElement;
let defaultModel: string, saved: Array<Record<string, unknown>>;
let persist = true;
let activeKey: string | null, connected: boolean, deepSeekAvailable: boolean;
const modelsFor = (key: string | null) => [
  ...(key !== "b" && deepSeekAvailable ? [{ id: "deepseek-flash", name: "DeepSeek" }] : []),
  { id: "other-model", name: "Other" },
];
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  defaultModel = "gpt-5.6-sol"; saved = []; persist = true;
  activeKey = "a"; connected = true; deepSeekAvailable = true;
  resetApiCacheIdentity();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url, "http://localhost");
    const path = parsed.pathname.replace("/api/v1", "");
    let body: unknown;
    if (path === "/services") body = { services: [{ service: "gaotk", label: "中转站", connected }] };
    else if (path === "/account/credentials/gateway") body = { keys: ["a", "b"].map(id => ({ id, name: id, last4: id, status: "active", expiresAt: null, selected: id === activeKey })) };
    else if (path === "/services/config" && init?.method === "PUT") {
      const patch = JSON.parse(init.body as string); saved.push(patch);
      if (persist && patch.defaultModel) { defaultModel = patch.defaultModel; activeKey = patch.gatewayKeyId; connected = true; }
      body = { ok: true };
    } else if (path === "/services/config") body = { service: "gaotk", defaultModel, services: [] };
    else if (path === "/project/default-model") body = { service: "gaotk", defaultModel };
    else if (path === "/project") body = {};
    else if (path.endsWith("/secret")) body = { configured: connected, last4: activeKey ?? "", upstreamId: activeKey };
    else if (path.endsWith("/models")) body = { models: modelsFor(parsed.searchParams.get("gatewayKeyId") ?? activeKey) };
    else if (path.endsWith("/test")) body = { ok: true, catalogSynced: true, selectedModel: "other-model", models: modelsFor(JSON.parse(init!.body as string).gatewayKeyId).reverse() };
    else throw new Error(`Unexpected request ${path}`);
    return new Response(JSON.stringify(body), { status: 200 });
  }));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const click = async (label: string) => {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  expect(button, label).toBeTruthy(); await act(async () => button!.click());
};
it("saves the chosen global model, replacing GPT rather than saving only connection fields or the probe model", async () => {
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  await click("DeepSeek");
  await click("保存并设为默认");
  expect(saved.at(-1)).toMatchObject({ service: "gaotk", defaultModel: "deepseek-flash" });
  expect(defaultModel).toBe("deepseek-flash");
  expect(host.textContent).toContain("全局默认模型已保存：deepseek-flash");
});
it("does not report success if the database readback still contains the old model", async () => {
  persist = false;
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  await click("DeepSeek"); await click("保存并设为默认");
  expect(host.textContent).toContain("全局默认模型未保存成功");
  expect(host.textContent).not.toContain("全局默认模型已保存");
});
it("requires a valid explicit choice instead of saving the unavailable old GPT or another probe model", async () => {
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  await click("保存并设为默认");
  expect(saved).toHaveLength(0);
  expect(host.textContent).toContain("请选择全局默认模型");
});

const selectKey = async (value: string) => {
  const select = host.querySelector<HTMLSelectElement>("#gateway-credential")!;
  await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
};
it("switches the real Key dropdown and saves that Key and model using only the bottom button", async () => {
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  expect([...host.querySelectorAll("button")].some(button => button.textContent?.includes("保存所选"))).toBe(false);
  await selectKey("b");
  expect(activeKey).toBe("a"); expect(saved).toHaveLength(0);
  expect(host.querySelector(".st-model-grid")?.textContent).not.toContain("DeepSeek");
  await click("测试连接");
  expect(activeKey).toBe("a"); expect(saved).toHaveLength(0);
  await click("Other"); await click("保存并设为默认");
  expect(saved.at(-1)).toMatchObject({ gatewayKeyId: "b", defaultModel: "other-model" });
  expect(activeKey).toBe("b");
  expect(host.textContent).toContain("Key b · 尾号 b");
  const refresh = host.querySelector<HTMLButtonElement>('[aria-label="刷新授权列表"]')!;
  await act(async () => refresh.click());
  expect(host.querySelector(".st-model-grid")?.textContent).toContain("Other");
});
it("lets an unconfigured user select a Key, load its models and save once", async () => {
  activeKey = null; connected = false;
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  expect(host.querySelector<HTMLSelectElement>("#gateway-credential")?.value).toBe("");
  await selectKey("b"); await click("Other"); await click("保存并设为默认");
  expect(activeKey).toBe("b"); expect(defaultModel).toBe("other-model");
});
it("ignores an older Key model response after the user switches to another Key", async () => {
  const normalFetch = globalThis.fetch;
  let finishOld!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (String(url).includes("/models?gatewayKeyId=a")) return new Promise<Response>(resolve => { finishOld = resolve; });
    return normalFetch(url, init);
  }));
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  await selectKey("b");
  await act(async () => finishOld(Response.json({ models: modelsFor("a") })));
  expect(host.querySelector(".st-model-grid")?.textContent).not.toContain("DeepSeek");
  expect(host.querySelector(".st-model-grid")?.textContent).toContain("Other");
});

it.each(["刷新授权列表", "测试连接", "刷新"])("%s syncs the workbench and drops an unavailable model", async label => {
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  expect((await fetchServiceModels("gaotk")).map(model => model.id)).toContain("deepseek-flash");
  expect((await fetchServiceModels("gaotk", false, "a")).map(model => model.id)).toContain("deepseek-flash");
  const changed = vi.fn();
  window.addEventListener(MODEL_CONFIG_CHANGED, changed);
  try {
    deepSeekAvailable = false;
    if (label === "刷新授权列表") {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="刷新授权列表"]')!.click());
    } else await click(label);
    expect(host.querySelector(".st-model-grid")?.textContent).not.toContain("DeepSeek");
    expect(changed).toHaveBeenCalledOnce();
    expect(await fetchServiceModels("gaotk")).toEqual(modelsFor("a"));
    expect(await fetchServiceModels("gaotk", false, "a")).toEqual(modelsFor("a"));
    expect(saved).toEqual([]);
  } finally { window.removeEventListener(MODEL_CONFIG_CHANGED, changed); }
});

it("uses the shared service form to save a video endpoint independently of the text default", async () => {
  const normalFetch = globalThis.fetch;
  const label = "MiniMax H3 · 租用 GPU";
  const model = { id: "minimax-h3-ref2v", name: label };
  const testRequests: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url, "http://localhost");
    if (parsed.pathname.endsWith("/services")) return Response.json({ services: [
      { service: "gaotk", label: "中转站", connected: true },
      { service: "local-h3", label, group: "custom", kind: "video", connected: true },
    ] });
    if (parsed.pathname.endsWith("/services/config") && (!init?.method || init.method === "GET")) {
      return Response.json({ service: "gaotk", defaultModel, services: [
        { service: "local-h3", name: label, baseUrl: "http://127.0.0.1:6006" },
      ] });
    }
    if (parsed.pathname.endsWith("/services/local-h3/models")) return Response.json({ models: [model] });
    if (parsed.pathname.endsWith("/services/local-h3/test")) {
      const payload = JSON.parse(init?.body as string);
      testRequests.push(payload);
      return Response.json({ ok: true, modelCount: 1, models: [model], detected: { baseUrl: payload.baseUrl } });
    }
    return normalFetch(url, init);
  }));
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  const machine = [...host.querySelectorAll<HTMLButtonElement>(".st-list button")].find(button => button.textContent?.trim() === label);
  expect(machine?.closest(".st-group")?.querySelector(".st-group-label")?.textContent).toBe("自定义");
  await click(label);
  const baseUrl = host.querySelector<HTMLInputElement>("#model-service-base-url")!;
  expect(baseUrl.value).toBe("http://127.0.0.1:6006");
  expect(host.querySelector<HTMLInputElement>("#model-service-protocol")?.value).toBe("ComfyUI");
  expect(host.querySelector("#global-default-model")).toBeNull();
  expect(host.querySelector(".st-model-grid")?.textContent).toContain(model.id);
  expect(host.textContent).not.toContain("查看视频模型");
  expect(host.textContent).not.toContain("自己的制作工程");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(baseUrl, "http://127.0.0.1:6007");
    baseUrl.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("测试连接");
  expect(testRequests).toEqual([{ apiKey: "", baseUrl: "http://127.0.0.1:6007" }]);
  await click("保存配置");
  expect(saved).toEqual([{ services: [{ service: "local-h3", name: label, baseUrl: "http://127.0.0.1:6007" }] }]);
  expect(defaultModel).toBe("gpt-5.6-sol");
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/productions"))).toBe(false);
});

it("creates a rental GPU connection from the common custom-service form", async () => {
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  await click("＋ 新增自定义服务");
  const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]')];
  expect(tabs.map(tab => tab.textContent)).toEqual(["OpenAI 兼容 API", "租用 GPU（SSH）"]);
  expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain("Base URL");
  expect(host.querySelector("#model-service-ssh")).toBeNull();
  await click("租用 GPU（SSH）");
  expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain("SSH 地址");
  expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain("ComfyUI 内部地址");
  const fill = async (selector: string, value: string) => {
    const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  await fill("#model-service-name", "另一家租机");
  await fill("#model-service-ssh", "ssh://root@gpu.example.com:2222");
  await fill("#model-service-ssh-credential", "fixture-password");
  await click("保存配置");
  expect(saved).toEqual([{ rentalVideo: {
    service: expect.stringMatching(/^local-h3:/), name: "另一家租机",
    baseUrl: "http://127.0.0.1:6006", sshEndpoint: "ssh://root@gpu.example.com:2222",
    rentalPaths: {}, sshCredential: "fixture-password",
  } }]);
  expect(defaultModel).toBe("gpt-5.6-sol");
});

it("reads video capabilities for the selected service in model settings without changing the text default", async () => {
  const original = globalThis.fetch;
  const catalogs: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url, "http://localhost");
    if (parsed.pathname.endsWith("/productions/media-models")) {
      catalogs.push(parsed.searchParams.get("service") ?? "");
      return Response.json({ models: [{ id: "video-model", label: "视频模型", resolutions: ["720p"], durationRange: { min: 4, max: 12 } }] });
    }
    return original(url, init);
  }));
  await act(async () => root.render(<MemoryRouter><SettingsPage tab="models" /></MemoryRouter>));
  const details = [...host.querySelectorAll("details")].find(node => node.querySelector("summary")?.textContent === "视频模型")!;
  expect(catalogs).toEqual([]);
  await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
  expect(catalogs).toContain("gaotk");
  expect(host.querySelector('[aria-label="当前服务的视频能力"]')?.textContent).toContain("video-model");
  expect(host.querySelector("#global-default-model")).not.toBeNull();
  expect(saved).toEqual([]);
  expect(defaultModel).toBe("gpt-5.6-sol");
});
