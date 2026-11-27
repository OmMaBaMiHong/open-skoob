// @vitest-environment jsdom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GeneralAgentDraft } from "../../lib/general-agent-draft";
import { GeneralComposer } from "./GeneralComposer";
import { AgentInteractionPanel } from "./AgentInteractionPanel";
import type { AgentConversationController } from "../../hooks/use-agent-conversation";
import { ApiError, fetchRequestModel, fetchSkill, fetchSkills, useTianwangBook } from "../../lib/api";
import { fetchGeneralSkills, sendGeneralMessage, uploadGeneralAttachment } from "../../lib/general-agent-api";
import { writeThinkingChoice } from "../../lib/model-choice";

const fixture = vi.hoisted(() => ({ draft: null as unknown as GeneralAgentDraft, skills: [] as import("../../lib/api").SkillInfo[], loadDirectory: vi.fn(),
  model: { service: "selected-service", id: "selected-model", name: "所选模型", serviceLabel: "所选服务" } }));
vi.mock("react-router-dom",async original=>({...await original<object>(),useNavigate:()=>vi.fn()}));
vi.mock("../../hooks/use-general-draft", () => ({ useGeneralDraft: () => ({ draft: fixture.draft,
  state: useSyncExternalStore(fixture.draft.subscribe, fixture.draft.getSnapshot) }) }));
vi.mock("../../hooks/use-composer-data", () => ({ useComposerData: () => ({ models: [fixture.model], selected: fixture.model,
  skills: fixture.skills, templates: [], selectModel: vi.fn(), loadModels: vi.fn(), loadDirectory: fixture.loadDirectory }) }));
vi.mock("../../lib/auth-storage", async original => ({ ...await original<object>(), readAuth: () => ({ userId: "owner", token: "test" }) }));
vi.mock("../../lib/api", async original => ({ ...await original<object>(), fetchRequestModel: vi.fn(async () => fixture.model), fetchSkill: vi.fn(async () => { throw new Error("skill unavailable"); }), fetchSkills: vi.fn(async () => []), useTianwangBook: vi.fn(async () => { throw new Error("source unavailable"); }) }));
vi.mock("../../hooks/use-composer-personas", async original => ({ ...await original<object>(), useComposerPersonas: () => ({ items: [{ name: "狗头军师", ref: { kind: "template-resource", id: "template-resource:84:3" } }], loading: false, error: null }) }));
vi.mock("../../lib/general-agent-api", async original => ({ ...await original<object>(), fetchGeneralSkills: vi.fn(async () => []),
  sendGeneralMessage: vi.fn(), uploadGeneralAttachment: vi.fn() }));
vi.mock("../../lib/prompt-library", async original => ({ ...await original<object>(), usePromptLibrary: () => ({ loading: false, error: null, library: {
  templates: ["原大纲", "新大纲"].map((name, index) => ({ id: `outline-${index}`, name, business: "writing", step: "outline", enabled: true, isDefault: false, tags: [], description: "写作大纲" })),
  steps: { writing: { outline: "全书大纲" } },
} }) }));

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); localStorage.clear(); vi.clearAllMocks();
  writeThinkingChoice(null); fixture.skills = [];
  fixture.model = { service: "selected-service", id: "selected-model", name: "所选模型", serviceLabel: "所选服务" };
  fixture.draft = new GeneralAgentDraft("session", localStorage);
  vi.mocked(fetchSkills).mockResolvedValue([]); vi.mocked(fetchGeneralSkills).mockResolvedValue([]);
  vi.mocked(fetchSkill).mockRejectedValue(new Error("skill unavailable"));
  vi.mocked(sendGeneralMessage).mockResolvedValue({ messageId: "message", runId: "run", status: "queued" });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { fixture.draft.dispose(); await act(async () => root.unmount()); host.remove(); });
const render = () => act(async () => root.render(<GeneralComposer sessionId="session" onSent={vi.fn()} />));
const send = () => act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());

it("shows model lookup immediately for an automatic opening and keeps the draft if lookup fails", async () => {
  let rejectModel!: (error: Error) => void;
  vi.mocked(fetchRequestModel).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectModel = reject; }));
  const initialMessage = { text: "基于《母本》二创：", files: [] };
  await act(async () => root.render(<GeneralComposer sessionId="session" initialMessage={initialMessage} autoSendInitial onSent={vi.fn()} />));
  expect(host.textContent).toContain("正在读取模型");
  expect(sendGeneralMessage).not.toHaveBeenCalled();

  await act(async () => rejectModel(new Error("模型设置读取失败")));
  expect(host.textContent).toContain("模型设置读取失败");
  expect(fixture.draft.getSnapshot()).toMatchObject({ text: initialMessage.text, phase: "idle", pending: null });
  await send();
  expect(sendGeneralMessage).toHaveBeenCalledOnce();
});

