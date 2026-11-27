// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { useComposerData, type ComposerData } from "./use-composer-data";
import * as api from "../lib/api";
import { writeModelChoice, readModelChoice, notifyModelConfigChanged, MODEL_CONFIG_CHANGED } from "../lib/model-choice";
import { AUTH_CHANGED_EVENT } from "../lib/auth-storage";
import type { SkillCreationDomain } from "../../../engine-contracts/src/skill-classification";
vi.mock("../lib/auth-storage", () => ({ readAuth: () => ({ userId: "fixture" }), AUTH_CHANGED_EVENT: "skoob:auth-changed" }));
vi.mock("./use-installed-skills", () => ({ useInstalledSkills: () => ({ installed: [] }) }));
vi.mock("../lib/api", () => ({ fetchSkills: vi.fn(async () => []), fetchGraphAgents: vi.fn(async () => []), fetchGenres: vi.fn(async () => []), fetchAgentTemplates: vi.fn(async () => []), fetchProjectLlm: vi.fn(async () => null), fetchServices: vi.fn(), fetchServiceModels: vi.fn(), fetchDefaultModel: vi.fn() }));
let root: Root, host: HTMLDivElement, latest: ComposerData;
const chosen = { service: "gaotk", serviceLabel: "中转站", id: "deepseek-flash", name: "deepseek-flash" };
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); localStorage.clear(); writeModelChoice(null); vi.clearAllMocks();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  vi.mocked(api.fetchServices).mockResolvedValue([{ service: "gaotk", connected: true, label: "中转站" }] as never);
  vi.mocked(api.fetchDefaultModel).mockResolvedValue({ service: "gaotk", defaultModel: "deepseek-flash" });
  vi.mocked(api.fetchServiceModels).mockResolvedValue([{ id: "deepseek-flash", name: "deepseek-flash" }]);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const mount = async (lazyAgents = false, openModels = true) => {
  function View() { latest = useComposerData({ lazyAgents }); return <p>{latest.modelNotice}</p>; }
  await act(async () => root.render(<View />));
  if (openModels) await act(async () => latest.loadModels());
};
it("keeps skill requests scoped by creative domain and ignores the previous domain's delayed reply", async () => {
  let finishNovel!: (value: never) => void;
  vi.mocked(api.fetchSkills).mockImplementationOnce(() => new Promise(resolve => { finishNovel = resolve as never; }));
  vi.mocked(api.fetchSkills).mockResolvedValue([{ id: "comic-method", name: "漫剧方法" }] as never);
  function Surface({ domain }: { domain: SkillCreationDomain }) {
    latest = useComposerData({ lazyAgents: true, skillDomain: domain }); return <p>{latest.skills.map(skill => skill.name).join(",")}</p>;
  }
  await act(async () => root.render(<Surface domain="novel" />));
  await act(async () => latest.loadDirectory("skills"));
  expect(api.fetchSkills).toHaveBeenLastCalledWith({ summary: true, domain: "novel" });
  await act(async () => root.render(<Surface domain="motion_comic" />));
  expect(api.fetchSkills).toHaveBeenLastCalledWith({ summary: true, domain: "motion_comic" });
  expect(latest.skills.map(skill => skill.id)).toEqual(["comic-method"]);
  await act(async () => finishNovel([{ id: "novel-method", name: "小说方法" }] as never));
  expect(latest.skills.map(skill => skill.id)).toEqual(["comic-method"]);
  expect(latest.selected?.id).toBe("deepseek-flash");
});
it("passes the selected service model's thinking capability through without guessing its alias", async () => {
  vi.mocked(api.fetchServiceModels).mockResolvedValue([{ id: "deepseek-flash", name: "deepseek-flash", thinkingAlwaysOn: true }]);
  await mount(true);
  expect(latest.selected).toMatchObject({ service: "gaotk", id: "deepseek-flash", thinkingAlwaysOn: true });
  expect(latest.models[0]).toMatchObject({ thinkingAlwaysOn: true });
});
it("shows genres immediately while skills, templates and model configuration are still pending", async () => {
  vi.mocked(api.fetchSkills).mockImplementationOnce(() => new Promise(() => {}));
  vi.mocked(api.fetchAgentTemplates).mockImplementationOnce(() => new Promise(() => {}));
  vi.mocked(api.fetchProjectLlm).mockImplementationOnce(() => new Promise(() => {}));
  vi.mocked(api.fetchGenres).mockResolvedValueOnce([{ id: "apocalypse-survival", name: "末世生存" }]);
  await mount(true, false);
  expect(api.fetchGenres).not.toHaveBeenCalled();
  await act(async () => latest.loadDirectory("genres"));
  expect(latest.genres).toEqual([{ id: "apocalypse-survival", name: "末世生存" }]);
  expect(latest.skills).toEqual([]); expect(latest.templates).toEqual([]); expect(latest.llm?.model).toBe("deepseek-flash");
});
it("loads the existing catalog once without polling upstream while idle", async () => {
  await mount(true, false);
  expect(latest.selected?.id).toBe("deepseek-flash");
  expect(latest.modelNotice).toBeNull();
  vi.useFakeTimers();
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    });
    expect(api.fetchDefaultModel).toHaveBeenCalledTimes(1);
    expect(api.fetchServices).toHaveBeenCalledTimes(1);
    expect(api.fetchServiceModels).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
