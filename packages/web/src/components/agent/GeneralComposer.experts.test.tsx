// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { useTemplateResource } from "../../lib/template-resources";
import { fetchAgentCards, fetchAgentTeamSummaries, type GraphAgent } from "../../lib/api";
import { fetchGeneralSkills } from "../../lib/general-agent-api";
import { GeneralComposer as Composer } from "./GeneralComposer";

function GeneralComposer(props: ComponentProps<typeof Composer>) {
  return <MemoryRouter><Composer {...props} /></MemoryRouter>;
}

const fixture = vi.hoisted(() => {
  const state = { phase: "idle", text: "帮我设计感情线", files: [], references: [], promptSelections: [], pending: null };
  const send = vi.fn().mockResolvedValue({ sessionId: "session" });
  return { state, send, draft: { getSnapshot: () => state, setText: vi.fn(), setPromptSelections: vi.fn(), setSelectionPresentation: vi.fn(), send } };
});
vi.mock("../../hooks/use-general-draft", () => ({ useGeneralDraft: () => ({ state: fixture.state, draft: fixture.draft }) }));
vi.mock("../../hooks/use-composer-data", () => ({ useComposerData: () => ({ loadDirectory: vi.fn(), models: [], genres: [{ id: "genre-mystery", name: "悬疑" }], templates: [{ id: "custom-one", name: "my-persona", zhName: "我的角色", domain: "悬疑" }], selected: null, selectModel: vi.fn() }) }));
vi.mock("../../lib/api", async original => ({ ...await original<object>(), fetchJson: vi.fn(async () => ({ personas: [
    { name: "智慧导师", summary: "行动有代价", kind: "role", evolution: { stage: 2 }, skillAssetIds: [], ref: { kind: "template-resource", id: "template-resource:84:2" } },
    { name: "我的角色", summary: "悬疑", kind: "role", evolution: { stage: 1 }, skillAssetIds: [], ref: { kind: "template", id: "custom-one" } },
  ] })), fetchRequestModel: async () => ({ service: "chosen", id: "model" }), fetchAgentTeamSummaries: vi.fn(async () => []), fetchAgentCards: vi.fn(async () => []) }));
vi.mock("../../lib/auth-storage", async original => ({ ...await original<object>(), readAuth: () => ({ userId: "owner", token: "test" }) }));
vi.mock("../../lib/general-agent-api", () => ({ fetchGeneralSkills: vi.fn(async () => [
  { id: "relationship-coach", catalogGroup: "strategist", assetId: "42", title: "狗头军师", description: "感情线设计", version: 3, creatorName: "平台" },
  { id: "novel-source-bk", catalogGroup: "source-team", assetId: "44", title: "诡秘之主专家团", description: "小说母本资料", version: 2 },
  { id: "creation-outline", assetId: "43", title: "全书大纲", description: "规划全书", version: 1, creatorName: "平台" },
]) }));
vi.mock("../../lib/template-resources", () => ({ fetchTemplateResources: async () => ({ items: [
  { assetId: "84", name: "智慧导师", summary: "行动有代价", type: "agent", currentVersion: 2 },
  { assetId: "85", name: "未发布角色", type: "agent", currentVersion: null },
] }), useTemplateResource: vi.fn(async () => ({ reference: { assetId: "84", version: 2 } })) }));
vi.mock("../../lib/prompt-library", async original => ({ ...await original<object>(), usePromptLibrary: () => ({
  loading: false, error: null, library: { templates: [], steps: {} },
}) }));

const card = () => document.body.querySelector('[data-testid="composer-section-menu"]')!;
const section = async (label: string) => act(async () => [...document.body.querySelectorAll<HTMLButtonElement>('[data-testid="composer-add-menu"] .cfl-row')].find(b => b.textContent === label)!.click());