it("restores a retained creation session without resending its already accepted opening", async () => {
  const transport = {key:"workbench:book-create:entry",retainSession:true,createSession:async()=>({sessionId:"original-creation"})};
  fixture.draft = new GeneralAgentDraft(null, localStorage, transport);
  fixture.draft.setText("已发送的脑洞");
  await fixture.draft.send({model:{service:"selected-service",model:"selected-model"},selectedSkillAssetIds:[],selectedAgentAssetIds:[],capabilityRefs:[],creationStrategy:"fast"});
  fixture.draft = new GeneralAgentDraft(null, localStorage, transport);
  vi.mocked(sendGeneralMessage).mockClear();
  await act(async()=>root.render(<GeneralComposer transport={transport} initialMessage={{text:"已发送的脑洞",files:[]}} autoSendInitial onSent={vi.fn()}/>));
  expect(fixture.draft.getSnapshot()).toMatchObject({sessionId:"original-creation",text:"",pending:null});
  expect(sendGeneralMessage).not.toHaveBeenCalled();
});

it("distinguishes accepted messages from domain errors and keeps the failed receipt visible", async () => {
  const sent = vi.fn(), accepted = vi.fn();
  fixture.draft = new GeneralAgentDraft("session", localStorage, { submit: async () => ({ runId: "domain-run", domainError: "该来源暂不可读取" }) });
  fixture.draft.setText("从这本小说继续创作");
  await act(async () => root.render(<GeneralComposer sessionId="session" onSent={sent} onAccepted={accepted} />));
  await send();
  expect(sent).toHaveBeenCalledWith("session");
  expect(accepted).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("该来源暂不可读取");
});

it.each([false, true])("uses control-sent text when preserveDraft is %s", async preserveDraft => {
  fixture.draft.setText("输入框尚未发送的草稿");
  let control: import("./GeneralComposer").GeneralComposerControl | null = null;
  await act(async () => root.render(<GeneralComposer sessionId="session"
    onSent={vi.fn()} onControl={value => { control = value; }} />));
  await act(async () => { expect(await control!.sendText("按这次选中的角色继续写作", undefined, preserveDraft,
    { preserveTextOnAccept: preserveDraft })).toBe(true); });
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0]).toMatchObject({
    parts: [{ type: "text", text: "按这次选中的角色继续写作" }],
  });
  expect(fixture.draft.getSnapshot().text).toBe(preserveDraft ? "输入框尚未发送的草稿" : "");
});

it("restores a persona reference as its name and keeps the original version, draft and model", async () => {
  fixture.draft.setText("原草稿");
  await act(async () => root.render(<GeneralComposer sessionId="session" capabilityRefs={[{ kind: "template-resource", id: "template-resource:84:2" }]} onSent={vi.fn()} />));
  expect(host.querySelector('.composer-selection-chip')?.textContent).toContain("狗头军师");
  expect(host.textContent).not.toContain("template-resource:84:2");
  await send();
  expect(sendGeneralMessage).toHaveBeenCalledWith(expect.objectContaining({ capabilityRefs: [{ kind: "template-resource", id: "template-resource:84:2" }], model: { service: "selected-service", model: "selected-model" },
    parts: [{ type: "text", text: "原草稿" }] }), expect.any(AbortSignal));
});

it("restores the editable draft and resource revision and sends through the unchanged message protocol", async () => {
  fixture.draft.setText("刷新后保留的草稿"); fixture.draft.addReference({ kind: "attachment", id: "source", revision: 3 });
  fixture.draft = new GeneralAgentDraft("session", localStorage);
  await render(); expect(host.querySelector('textarea')!.value).toBe("刷新后保留的草稿");
  expect(host.textContent).toContain("版本 3");
  await send();
  expect(sendGeneralMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session", model: { service: "selected-service", model: "selected-model" },
    parts: [{ type: "text", text: "刷新后保留的草稿" }, { type: "resource", ref: { kind: "attachment", id: "source", revision: 3 } }] }), expect.any(AbortSignal));
  expect(host.querySelector('textarea')!.value).toBe("");
});