it("preserves automatic catalog refresh when returning to the window or visible page", async () => {
  vi.mocked(api.fetchServiceModels).mockResolvedValue([{ id: "deepseek-flash", name: "deepseek-flash" }]);
  await mount(true, false);
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(api.fetchServiceModels).toHaveBeenCalledTimes(2);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(api.fetchServiceModels).toHaveBeenCalledTimes(3);
  expect(api.fetchServiceModels).toHaveBeenLastCalledWith("gaotk", false);
  vi.restoreAllMocks();
});
it("loads on the first menu open and force-refreshes only on explicit reload", async () => {
  vi.mocked(api.fetchServiceModels).mockResolvedValue([{ id: "deepseek-flash", name: "deepseek-flash" }]);
  await mount(true, false);
  await act(async () => latest.loadModels());
  await act(async () => latest.loadModels());
  expect(api.fetchServiceModels).toHaveBeenCalledTimes(1);
  expect(api.fetchServiceModels).toHaveBeenLastCalledWith("gaotk", false);
  await act(async () => latest.loadModels(true));
  expect(api.fetchServiceModels).toHaveBeenCalledTimes(2);
  expect(api.fetchServiceModels).toHaveBeenLastCalledWith("gaotk", true);
});
it("invalidates on configuration changes without probing until the menu is opened again", async () => {
  vi.mocked(api.fetchServiceModels).mockResolvedValue([{ id: "deepseek-flash", name: "deepseek-flash" }]);
  await mount();
  await act(async () => window.dispatchEvent(new Event(MODEL_CONFIG_CHANGED)));
  expect(api.fetchServiceModels).toHaveBeenCalledTimes(1);
  expect(latest.modelNotice).toBeNull();
  await act(async () => latest.loadModels());
  expect(api.fetchServiceModels).toHaveBeenCalledTimes(2);
});
it("ignores a catalog response invalidated while the menu was loading", async () => {
  let finish!: (models: never) => void;
  vi.mocked(api.fetchServiceModels).mockImplementationOnce(() => new Promise(resolve => { finish = resolve as never; }));
  await mount();
  expect(latest.modelsLoading).toBe(true);
  await act(async () => window.dispatchEvent(new Event(MODEL_CONFIG_CHANGED)));
  await act(async () => finish([{ id: "old", name: "旧响应" }] as never));
  expect(latest.modelsLoading).toBe(false);
  expect(latest.models).toEqual([]);
  expect(latest.selected?.id).toBe("deepseek-flash");
});
it("shows the local default before the remote model catalog, without preloading full roles on home", async () => {
  let finish!: (models: never) => void;
  vi.mocked(api.fetchServiceModels).mockImplementationOnce(() => new Promise(resolve => { finish = resolve as never; }));
  await mount(true);
  expect(latest.selected?.id).toBe("deepseek-flash");
  expect(api.fetchGraphAgents).not.toHaveBeenCalled();
  expect(api.fetchSkills).not.toHaveBeenCalled();
  await act(async () => finish([{ id: "deepseek-flash", name: "deepseek-flash" }] as never));
  expect(latest.models).toHaveLength(1);
  expect(latest.modelNotice).toBeNull();
});
it("reloads selectors after silent token renewal and ignores the old list response", async () => {
  let finish!: (genres: never) => void;
  vi.mocked(api.fetchGenres).mockImplementationOnce(() => new Promise(resolve => { finish = resolve as never; }))
    .mockResolvedValueOnce([{ id: "renewed", name: "续期后的流派" }] as never);
  vi.mocked(api.fetchServiceModels).mockResolvedValue([]);
  await mount(true);
  await act(async () => latest.loadDirectory("genres"));
  await act(async () => window.dispatchEvent(new Event(AUTH_CHANGED_EVENT)));
  await act(async () => finish([{ id: "old", name: "旧响应" }] as never));
  expect(latest.genres).toEqual([{ id: "renewed", name: "续期后的流派" }]);
});
it("retains the chosen model and actual billing error instead of falling back", async () => {
  writeModelChoice(chosen);
  vi.mocked(api.fetchDefaultModel).mockResolvedValue({ service: "other", defaultModel: "other-model" });
  vi.mocked(api.fetchServiceModels).mockRejectedValue(Object.assign(new Error("套餐月额度已用完。"), { code: "USAGE_LIMIT_EXCEEDED" }));
  await mount();
  expect(api.fetchGenres).not.toHaveBeenCalled();
  expect(latest.selected).toEqual(chosen);
  expect(latest.modelNotice).toBe("套餐月额度已用完。");
});
it("preserves the upstream default-model balance message without a stored choice", async () => {
  vi.mocked(api.fetchServiceModels).mockRejectedValue(Object.assign(new Error("insufficient balance"), { code: "INSUFFICIENT_BALANCE" }));
  await mount(); expect(latest.modelNotice).toBe("insufficient balance");
});
it("does not show another provider's failure for a healthy selected model", async () => {
  writeModelChoice(chosen);
  vi.mocked(api.fetchServices).mockResolvedValue([{ service: "gaotk", connected: true }, { service: "other", connected: true }] as never);
  vi.mocked(api.fetchServiceModels).mockImplementation(async service => { if (service === "other") throw new Error("other provider failed"); return [{ id: "deepseek-flash", name: "deepseek-flash", contextWindow: 128000 }]; });
  await mount(); expect(latest.modelNotice).toBeNull(); expect(latest.models).toHaveLength(1);
});

