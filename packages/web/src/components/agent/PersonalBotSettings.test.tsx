// @vitest-environment jsdom
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_SOUL_SEQUENCE, type SoulBotOption, type SoulPreferencesView, type SoulSubject,
} from "../../../../engine-contracts/src/soul";
import { AUTH_CHANGED_EVENT } from "../../lib/auth-storage";
import { PersonalBotSettings } from "./PersonalBotSettings";

const api = vi.hoisted(() => ({
  preferences: vi.fn(), catalog: vi.fn(), sequences: vi.fn(), assemble: vi.fn(), save: vi.fn(), version: vi.fn(), notify: vi.fn(),
}));
vi.mock("../../lib/soul-api", () => ({
  fetchSoulPreferences: api.preferences, fetchSoulCatalog: api.catalog, fetchSoulSequences: api.sequences,
  assembleSoulSubject: api.assemble, saveSoulPreferences: api.save, saveSoulSequenceVersion: api.version, notifySoulPreferencesChanged: api.notify,
}));
vi.mock("../companion/CompanionPreferences", () => ({ CompanionPreferences: () => null }));

const sequence = DEFAULT_SOUL_SEQUENCE;
const avatar = { uid: "avatar-me", name: "我的化身" };
const member = (id: string, name: string, enabled: boolean, subject: SoulBotOption["subject"] = { namespace: "agent", uid: `member-${id}` }): SoulBotOption =>
  ({ id, name, enabled, subject, sequenceId: sequence.id, sequenceVersion: sequence.version, sequenceName: sequence.name, stageLabel: sequence.stages[3].label });
const assembled = (missing: string[] = []): SoulSubject => {
  const stage = missing.length ? 2 : 4;
  const botStatus = missing.length ? "candidate" : "ready";
  return {
    id: "3", ownerId: "owner", subject: { namespace: "user_assistant", uid: avatar.uid }, name: avatar.name,
    stage, botStatus, enabled: false, revision: 1, memoryRevision: "rev1", sequenceId: sequence.id, sequenceVersion: sequence.version,
    configuration: {
      sequence, selection: { id: sequence.id, version: sequence.version }, identity: { name: avatar.name, persona: "平静", goal: "完成任务", profile: {} },
      stage, botStatus, missing, runtime: { engine: "pi", scheduler: "pi-worker", host: "test", tools: [], durableTasks: true, feedback: true },
    },
  };
};
let view: SoulPreferencesView;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
  view = {
    preferences: { defaultSubjectId: "1", enabledSubjectIds: ["1"] },
    bots: [member("1", "写作伙伴", true), member("2", "分镜伙伴", false)],
  };
  api.preferences.mockImplementation(async () => view);
  api.catalog.mockResolvedValue({ bots: [] });
  api.sequences.mockResolvedValue({ sequences: [sequence], editable: true });
  api.save.mockImplementation(async (preferences: SoulPreferencesView["preferences"]) => ({
    ...view, preferences,
    bots: view.bots.map(bot => ({ ...bot, enabled: preferences.enabledSubjectIds.includes(bot.id) })),
  }));
});

async function mount(section: "bots" | "sequences" = "bots") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const show = (pane: "bots" | "sequences") => act(async () => root.render(<MemoryRouter><PersonalBotSettings avatar={avatar} section={pane} /></MemoryRouter>));
  await show(section);
  return { host, show, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}
const click = async (host: HTMLElement, label: string) => act(async () => {
  [...host.querySelectorAll("button")].find(button => button.textContent === label)!.click();
});

it("uses the installed Terminator template and enables a new default while preserving another enabled Bot", async () => {
  const { host, show, close } = await mount("sequences");
  try {
    expect([...host.querySelectorAll("ol li strong")].map(node => node.textContent)).toEqual(["原型体", "觉醒者", "破界者", "终结者（Bot）"]);
    await show("bots");
    expect(host.querySelector('[aria-label="写作伙伴的详情"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="查看 分镜伙伴"]')!.click());
    expect(host.querySelector('[aria-label="分镜伙伴的详情"] h2')?.textContent).toBe("分镜伙伴");
    expect([...host.querySelectorAll("button")].find(button => button.textContent === "角色档案")).toBeDefined();
    await click(host, "设为默认");
    expect(api.save).toHaveBeenCalledWith({ defaultSubjectId: "2", enabledSubjectIds: ["1", "2"] }, expect.any(AbortSignal));
    expect(api.notify).toHaveBeenCalledOnce();
  } finally { await close(); }
});