it("preserves eight uploads, waits for them and freezes the model until one message is accepted", async () => {
  let complete!: () => void;
  const uploaded = new Promise<void>(resolve => { complete = resolve; });
  vi.mocked(uploadGeneralAttachment).mockImplementation(async (_session, uploadId) => {
    await uploaded; return { id: uploadId, revision: 1, status: "ready" } as Awaited<ReturnType<typeof uploadGeneralAttachment>>;
  });
  await render();
  const files = Array.from({ length: 8 }, (_, index) => new File(["内容"], `附件${index}.txt`));
  const picker = host.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(picker, "files", { value: files });
  await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
  expect(host.querySelectorAll('.ga-file')).toHaveLength(8);
  await send();
  expect(host.textContent).toContain("等待附件上传"); expect(host.querySelector('textarea')!.readOnly).toBe(true);
  const modelTrigger = host.querySelector<HTMLButtonElement>('[aria-label="当前模型"]')!;
  expect(modelTrigger.disabled).toBe(false);
  await act(async () => modelTrigger.click());
  expect(host.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(false);
  expect([...host.querySelectorAll<HTMLButtonElement>('[role="option"]')].every(option => option.disabled)).toBe(true);
  await act(async () => modelTrigger.click());
  expect(sendGeneralMessage).not.toHaveBeenCalled();
  await act(async () => { complete(); await uploaded; });
  expect(sendGeneralMessage).toHaveBeenCalledTimes(1);
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0].parts).toHaveLength(8);
  expect(host.querySelectorAll('.ga-file')).toHaveLength(0);
});

it("keeps uncertain sends recoverable after reload and retries the exact message and original model", async () => {
  fixture.draft.setText("不能重复执行");
  vi.mocked(sendGeneralMessage).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await render(); await send();
  const original = fixture.draft.getSnapshot().pending;
  fixture.draft = new GeneralAgentDraft("session", localStorage);
  fixture.model = { ...fixture.model, id: "different-model" };
  await render();
  expect(host.querySelector('textarea')!.value).toBe("不能重复执行"); expect(host.querySelector('textarea')!.readOnly).toBe(true);
  expect(host.querySelector<HTMLButtonElement>('.ga-send')!.disabled).toBe(false);
  expect(host.querySelector('[aria-label="当前模型"]')!.textContent).toContain("selected-model");
  await send();
  expect(fetchRequestModel).toHaveBeenCalledTimes(1);
  expect(vi.mocked(sendGeneralMessage).mock.calls[1]![0]).toEqual(original);
  expect(host.querySelector('textarea')!.readOnly).toBe(false);
});

it("recovers an interrupted upload with the original file and keeps its upload identity", async () => {
  const file = new File(["原文件"], "原稿.txt");
  vi.mocked(uploadGeneralAttachment).mockRejectedValueOnce(new TypeError("断网"));
  fixture.draft.addFiles([file]); await Promise.resolve(); await Promise.resolve();
  const original = fixture.draft.getSnapshot().files[0]!;
  fixture.draft = new GeneralAgentDraft("session", localStorage);
  await render(); expect(host.textContent).toContain("需要原文件");
  vi.mocked(uploadGeneralAttachment).mockResolvedValueOnce({ id: "restored", revision: 2, status: "ready" } as Awaited<ReturnType<typeof uploadGeneralAttachment>>);
  const picker = host.querySelector<HTMLInputElement>('input[type=file]')!;
  const open = vi.spyOn(picker, "click").mockImplementation(() => {});
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === "重试上传")!.click());
  expect(open).toHaveBeenCalledTimes(1);
  Object.defineProperty(picker, "files", { value: [file] });
  await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
  expect(vi.mocked(uploadGeneralAttachment).mock.calls[1]![1]).toBe(original.uploadId);
  expect(host.textContent).toContain("可读取");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="移除 原稿.txt"]')!.click());
  expect(fixture.draft.getSnapshot().files).toHaveLength(0);
});

it("restores a delayed selection once, keeps fixed skill versions and preserves all inherited capability identities", async () => {
  fixture.draft.setText("原有创作讨论");
  await render();
  const selection = { sessionId: "session", messageId: "previous", parts: [], model: { service: "selected-service", model: "selected-model" },
    selectedSkillAssetIds: ["42"], selectedSkillVersions: { "42": 3 }, selectedAgentAssetIds: ["original-agent"],
    capabilityRefs: [{ kind: "book-team", id: "mother-book" }, { kind: "source", id: "original-source" }, { kind: "cloud-template", id: "cloud:source" }],
    creationStrategy: "simulate" as const, creationMode: "conversation" as const };
  await act(async () => root.render(<GeneralComposer sessionId="session" initialSelection={selection} onSent={vi.fn()} />));
  expect(host.querySelector('textarea')!.value).toBe("原有创作讨论");
  await send();
  expect(sendGeneralMessage).toHaveBeenCalledWith(expect.objectContaining({ selectedSkillAssetIds: ["42"], selectedSkillVersions: { "42": 3 },
    selectedAgentAssetIds: ["original-agent"], capabilityRefs: expect.arrayContaining(selection.capabilityRefs), creationStrategy: "simulate", creationMode: "conversation" }), expect.any(AbortSignal));
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0].capabilityRefs).toHaveLength(3);
});