it("ignores and removes the legacy persistent choice", async () => {
  localStorage.setItem("skoob.composer.model-choice", JSON.stringify({ ...chosen, id: "old-gpt" }));
  vi.mocked(api.fetchServiceModels).mockResolvedValue([{ id: "deepseek-flash", name: "deepseek-flash" }]);
  await mount();
  expect(latest.selected?.id).toBe("deepseek-flash");
  expect(readModelChoice()).toBeNull();
  expect(localStorage.getItem("skoob.composer.model-choice")).toBeNull();
});
it("refreshes database defaults on a config notification without persisting choices", async () => {
  vi.mocked(api.fetchServiceModels).mockResolvedValue([{ id: "deepseek-flash", name: "deepseek-flash" }, { id: "new-default", name: "new-default" }]);
  await mount();
  vi.mocked(api.fetchDefaultModel).mockResolvedValue({ service: "gaotk", defaultModel: "new-default" });
  await act(async () => window.dispatchEvent(new Event(MODEL_CONFIG_CHANGED)));
  expect(latest.selected?.id).toBe("new-default");
  await act(async () => latest.selectModel(chosen));
  expect(readModelChoice()).toEqual(chosen);
  expect(localStorage.getItem("skoob.composer.model-choice")).toBeNull();
});
it("clears a deleted temporary service after reading fresh configuration", async () => {
  writeModelChoice(chosen);
  vi.mocked(api.fetchServiceModels).mockResolvedValue([]);
  await mount();
  vi.mocked(api.fetchServices).mockResolvedValue([]);
  vi.mocked(api.fetchDefaultModel).mockResolvedValue({ service: null, defaultModel: null });
  await act(async () => window.dispatchEvent(new Event(MODEL_CONFIG_CHANGED)));
  await act(async () => latest.loadModels());
  expect(readModelChoice()).toBeNull();
  expect(latest.selected).toBeNull();
});

it("clears a window override when the user saves a new global default", async () => {
  writeModelChoice(chosen);
  vi.mocked(api.fetchServiceModels).mockResolvedValue([{ id: "deepseek-flash", name: "deepseek-flash" }, { id: "new-default", name: "new-default" }]);
  await mount();
  vi.mocked(api.fetchDefaultModel).mockResolvedValue({ service: "gaotk", defaultModel: "new-default" });
  await act(async () => notifyModelConfigChanged(true));
  expect(readModelChoice()).toBeNull();
  expect(latest.selected?.id).toBe("new-default");
});

it("does not warm hidden capability directories, and opening another directory does not reload earlier ones", async () => {
  await mount(true, false);
  expect(api.fetchSkills).not.toHaveBeenCalled(); expect(api.fetchGenres).not.toHaveBeenCalled(); expect(api.fetchAgentTemplates).not.toHaveBeenCalled();
  await act(async () => latest.loadDirectory("skills"));
  expect(api.fetchSkills).toHaveBeenCalledExactlyOnceWith({ summary: true });
  expect(api.fetchGenres).not.toHaveBeenCalled(); expect(api.fetchAgentTemplates).not.toHaveBeenCalled();
  await act(async () => latest.loadDirectory("templates"));
  await act(async () => latest.loadDirectory("skills"));
  expect(api.fetchSkills).toHaveBeenCalledOnce(); expect(api.fetchAgentTemplates).toHaveBeenCalledOnce(); expect(api.fetchGenres).not.toHaveBeenCalled();
});