it("uses the shared input stop state for a running business task and keeps its draft", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), root = createRoot(host), stop = vi.fn(); document.body.append(host);
  fixture.send.mockClear();
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} execution={{ running: true, onStop: stop }} />));
    expect(host.querySelector('.cp-send.is-stop')).not.toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe("帮我设计感情线");
    await act(async () => host.querySelector<HTMLTextAreaElement>('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })));
    expect(fixture.send).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('.cp-send.is-stop')!.click()); expect(stop).toHaveBeenCalledOnce();
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} execution={{ running: false }} />));
    expect(host.querySelector('.cp-send.is-stop')).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe("帮我设计感情线");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("opens the shared cascade without requesting unused catalogs and closes it from portal search", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); vi.mocked(fetchGeneralSkills).mockClear(); vi.mocked(fetchAgentTeamSummaries).mockClear();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} />));
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-skill-trigger')!.click());
    expect(document.body.querySelector('[data-testid="composer-add-menu"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="composer-section-menu"]')).toBeNull();
    expect(document.body.querySelector('.composer-selector-tabs')).toBeNull();
    expect(fetchGeneralSkills).not.toHaveBeenCalled(); expect(fetchAgentTeamSummaries).not.toHaveBeenCalled();
    expect([...document.body.querySelectorAll('.cfl-row')].map(b => b.textContent)).toEqual(["附件", "蒸馏", "专家团", "智能体", "天王流派", "技能", "模板", "风格"]);
    await section("技能");
    expect(card().querySelector('input')).not.toBeNull();
    await act(async () => card().querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true })));
    expect(document.body.querySelector('[data-testid="composer-add-menu"]')).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('textarea'));
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-skill-trigger')!.click());
    const input = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "/大纲");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('.composer-selector.is-compact')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="composer-add-menu"]')).toBeNull();

  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("lists advisors under experts and sends their existing asset version without a duplicate skill entry", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(fetchGeneralSkills).mockClear();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} />));
    expect(host.querySelector('textarea')!.classList.contains('cp-input')).toBe(true);
    expect(fetchGeneralSkills).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-skill-trigger')!.click());
    expect(fetchGeneralSkills).not.toHaveBeenCalled();
    await section("技能");
    expect(fetchGeneralSkills).toHaveBeenCalledTimes(1);
    expect(card().querySelector('[role="listbox"]')!.textContent).toContain("全书大纲");
    expect(card().querySelector('[role="listbox"]')!.textContent).not.toContain("狗头军师");
    expect(card().querySelector('[role="listbox"]')!.textContent).not.toContain("诡秘之主专家团");
    await section("专家团");
    expect(card().querySelector('[role="listbox"]')!.textContent).toContain("诡秘之主专家团");
    expect(card().querySelector('[role="listbox"]')!.textContent).not.toContain("狗头军师");
    await section("智能体");
    expect(card().querySelector('[role="listbox"]')!.textContent).toContain("狗头军师");
    expect(card().querySelector('[role="listbox"]')!.textContent).toContain("狗头军师 · 原型体");
    await act(async () => [...card().querySelectorAll<HTMLButtonElement>('[role="option"]')].find(button => button.textContent?.includes("狗头军师"))!.click());
    expect(host.textContent).toContain("智能体：狗头军师");
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-skill-trigger')!.click());
    await section("智能体");
    expect(card().querySelector('[role="listbox"]')!.textContent).toContain("智慧导师");
    expect(card().querySelector('[role="listbox"]')!.textContent).toContain("狗头军师");
    await section("智能体");
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ selectedSkillAssetIds: ["42"], selectedSkillVersions: { "42": 3 },
      selectedAgentAssetIds: [], model: { service: "chosen", model: "model" } }), undefined, undefined);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("uses a published template version through the shared picker and sends its real reference", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fixture.send.mockClear(); vi.mocked(useTemplateResource).mockClear();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} />));
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-skill-trigger')!.click());
    await section("智能体");
    expect(host.textContent).not.toContain("未发布角色");
    await act(async () => [...card().querySelectorAll<HTMLButtonElement>('[role="option"]')].find(b => b.textContent?.includes("智慧导师"))!.click());
    expect(useTemplateResource).not.toHaveBeenCalled();
    expect(host.querySelector(".composer-selection-chip")?.textContent).toBe("智慧导师");
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ capabilityRefs: [{ kind: "template-resource", id: "template-resource:84:2" }] }), undefined, undefined);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps a restored template removed when the parent refreshes the same message selection", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.send.mockClear();
  const selection = { sessionId: "session", messageId: "message", parts: [], model: { service: "chosen", model: "model" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [],
    capabilityRefs: [{ kind: "template-resource" as const, id: "template-resource:84:2" }], creationStrategy: "fast" as const };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    const props = { onSent: vi.fn(), resourceLabels: { "template-resource:84:2": "智慧导师" } };
    await act(async () => root.render(<GeneralComposer {...props} initialSelection={selection} />));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="移除 智慧导师"]')!.click());
    await act(async () => root.render(<GeneralComposer {...props} initialSelection={{ ...selection }} />));
    expect(host.querySelector('[aria-label="移除 智慧导师"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ capabilityRefs: [] }), undefined, undefined);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("uses an existing custom persona from the same menu without converting or duplicating the asset", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.send.mockClear();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} />));
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-skill-trigger')!.click());
    await section("智能体");
    await act(async () => [...card().querySelectorAll<HTMLButtonElement>('[role="option"]')].find(button => button.textContent?.includes("我的角色"))!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ capabilityRefs: [{ kind: "template", id: "custom-one" }] }), undefined, undefined);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps a restored genre resource named correctly and sends its original reference", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.send.mockClear();
  const ref = { kind: "template-resource" as const, id: "template-resource:90:1" };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} capabilityRefs={[ref]} resourceLabels={{ [ref.id]: "无限流" }} />));
    expect(host.querySelector(".composer-selection-chip")?.textContent).toBe("无限流");
    expect(host.querySelector('[aria-label="移除 无限流"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ capabilityRefs: [ref] }), undefined, undefined);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("loads only the chosen book's member cards and sends its existing UID reference", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.send.mockClear();
  vi.mocked(fetchAgentTeamSummaries).mockResolvedValueOnce([{ bookId: "book-one", title: "测试作品", agentCount: 1 }]);
  vi.mocked(fetchAgentCards).mockClear().mockResolvedValueOnce([{ uid: "member-one", graphId: "book-one", name: "林舟", kind: "character" } as GraphAgent]);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} />));
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-skill-trigger')!.click());
    expect(fetchAgentCards).not.toHaveBeenCalled(); await section("专家团");
    expect(fetchAgentCards).not.toHaveBeenCalled();
    await act(async () => card().querySelector<HTMLButtonElement>('[aria-label="测试作品 · 查看成员"]')!.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(fetchAgentCards).toHaveBeenCalledWith("book-one", 0, "", undefined, undefined);
    expect(document.body.querySelector('[data-testid="composer-section-menu"]')).not.toBeNull();
    await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="composer-members-menu"] [role="option"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ selectedAgentAssetIds: [], capabilityRefs: [{ kind: "book-agent", id: "member-one" }] }), undefined, undefined);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("summons the whole team without loading any member or profile", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.send.mockClear(); vi.mocked(fetchAgentCards).mockClear();
  vi.mocked(fetchAgentTeamSummaries).mockResolvedValueOnce([{ bookId: "book-two", title: "整团作品", agentCount: 2 }]);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} />));
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-skill-trigger')!.click()); await section("专家团");
    await act(async () => card().querySelector<HTMLButtonElement>('[aria-label="召唤整团：整团作品"]')!.click());
    expect(fetchAgentCards).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ capabilityRefs: [{ kind: "book-team", id: "book-two" }] }), undefined, undefined);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("uses the same inline @ team trigger as the writing composer without submitting or expanding profiles", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.send.mockClear(); vi.mocked(fetchAgentCards).mockClear();
  vi.mocked(fetchAgentTeamSummaries).mockResolvedValueOnce([{ bookId: "inline-book", title: "句中专家团", agentCount: 3 }]);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} />));
    const input = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "请参考 @句中");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('.composer-selector.is-compact')?.textContent).toContain("句中专家团");
    expect(fetchAgentCards).not.toHaveBeenCalled(); expect(fixture.send).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("retries a failed skill directory through the shared menu without sending or clearing the draft", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.send.mockClear();
  vi.mocked(fetchGeneralSkills).mockRejectedValueOnce(new Error("目录暂不可用"));
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} />));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="添加"]')!.click()); await section("技能");
    expect(card().textContent).toContain("目录暂不可用");
    await act(async () => [...card().querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === "重试")!.click());
    expect(card().textContent).toContain("全书大纲");
    expect(card().textContent).not.toContain("目录暂不可用");
    expect(host.querySelector('textarea')!.value).toBe("帮我设计感情线"); expect(fixture.send).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("selects and removes a genre from the same cascade without resurrecting a restored reference", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.send.mockClear();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<GeneralComposer onSent={vi.fn()} />));
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-skill-trigger')!.click()); await section("天王流派");
    await act(async () => card().querySelector<HTMLButtonElement>('[role="option"]')!.click());
    expect(host.querySelector('[aria-label="移除 悬疑"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ capabilityRefs: [{ kind: "genre", id: "genre-mystery" }] }), undefined, undefined);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="移除 悬疑"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.ga-send')!.click());
    expect(fixture.send).toHaveBeenLastCalledWith(expect.objectContaining({ capabilityRefs: [] }), undefined, undefined);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps the creation card in chat, preserves unsent changes, and answers the exact proposal in one click", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), target = document.createElement("div"); document.body.append(host,target); const root = createRoot(host);
  const previous = fixture.state.text;
  const question = { runId:"run",questionId:"proposal",revision:3,question:"确认短篇",options:["确认，开始生成短篇","先修改"],
    action:{ kind:"short_creation" as const,proposalId:"short-one",digest:"a".repeat(64),intent:{ direction:"规则怪谈",chapters:12,charsPerChapter:1000,language:"zh" as const,cover:false,simulate:false,model:{ service:"chosen",model:"model" } } } };
  try {
    fixture.send.mockClear(); fixture.draft.setText.mockClear(); fixture.state.text="还想补充一个人物";
    await act(async () => root.render(<GeneralComposer question={question} questionTarget={target} onSent={() => {}} />));
    expect(target.textContent).toContain("创作意图卡"); expect(host.querySelector(".creation-intent")).toBeNull();
    expect(target.querySelector<HTMLButtonElement>(".is-primary")!.disabled).toBe(true);
    await act(async () => target.querySelector<HTMLButtonElement>(".is-primary")!.click());
    expect(fixture.send).not.toHaveBeenCalled(); expect(fixture.state.text).toBe("还想补充一个人物");
    fixture.state.text="";
    await act(async () => root.render(<GeneralComposer question={question} questionTarget={target} onSent={() => {}} />));
    await act(async () => target.querySelector<HTMLButtonElement>(".is-primary")!.click());
    expect(fixture.draft.setText).toHaveBeenCalledWith(question.options[0]);
    expect(fixture.send).toHaveBeenCalledWith(expect.any(Object),{ runId:"run",questionId:"proposal",revision:3,selectedOption:0 },undefined);
  } finally { fixture.state.text=previous; await act(async () => root.unmount()); host.remove(); target.remove(); }
});