it("restores one production skill by its slug and asset identity with its original name and fixed version", async () => {
  const skill = { id: "production-short-drama-episode", assetId: "103105", name: "短剧单集编写", version: 3 };
  const summoned = { agents: [], skills: [skill], caps: [] };
  fixture.draft.setText("使用当前技能整理第一集");
  await act(async () => root.render(<GeneralComposer sessionId="session" skillDomain="short_drama"
    initialSummoned={summoned} onSent={vi.fn()} />));
  expect(host.querySelectorAll('.composer-selection-chip.is-skill')).toHaveLength(1);
  await send();
  const previous = vi.mocked(sendGeneralMessage).mock.calls[0]![0];
  expect(previous).toMatchObject({ requestedSkills: [skill.id], selectedSkillAssetIds: [skill.assetId], selectedSkillVersions: { "103105": 3 } });
  fixture.draft.dispose(); fixture.draft = new GeneralAgentDraft("new-session", localStorage);
  fixture.draft.setText("继续第二集，仍使用已选版本");
  vi.mocked(fetchSkills).mockResolvedValue([{ ...skill, version: 8 }]);
  await act(async () => root.render(<GeneralComposer sessionId="new-session" skillDomain="short_drama"
    initialSelection={previous} onSent={vi.fn()} />));
  expect(fetchSkills).toHaveBeenCalledWith({ summary: true, domain: "short_drama" });
  const tokens = host.querySelectorAll('.composer-selection-chip.is-skill');
  expect(tokens).toHaveLength(1); expect(tokens[0]!.textContent).toContain(skill.name);
  expect(host.textContent).not.toContain("技能 #103105");
  await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[1]![0]).toMatchObject({
    requestedSkills: [skill.id], selectedSkillAssetIds: [skill.assetId], selectedSkillVersions: { "103105": 3 },
  });
});

it("resolves the exact selected skill version even when the installed directory is empty", async () => {
  const skill = { id: "production-short-drama-episode", assetId: "103105", name: "短剧单集编写", version: 2 };
  vi.mocked(fetchSkill).mockResolvedValue(skill);
  const previous = { model: { service: "selected-service", model: "selected-model" }, selectedSkillAssetIds: [skill.assetId],
    selectedSkillVersions: { "103105": 2 }, requestedSkills: [skill.id], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" as const };
  fixture.draft.setText("继续使用此前选中的技能");
  await act(async () => root.render(<GeneralComposer sessionId="session" skillDomain="short_drama"
    initialSelection={previous} onSent={vi.fn()} />));
  expect(fetchSkills).toHaveBeenCalledWith({ summary: true, domain: "short_drama" });
  expect(fetchSkill).toHaveBeenCalledWith({ id: "103105", assetId: "103105", version: 2 });
  const tokens = host.querySelectorAll('.composer-selection-chip.is-skill');
  expect(tokens).toHaveLength(1); expect(tokens[0]!.textContent).toContain(skill.name);
  await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0]).toMatchObject({
    requestedSkills: [skill.id], selectedSkillAssetIds: [skill.assetId], selectedSkillVersions: { "103105": 2 },
  });
});