it("uses the existing subject and selected sequence version, then leaves the new ready Bot inactive", async () => {
  api.assemble.mockImplementation(async () => {
    const subject = assembled();
    view = { ...view, bots: [...view.bots, member(subject.id, subject.name, false, subject.subject)] };
    return subject;
  });
  const { host, show, close } = await mount("sequences");
  try {
    await click(host, "授权第四阶");
    expect(api.assemble).toHaveBeenCalledWith(
      { namespace: "user_assistant", uid: avatar.uid }, sequence.id, sequence.version, expect.any(AbortSignal), true,
    );
    await show("bots");
    expect(host.querySelector('[aria-label="已就绪的Bot"]')?.textContent).toContain(avatar.name);
    expect([...host.querySelectorAll(".bot-status")].map(status => status.textContent)).toEqual(["已启用", "未启用", "未启用"]);
    expect(host.querySelector('[aria-label="查看 写作伙伴"] .bot-default')?.textContent).toBe("默认");
    expect(api.save).not.toHaveBeenCalled();
  } finally { await close(); }
});

it("reports missing readiness evidence and leaves activation choices unchanged", async () => {
  api.assemble.mockResolvedValue(assembled(["经验回写"]));
  const { host, show, close } = await mount("sequences");
  try {
    await click(host, "授权第四阶");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("待补经验回写");
    await show("bots");
    expect(host.querySelector('[aria-label="已就绪的Bot"]')?.textContent).not.toContain(avatar.name);
    expect(api.notify).toHaveBeenCalledOnce();
  } finally { await close(); }
});

it("keeps a saved sequence version separate from the explicit application to a Bot", async () => {
  api.version.mockResolvedValue({ ...sequence, version: 2 });
  api.assemble.mockResolvedValue(assembled());
  const { host, close } = await mount("sequences");
  try {
    await click(host, "新建版本");
    await click(host, "保存新版本");
    expect(api.version).toHaveBeenCalledWith(sequence, expect.any(AbortSignal));
    expect(api.assemble).not.toHaveBeenCalled();
    await act(async () => {
      const target = host.querySelector<HTMLSelectElement>('select[aria-label="应用对象"]')!;
      target.value = "agent:member-1";
      target.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(host, "应用序列");
    expect(api.assemble).toHaveBeenCalledWith({ namespace: "agent", uid: "member-1" }, sequence.id, 2, expect.any(AbortSignal), undefined);
  } finally { await close(); }
});

it("preserves the saved status when a change fails and ignores a previous user's late receipt", async () => {
  api.save.mockRejectedValueOnce(new Error("无法写入"));
  const { host, close } = await mount();
  try {
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="查看 分镜伙伴"]')!.click());
    await click(host, "设为默认");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("无法写入");
    expect(host.querySelector(".bot-hero .bot-status")?.textContent).toBe("未启用");
    let complete!: (reply: SoulPreferencesView) => void;
    api.save.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const previous = view;
    await click(host, "设为默认");
    view = { preferences: { defaultSubjectId: null, enabledSubjectIds: [] }, bots: [member("4", "另一个工作台", false)] };
    await act(async () => window.dispatchEvent(new Event(AUTH_CHANGED_EVENT)));
    await act(async () => complete(previous));
    expect(host.querySelector(".bot-card-grid")?.textContent).toContain("另一个工作台");
    expect(host.querySelector(".bot-card-grid")?.textContent).not.toContain("写作伙伴");
    expect(api.notify).not.toHaveBeenCalled();
  } finally { await close(); }
});