it("does not restore a skill removed by the user when the matching directory arrives later", async () => {
  const skill = { id: "production-short-drama-episode", assetId: "103105", name: "短剧单集编写", version: 3 };
  let finish!: (rows: import("../../lib/api").SkillInfo[]) => void;
  vi.mocked(fetchSkills).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const previous = { model: { service: "selected-service", model: "selected-model" }, selectedSkillAssetIds: [skill.assetId],
    selectedSkillVersions: { "103105": 3 }, requestedSkills: [skill.id], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" as const };
  fixture.draft.setText("这次不使用技能");
  const show = () => act(async () => root.render(<GeneralComposer sessionId="session" skillDomain="short_drama"
    initialSelection={previous} initialSummoned={{ agents: [], skills: [skill], caps: [] }} onSent={vi.fn()} />));
  await show();
  expect(host.querySelectorAll('.composer-selection-chip.is-skill')).toHaveLength(1);
  await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="移除 ${skill.name}"]`)!.click());
  expect(host.querySelectorAll('.composer-selection-chip.is-skill')).toHaveLength(0);
  await act(async () => finish([{ ...skill, version: 8 }]));
  await show();
  expect(host.querySelectorAll('.composer-selection-chip.is-skill')).toHaveLength(0);
  await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0]).toMatchObject({
    requestedSkills: [], selectedSkillAssetIds: [], selectedSkillVersions: {},
  });
});

it("preserves a user's new skill version when the restored directory is resolved", async () => {
  const skill = { id: "production-short-drama-episode", assetId: "103105", name: "短剧单集编写", version: 3 };
  let finish!: (rows: import("../../lib/api").SkillInfo[]) => void;
  let control: import("./GeneralComposer").GeneralComposerControl | null = null;
  vi.mocked(fetchSkills).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const previous = { model: { service: "selected-service", model: "selected-model" }, selectedSkillAssetIds: [skill.assetId],
    selectedSkillVersions: { "103105": 3 }, requestedSkills: [skill.id], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" as const };
  fixture.draft.setText("使用我本轮选定的新版技能");
  await act(async () => root.render(<GeneralComposer sessionId="session" skillDomain="short_drama"
    initialSelection={previous} initialSummoned={{ agents: [], skills: [skill], caps: [] }}
    onControl={value => { control = value; }} onSent={vi.fn()} />));
  await act(async () => { expect(control!.addSkills!([{ ...skill, version: 5 }])).toBe(true); });
  await act(async () => finish([{ ...skill, version: 8 }]));
  expect(host.querySelectorAll('.composer-selection-chip.is-skill')).toHaveLength(1);
  await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0]).toMatchObject({
    requestedSkills: [skill.id], selectedSkillAssetIds: [skill.assetId], selectedSkillVersions: { "103105": 5 },
  });
});

it("sends true for the untouched visible thinking switch", async () => {
  writeThinkingChoice(null);
  fixture.draft.setText("按所见开关发送");
  await render();
  await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0].thinking).toBe(true);
});

it("passes the existing thinking preference and business binding, while uncertain retries retain both original values", async () => {
  fixture.draft.setText("沿用原执行上下文"); writeThinkingChoice(false);
  vi.mocked(sendGeneralMessage).mockRejectedValueOnce(new TypeError("断线"));
  await act(async () => root.render(<GeneralComposer sessionId="session" binding={{ kind: "book", id: "2" }} onSent={vi.fn()} />));
  await send();
  const original = fixture.draft.getSnapshot().pending;
  expect(original).toMatchObject({ binding: { kind: "book", id: "2" }, thinking: false });
  fixture.draft = new GeneralAgentDraft("session", localStorage); await act(async () => writeThinkingChoice(true));
  await act(async () => root.render(<GeneralComposer sessionId="session" binding={{ kind: "book", id: "3" }} onSent={vi.fn()} />));
  await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[1]![0]).toEqual(original);
});

it("removes a resource from the shared attachment controls without touching its draft text or another revision", async () => {
  fixture.draft.setText("保留原正文");
  fixture.draft.addReference({ kind: "artifact", id: "review", revision: 2 }); fixture.draft.addReference({ kind: "artifact", id: "review", revision: 3 });
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="移除 产物 · 版本 2"]')!.click());
  expect(host.querySelector('textarea')!.value).toBe("保留原正文");
  expect(fixture.draft.getSnapshot().references).toEqual([{ kind: "artifact", id: "review", revision: 3 }]);
  await send(); expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0].parts).toEqual([{ type: "text", text: "保留原正文" }, { type: "resource", ref: { kind: "artifact", id: "review", revision: 3 } }]);
});

it("uses the shared template scope selector to replace one slot and never replays a one-time choice", async () => {
  fixture.draft.setText("保留本轮要求"); fixture.draft.setPromptSelections([{ ref: { kind: "prompt-template", id: "outline-0" }, label: "原大纲" }]);
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="添加"]')!.click());
  await act(async () => [...document.body.querySelectorAll<HTMLButtonElement>('[data-testid="composer-add-menu"] button')].find(button => button.textContent === "模板")!.click());
  const menu = document.body.querySelector('[data-testid="composer-section-menu"]')!;
  await act(async () => menu.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  await act(async () => [...menu.querySelectorAll<HTMLButtonElement>('[role=option]')].find(button => button.textContent?.includes("新大纲"))!.click());
  expect(fixture.draft.getSnapshot().promptSelections).toEqual([{ ref: { kind: "prompt-template-once", id: "outline-1" }, label: "新大纲", business: "writing", step: "outline" }]);
  expect(host.querySelector('textarea')!.value).toBe("保留本轮要求");
  await send(); expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0].capabilityRefs).toEqual([{ kind: "prompt-template-once", id: "outline-1" }]);
  await act(async () => fixture.draft.setText("下一轮讨论")); await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[1]![0].capabilityRefs).toEqual([]);
});

it("propagates external execution through the canonical panel to the same locked input and stop control", async () => {
  fixture.draft.setText("原草稿不丢失"); const stop = vi.fn();
  const conversation = { scope: "book:2", sessionId: "session", state: null, resources: [], runs: [], resourceLabels: {}, connecting: false,
    ready: vi.fn(), controlReady: vi.fn(), sent: vi.fn(), reconnect: vi.fn(), error: null } as unknown as AgentConversationController;
  const renderPanel = (running: boolean) => act(async () => root.render(<AgentInteractionPanel conversation={{ ...conversation, activity: { running, message: running ? "正在分析来源 · 123 字" : "已暂停", onStop: stop } }} />));
  await renderPanel(false); const input = host.querySelector('textarea')!;
  await renderPanel(true);
  expect(host.querySelector('textarea')).toBe(input); expect(input.readOnly || input.disabled).toBe(true);
  expect(host.querySelector<HTMLButtonElement>('[aria-label="添加"]')!.disabled).toBe(true);
  const modelTrigger = host.querySelector<HTMLButtonElement>('[aria-label="当前模型"]')!;
  expect(modelTrigger.disabled).toBe(false);
  await act(async () => modelTrigger.click());
  expect(host.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(false);
  expect([...host.querySelectorAll<HTMLButtonElement>('[role="option"]')].every(option => option.disabled)).toBe(true);
  await act(async () => modelTrigger.click());
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(sendGeneralMessage).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="停止生成"]')!.click()); expect(stop).toHaveBeenCalledOnce();
  await renderPanel(false); expect(host.querySelector('textarea')).toBe(input); expect(input.readOnly || input.disabled).toBe(false); expect(input.value).toBe("原草稿不丢失");
});

it("auto-submits the original entry once after restoring its full crew, fixed versions, one-time template, files and explicit model",async()=>{
 const agent={name:"真实角色UID",persona:"守信的卧底",graphId:"mother",tier:"major",agentType:"character",plotWeight:90,flowTags:[],bio:"原角色完整画像",appearance:"",goal:"",conflict:"",abilities:"",relationships:"",growth:"",behavior:""};
 vi.mocked(uploadGeneralAttachment).mockResolvedValue({id:"original-upload",revision:3,status:"ready",filename:"原稿.txt",mimeType:"text/plain",byteLength:1});
 const original={text:"首页的原指令",files:[{id:"old-ui-file",filename:"原稿.txt",mediaType:"text/plain",dataUrl:"data:text/plain;base64,YQ==",size:1,deconstructable:true}],model:{service:"original-service",id:"original-model"}};
 await act(async()=>root.render(<GeneralComposer sessionId="session" initialMessage={original} autoSendInitial profileSelection initialSummoned={{agents:[agent],skills:[{id:"novel-source-original",name:"原母本"},{id:"craft",assetId:"42",name:"写法",version:3}],caps:[{ref:{kind:"prompt-template-once",id:"original-once"},label:"本轮原模板"},{ref:{kind:"cloud-template",id:"cloud:original"},label:"原云母本"}]}} onSent={vi.fn()}/>));
 expect(sendGeneralMessage).toHaveBeenCalledOnce();expect(fetchRequestModel).not.toHaveBeenCalled();const input=vi.mocked(sendGeneralMessage).mock.calls[0]![0];
 expect(input).toMatchObject({model:{service:"original-service",model:"original-model"},requestedSkills:["novel-source-original","craft"],selectedSkillAssetIds:["42"],selectedSkillVersions:{"42":3},capabilityRefs:expect.arrayContaining([{kind:"prompt-template-once",id:"original-once"},{kind:"cloud-template",id:"cloud:original"}])});
 expect(input.parts).toEqual(expect.arrayContaining([{type:"text",text:"首页的原指令"},{type:"resource",ref:{kind:"attachment",id:"original-upload",revision:3}}]));expect(input.parts[0]).toMatchObject({text:expect.stringContaining("原角色完整画像")});
 await act(async()=>fixture.draft.setText("下一轮继续讨论"));await send();expect(vi.mocked(sendGeneralMessage).mock.calls[1]![0].capabilityRefs).not.toContainEqual({kind:"prompt-template-once",id:"original-once"});
});

it("adds several book expert teams to the existing draft without replacing its source, text or model", async () => {
  fixture.draft.setText("保留这段创作要求");
  let control: import("./GeneralComposer").GeneralComposerControl | null = null;
  await act(async () => root.render(<GeneralComposer sessionId="session" onSent={vi.fn()} onControl={value => { control = value; }}
    initialSummoned={{agents:[],skills:[{id:"novel-source-original",name:"原母本"}],caps:[]}} />));
  await act(async () => { expect(control!.addCapabilities([
    {ref:{kind:"book-team",id:"first-graph"},label:"参考甲"},
    {ref:{kind:"book-team",id:"second-graph"},label:"参考乙"},
  ])).toBe(true); });
  await act(async () => { control!.addCapabilities([{ref:{kind:"book-team",id:"first-graph"},label:"参考甲"}]); });
  expect(fixture.draft.getSnapshot().text).toBe("保留这段创作要求");
  expect(fixture.draft.getSnapshot().selectionPresentation?.caps).toHaveLength(2);
  expect(new GeneralAgentDraft("session",localStorage).getSnapshot().selectionPresentation?.caps).toHaveLength(2);
  await send();
  expect(sendGeneralMessage).toHaveBeenCalledWith(expect.objectContaining({
    requestedSkills:["novel-source-original"],model:{service:"selected-service",model:"selected-model"},
    capabilityRefs:[{kind:"book-team",id:"first-graph"},{kind:"book-team",id:"second-graph"}],
    parts:[{type:"text",text:"保留这段创作要求"}],
  }),expect.any(AbortSignal));
});

it("keeps selected expert teams and the editable draft when membership is required", async () => {
  fixture.draft.setText("用这两本书的专家团帮我融合");
  vi.mocked(sendGeneralMessage).mockRejectedValue(new ApiError(403, "专家团召唤是会员权益，开通会员后可召唤", "MEMBER_REQUIRED"));
  await act(async () => root.render(<GeneralComposer sessionId="session" onSent={vi.fn()} initialSummoned={{ agents: [], skills: [], caps: [
    {ref:{kind:"book-team",id:"first-graph"},label:"参考甲"}, {ref:{kind:"book-team",id:"second-graph"},label:"参考乙"},
  ] }} />));
  await send();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("开通会员");
  expect(fixture.draft.getSnapshot()).toMatchObject({phase:"idle",pending:null,text:"用这两本书的专家团帮我融合"});
  expect(fixture.draft.getSnapshot().selectionPresentation?.caps).toHaveLength(2);
  expect(host.querySelector('textarea')!.readOnly).toBe(false);
});

it("sends the selected source identity as separate context while preserving the user's draft and model", async () => {
  fixture.draft.setText("我还没发出的故事想法");
  let control: import("./GeneralComposer").GeneralComposerControl | null = null;
  await act(async () => root.render(<GeneralComposer sessionId="session" onSent={vi.fn()} onControl={value => { control = value; }} context="此前选择的旧资料" />));
  const context = '【剧本工作台上下文】\n{"kind":"source","id":"original-source","graphId":"original-graph","title":"仙逆"}';
  await act(async () => { expect(await control!.sendText("我选择改编《仙逆》，本次范围待选择。", undefined, true, { context, preserveTextOnAccept: true })).toBe(true); });
  expect(sendGeneralMessage).toHaveBeenCalledWith(expect.objectContaining({
    model: { service: "selected-service", model: "selected-model" },
    parts: [{ type: "text", text: context }, { type: "text", text: "我选择改编《仙逆》，本次范围待选择。" }],
  }), expect.any(AbortSignal));
  expect(host.querySelector('textarea')!.value).toBe("我还没发出的故事想法");
  await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[1]![0].parts).toEqual([{ type: "text", text: "此前选择的旧资料" }, { type: "text", text: "我还没发出的故事想法" }]);
});


it("restores mother-book names from the existing summary catalog by exact identity, retaining the request IDs", async () => {
  const ids = ["novel-source-first", "novel-source-second"];
  fixture.draft.setText("保留正文要求");
  const initial = {model:{service:"selected-service",model:"selected-model"},selectedSkillAssetIds:[],selectedAgentAssetIds:[],capabilityRefs:[],requestedSkills:ids,creationStrategy:"fast" as const};
  const show = () => act(async () => root.render(<GeneralComposer sessionId="session" initialSelection={initial} onSent={vi.fn()}/>));
  await show();
  expect(fixture.loadDirectory).toHaveBeenCalledWith("skills");
  expect(host.textContent).not.toContain(ids[0]);
  fixture.skills = [{id:ids[0]!,name:"武道长生 Skill",sourceGraphId:"graph-first"},{id:ids[1]!,name:"仙逆 Skill",sourceGraphId:"graph-second"}];
  await show();
  const chips = [...host.querySelectorAll(".composer-selection-chip")].map(chip=>chip.textContent);
  expect(chips).toEqual(expect.arrayContaining(["专家团：武道长生", "专家团：仙逆"]));
  expect(host.querySelector("textarea")!.value).toBe("保留正文要求");
  await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]?.[0]).toMatchObject({requestedSkills:ids,selectedSkillAssetIds:[]});
});


it("resolves retained source and expert-team labels absent from the installed catalog without changing their transport", async () => {
  vi.mocked(useTianwangBook).mockResolvedValue({slug:"mother-graph",graphId:"mother-graph",skillId:"novel-source-retained",title:"武道长生，我的修行永无止尽",templateAssetId:"77885",sourceBookAssetId:"77886",author:null,sourceBlobKey:null,agents:[]});
  fixture.draft.setText("继续写这本书");
  const initial = {model:{service:"selected-service",model:"selected-model"},selectedSkillAssetIds:[],selectedAgentAssetIds:[],
    capabilityRefs:[{kind:"book-team" as const,id:"mother-graph"}],requestedSkills:["novel-source-retained"],creationStrategy:"fast" as const};
  await act(async () => root.render(<GeneralComposer sessionId="session" initialSelection={initial} onSent={vi.fn()}/>));
  expect(useTianwangBook).toHaveBeenCalledWith("mother-graph",true);
  const chips = [...host.querySelectorAll(".composer-selection-chip")].map(chip=>chip.textContent);
  expect(chips).toEqual(["专家团：武道长生，我的修行永无止尽"]);
  expect(host.textContent).not.toContain("novel-source-retained");
  expect(host.textContent).not.toContain("mother-graph");
  await send();
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]?.[0]).toMatchObject({requestedSkills:["novel-source-retained"],selectedSkillAssetIds:[],
    capabilityRefs:initial.capabilityRefs,parts:[{type:"text",text:"继续写这本书"}],model:initial.model});
});


it("restores a graph-only book-team reference by title without requiring a published mother Skill", async () => {
  vi.mocked(useTianwangBook).mockResolvedValue({slug:"graph-partial",graphId:"graph-partial",skillId:null,title:"仙逆",author:null,sourceBlobKey:null,agents:[]});
  await act(async () => root.render(<GeneralComposer sessionId="session" capabilityRefs={[{kind:"book-team",id:"graph-partial"}]} onSent={vi.fn()}/>));
  expect([...host.querySelectorAll(".composer-selection-chip")].map(chip=>chip.textContent)).toEqual(["专家团：仙逆"]);
});

it("adds an explicit prompt-template through the real panel after promptSelections became an empty array",async()=>{
 fixture.draft.setText("不改我的输入");fixture.draft.setSelectionPresentation({agents:[],skills:[],caps:[]});fixture.draft.setPromptSelections([]);
 let control:import("./GeneralComposer").GeneralComposerControl|null=null;
 const conversation={scope:"production:23",sessionId:"session",state:null,resources:[],runs:[],resourceLabels:{},connecting:false,ready:vi.fn(),controlReady:(value:typeof control)=>{control=value;},sent:vi.fn(),reconnect:vi.fn(),error:null} as unknown as AgentConversationController;
 await act(async()=>root.render(<AgentInteractionPanel conversation={conversation} composerOptions={{}}/>));
 await act(async()=>{expect(control!.addCapabilities([{ref:{kind:"prompt-template",id:"explicit-director"},label:"本次导演方法"}])).toBe(true);});
 expect(host.textContent).toContain("本次导演方法");expect(fixture.draft.getSnapshot().promptSelections).toEqual([{ref:{kind:"prompt-template",id:"explicit-director"},label:"本次导演方法"}]);
 expect(fixture.draft.getSnapshot().selectionPresentation?.caps).toEqual([]);expect(fixture.draft.getSnapshot().text).toBe("不改我的输入");
 await send();expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0].capabilityRefs).toEqual([{kind:"prompt-template",id:"explicit-director"}]);
});
