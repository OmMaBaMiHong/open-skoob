// @vitest-environment jsdom
import { act, createRef, useRef, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IntentDraftStage, type DraftPhase, type IntentDraftHandle } from "./IntentDraftStage";
import { useAgentConversation } from "../hooks/use-agent-conversation";
import { emptyGeneralAgentState } from "../lib/general-agent-state";
import { CopilotPanel, type CopilotPanelHandle } from "./CopilotPanel";
import type { Composer } from "./Composer";
import { EMPTY_SUMMON, type Summoned } from "../types/composer";

const fixture = vi.hoisted(() => ({ call: vi.fn(), confirm: vi.fn(), snapshot: vi.fn(), receipt: vi.fn(), references: vi.fn(), composer: null as ComponentProps<typeof Composer> | null,
  input:null as import("../lib/general-agent-contracts").AgentMessageInput|null, general:null as import("../lib/general-agent-state").GeneralAgentState|null,
  data: { loadDirectory: vi.fn(), skills: [], agents: [], genres: [], templates: [], installed: [], models: [], selected: { id: "chosen-model", service: "chosen-service" }, selectModel: vi.fn() } }));
vi.mock("../lib/api", async original => ({ ...await original<object>(), createSession: async () => ({ sessionId: "remold-session" }),
  fetchRequestModel: async () => fixture.data.selected,
  fetchNovelReferenceRecommendations: (...args: unknown[]) => fixture.references(...args),
  callAgent: async (...args: unknown[]) => { const result = await fixture.call(...args); return {...result,details:{...result.details,generalRunId:"durable-run"}}; }, confirmCreateBook: (...args: unknown[]) => fixture.confirm(...args),
  AgentEventSource: class { connect() {} disconnect() {} } }));
vi.mock("../lib/model-choice", async original => ({ ...await original<object>(), modelChoiceParams: () => ({}), readModelChoice: () => fixture.data.selected }));
vi.mock("../hooks/use-composer-data", () => ({ useComposerData: () => fixture.data, withInstalledSkills: (value: unknown) => value }));
vi.mock("../lib/auth-storage",()=>({readAuth:()=>({userId:"owner",token:"test"}),AUTH_CHANGED_EVENT:"auth"}));
vi.mock("../hooks/use-general-agent",()=>({useGeneralAgent:()=>({state:fixture.general,refresh:async()=>{},cancel:async()=>{},reconnect:()=>{},connection:"connected",error:null})}));
vi.mock("../lib/general-agent-api",async original=>({...await original<object>(),fetchGeneralSkills:async()=>[],fetchGeneralSnapshot:(...args:unknown[])=>fixture.snapshot(...args),fetchGeneralToolReceipt:(...args:unknown[])=>fixture.receipt(...args),uploadGeneralAttachment:async(_s:string,_id:string,_file:File,name:string)=>({id:"original-resource",revision:4,status:"ready",filename:name,mimeType:"text/plain",byteLength:1})}));
vi.mock("./Composer", () => ({ Composer: (props: ComponentProps<typeof Composer>) => { fixture.composer = props; return <>{props.banner}<button onClick={props.onSend}>发送回答</button></>; } }));
const source = "novel-source-selected";
const selected: Summoned = { ...EMPTY_SUMMON, skills: [{ id: source, name: "母本" }] };
const card = () => {
  const args = {
  action: "create_book", instruction: "保留母本体系的魔改方案", createBook: { title: "替命登仙", genre: "fantasy", templateIds: ["novel-source-wrong", "remold-policy"] },
};
  return { response: "魔改方案已生成", details: { toolExecutions: [{ id: "proposal", tool: "propose_action", status: "completed", args,
    details: { kind: "proposed_action", action: args.action, instruction: args.instruction, actionPayload: { createBook: args.createBook } },
  }] } };
};
let root: Root, host: HTMLDivElement;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); Element.prototype.scrollTo = vi.fn(); localStorage.clear();fixture.general=null;fixture.input=null;
  fixture.references.mockReset().mockResolvedValue({sources:[]});
  fixture.call.mockReset().mockResolvedValue({ response: "**你想怎样改编这本书？**\n\n- 续写：沿用原世界\n- 魔改：替换设定\n- 融合：结合两本母本" }); fixture.confirm.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(text));
const optionLabels = () => [...host.querySelectorAll<HTMLButtonElement>(".idraft-mode-actions button")].map(b => b.textContent);

it("removes original weak reference from mother-book choices and keeps remold grounded", async () => {
  fixture.call.mockResolvedValueOnce({ response: "你想做哪种二创？\n\n- **续写**：沿用原世界\n- **魔改**：替换设定\n- **原创**：母本只做弱参考" });
  await act(async () => root.render(<Harness />));
  expect(optionLabels()).toEqual(["续写", "魔改"]);
  expect(host.querySelectorAll(".idraft-delegate button")).toHaveLength(2);
  expect(button("续写")?.getAttribute("aria-pressed")).toBe("true");
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("魔改")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("请读取该模式 Skill");
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("直接拟一版可修改的意图卡");
  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "new-book" } });
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([source, "remold-policy"]);
});

it("offers four choices in reply order and makes fusion selectable with one source", async () => {
  fixture.call.mockResolvedValueOnce({ response: "请选一个：\n\n1. 魔改：换设定\n2. 同人续作：延续角色\n3. 原创弱参考：自己的灵感\n4. 融合（混改）：需要至少两本母本" });
  await act(async () => root.render(<Harness />));
  expect(optionLabels()).toEqual(["魔改", "同人续作", "融合（混改）"]);
  expect(button("融合")?.disabled).toBe(false);
  fixture.call.mockResolvedValueOnce({ response: "已选择融合，请添加第二本已拆母本，再继续生成方案。" });
  await act(async () => button("融合")!.click());
  expect(host.textContent).toContain("已选择融合");
  expect(fixture.call).toHaveBeenCalledTimes(2);
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("mixed-policy");
  expect(host.querySelector("output")?.textContent).toBe("clarifying");
  expect(button("确认并开始创作")).toBeUndefined();
  const second = "novel-source-second";
  await act(async () => { fixture.composer!.onSummonedChange({ ...selected, skills: [...selected.skills, {id: second, name: "第二本"}] }); fixture.composer!.onChange("第二本已选好，继续融合"); });
  fixture.call.mockResolvedValueOnce({ response: "两本已齐，候选方向：\n\n1. 双世界冲突：角色跨界\n2. 规则融合：同一世界" });
  await act(async () => fixture.composer!.onSend());
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("规则融合")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("mixed-policy");
  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "mixed-book" } });
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([source, second, "mixed-policy"]);
});

it("routes the E fanfic choice separately, preserves the selected source, and waits for confirmation", async () => {
  fixture.call.mockResolvedValueOnce({ response: "请选模式：\n\n- A. 续作：沿用原作主线\n- B. 魔改：替换世界与人物\n- C. 融合：结合多本母本\n- D. 原创：母本弱参考\n- E. 同人：指定正史范围和分歧点，创作支线" });
  await act(async () => root.render(<Harness />));
  expect(optionLabels()).toEqual(["A 续作", "B 魔改", "C 融合", "E 同人"]);
  const fanfic = card();
  Object.assign(fanfic.details.toolExecutions[0].args.createBook, { title: "同人支线", templateIds: ["novel-source-wrong", "fresh-policy", "sequel-policy"] });
  fixture.call.mockResolvedValueOnce(fanfic);
  await act(async () => button("E 同人")!.click());
  const request = fixture.call.mock.calls.at(-1)![0].instruction as string;
  expect(request).toContain("已选择同人");
  expect(request).toContain("请读取该模式 Skill");
  expect(request).toContain("fanfic-policy");
  expect(request).toContain("保留全部真实母本编号");
  expect(fixture.confirm).not.toHaveBeenCalled();
  expect(button("确认并开始创作")).toBeDefined();
  expect(host.textContent).toContain("新书书名");

  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "fanfic-book" } });
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([source, "fanfic-policy"]);
});

it("follows the latest question's custom choices instead of inventing adaptation modes", async () => {
  fixture.call.mockResolvedValueOnce({ response: "主角的开局选哪个？\n\n- **被迫卧底**：潜入敌营\n- **逃亡求生**：被组织追杀" });
  await act(async () => root.render(<Harness />));
  expect(optionLabels()).toEqual(["被迫卧底", "逃亡求生"]);
  fixture.call.mockResolvedValueOnce({ response: "冲突方向选一个：\n\n1. 家族复仇：从旧案切入\n2. 城市危机：从灾难切入\n3. 身份揭露：从秘密切入" });
  await act(async () => button("逃亡求生")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("逃亡求生");
  expect(optionLabels()).toEqual(["家族复仇", "城市危机", "身份揭露"]);
});

it("offers delegation instead of turning required information fields into choices", async () => {
  fixture.call.mockResolvedValueOnce({ response: "请补充以下信息：\n\n1. 主角：是谁\n2. 冲突：想写什么" });
  await act(async () => root.render(<Harness />));
  expect(optionLabels()).toEqual(["帮我拟一版方案"]);
});

it("rejects an unselected fresh-policy card with a mother instead of enabling confirmation", async () => {
  const proposal = card();
  proposal.details.toolExecutions[0].args.createBook.templateIds = [source, "fresh-policy"];
  fixture.call.mockResolvedValueOnce(proposal);
  await act(async () => root.render(<Harness />));
  expect(host.textContent).toContain("已选择母本，不能使用原创弱参考");
  expect(button("确认并开始创作")).toBeUndefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it("keeps a pure original card available when no mother is selected", async () => {
  const proposal = card();
  proposal.details.toolExecutions[0].args.createBook.templateIds = ["fresh-policy"];
  fixture.call.mockResolvedValueOnce(proposal);
  await act(async () => root.render(<Harness summoned={EMPTY_SUMMON} />));
  expect(button("确认并开始创作")).toBeDefined();
});
function Harness({ summoned = selected, prepareFusion = false }: { summoned?: Summoned; prepareFusion?: boolean }) {
  const draft = useRef<IntentDraftHandle>(null), copilot = useRef<CopilotPanelHandle>(null);
  const [sourceCount, setSourceCount] = useState(0), [phase, setPhase] = useState<DraftPhase>("idle");
  const [reviewAction, setReviewAction] = useState<ComponentProps<typeof CopilotPanel>["reviewAction"]>();
  const [selection, setSelection] = useState(summoned);
  const conversation=useAgentConversation({session:{kind:"session",sessionId:"remold-session"},operationActivity:{running:phase === "drafting" || phase === "creating",message:"处理中"}});
  return <MemoryRouter><output>{phase}</output><IntentDraftStage ref={draft} instruction="二创" initialInput={{ text: "二创", summoned, files: [], model: null }}
    strategy="fast" onCreated={() => {}} onPhase={setPhase} onReviewChange={setReviewAction} sourceCount={sourceCount}
    {...(prepareFusion ? { selectedReferences: selection.caps,
      referenceSelection: conversation.input?.bookContext?.actionPayload?.selectingReferences === true,
      onPrepareReferences: () => conversation.setBookContext({sessionKind:"book-create",actionPayload:{intentDraftMode:"mixed",selectingReferences:true}}),
      onToggleReference: (reference: Summoned["caps"][number], checked: boolean) => { conversation.addCapabilities(checked ? [reference] : [], checked ? [] : [reference]); },
      onGenerateReferences: () => { conversation.setBookContext({sessionKind:"book-create",actionPayload:{intentDraftMode:"mixed",selectingReferences:false}}); void copilot.current?.chooseIntentOption({label:"融合",mode:"mixed",text:"按所选资料生成"}); },
    } : {})} onChooseOption={(option) => copilot.current?.chooseIntentOption(option)} />
    <CopilotPanel ref={copilot} conversation={conversation} initialSummoned={summoned} onSummonedChange={setSelection} onSourceCountChange={setSourceCount} author="规划师" hint="" quickActions={[]}
      reviewAction={reviewAction} composerOptions={{bookContext:{sessionKind:"book-create"},transport:{submit:input=>{fixture.input=input;return draft.current!.sendMessage(input);}}}} /></MemoryRouter>;
}

it("recognizes the real A-D labels and delegates B remold directly to a confirmation card", async () => {
  fixture.call.mockResolvedValueOnce({ response: "先定一个关键问题：这次二创走哪种模式？\n\n- **D 原创（默认）**：弱参考\n- **A 续作**：沿用世界\n- **B 魔改**：替换世界观设定\n- **C 融合**：需要再选一本母本" });
  await act(async () => root.render(<Harness />));
  expect(button("通过意图卡")).toBeUndefined();
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("B 魔改")!.click());
  const request = fixture.call.mock.calls.at(-1)![0];
  expect(request.instruction).toContain("直接拟一版可修改的意图卡");
  expect(request.instruction).toContain("remold-policy");
  expect(button("通过意图卡，继续")).toBeDefined();
  expect(button("确认并开始创作")).toBeDefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it("shows real candidate wording and uses the chosen setting to request a confirmation card", async () => {
  fixture.call.mockResolvedValueOnce({ response: "B 魔改已选定。\n\n三条可直接落卡的候选（也可以完全换成你自己想的）：\n\n1. **殡葬业**：主角是殡仪馆夜班接运工。\n2. **直播禁区**：闯关直播平台。\n3. **校园规则怪谈**：主角是复读班插班生。\n\n你回一句用殡葬，我就直接出确认卡。" });
  await act(async () => root.render(<Harness />));
  expect(optionLabels()).toEqual(["殡葬业", "直播禁区", "校园规则怪谈"]);
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("殡葬业")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("propose_action");
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("殡葬业");
  expect(button("通过意图卡，继续")).toBeDefined();
});

it("shares the selected title and one confirmation lock between center and sidebar", async () => {
  const proposal = card();
  Object.assign(proposal.details.toolExecutions[0].args.createBook, { titleCandidates: ["替命登仙", "夜班接运人"] });
  fixture.call.mockResolvedValueOnce(proposal);
  await act(async () => root.render(<Harness />));
  await act(async () => button("夜班接运人")!.click());
  expect(host.querySelector(".cop-review")?.textContent).toContain("夜班接运人");
  let resolve!: (value: unknown) => void;
  fixture.confirm.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const center = button("确认并开始创作")!, sidebar = button("通过意图卡，继续")!;
  expect(sidebar).toBeDefined();
  await act(async () => { sidebar.click(); center.click(); });
  expect(fixture.confirm).toHaveBeenCalledTimes(1);
  expect(fixture.confirm.mock.calls[0][0].createBook.title).toBe("夜班接运人");
  expect(sidebar.disabled).toBe(true);
  expect(center.disabled).toBe(true);
  await act(async () => resolve({ error: { message: "暂不可用" } }));
  expect(button("通过意图卡，继续")?.disabled).toBe(false);
  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "new-book" } });
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm).toHaveBeenCalledTimes(2);
});

it("keeps answering available and renders the question as readable Markdown", async () => {
  await act(async () => root.render(<Harness />));
  expect(host.querySelector("output")?.textContent).toBe("clarifying");
  expect(host.querySelector("strong")?.textContent).toContain("你想怎样改编");
  expect(button("魔改")).toBeDefined();
  expect(button("续写")?.getAttribute("aria-pressed")).toBe("true");
  expect(button("融合")?.disabled).toBe(false);
  expect(host.querySelectorAll(".idraft-delegate button")).toHaveLength(3);
  await act(async () => fixture.composer!.onChange("我想续写原来的故事"));
  await act(async () => fixture.composer!.onSend());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toBe("我想续写原来的故事");
  expect(fixture.call.mock.calls.at(-1)![0].requestedSkills).toEqual([source]);
});

it("generates a sequel proposal with the selected source and waits for confirmation", async () => {
  await act(async () => root.render(<Harness />));
  await act(async () => fixture.composer!.onChange("主角换成姜烬的后辈"));
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("续写")!.click());
  const request = fixture.call.mock.calls.at(-1)![0];
  expect(request.instruction).toContain("续写");
  expect(request.instruction).toContain("主角换成姜烬的后辈");
  expect(request.requestedSkills).toEqual([source]);
  expect(button("确认并开始创作")).toBeDefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "new-book" } });
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([source, "sequel-policy"]);
});

it("guides fusion to a second source and then preserves both source IDs", async () => {
  await act(async () => root.render(<Harness />));
  expect(button("融合")?.disabled).toBe(false);
  fixture.call.mockResolvedValueOnce({ response: "请添加第二本已拆母本。" });
  await act(async () => button("融合")!.click());
  expect(host.textContent).toContain("第二本已拆母本");
  const second = "cloud:second-source";
  await act(async () => fixture.composer!.onSummonedChange({ ...selected,
    caps: [{ ref: { kind: "cloud-template", id: second }, label: "第二本母本" }] }));
  expect(button("帮我拟一版方案")?.disabled).toBe(false);
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("帮我拟一版方案")!.click());
  const request = fixture.call.mock.calls.at(-1)![0];
  expect(request.instruction).toContain("融合");
  expect(request.instruction).toContain("mixed-policy");
  expect(request.requestedSkills).toEqual([source]);
  expect(request.capabilityRefs).toEqual([{ kind: "cloud-template", id: second }]);
  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "new-book" } });
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([source, second, "mixed-policy"]);
});

it("uses current unsent text, source, agents, files and model, and still waits for confirmation", async () => {
  await act(async () => root.render(<Harness />));
  const cloud = "cloud:current-source";
  const files = [{ id: "ref", filename: "设定.txt", mediaType: "text/plain", dataUrl: "data:text/plain;base64,YQ==", size: 1, deconstructable: false }];
  await act(async () => {
    fixture.composer!.onChange("保留卧底设定");
    fixture.composer!.onSummonedChange({ ...EMPTY_SUMMON, caps: [{ ref: { kind: "cloud-template", id: cloud }, label: "新的母本" }],
      agents: [{ name: "主角甲", persona: "冷静的卧底", graphId: "source", tier: "major", agentType: "character", plotWeight: 90,
        flowTags: [], bio: "卧底", appearance: "", goal: "", conflict: "", abilities: "", relationships: "", growth: "", behavior: "" }] });
    fixture.composer!.attachmentControl!.onPick(files.map(file=>new File(["a"],file.filename,{type:file.mediaType})));
  });
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("魔改")!.click());
  const request = fixture.call.mock.calls.at(-1)![0];
  expect(request.sessionId).toBe("remold-session");
  expect(request.instruction).toContain("保留卧底设定");
  expect(request.instruction).toContain("主角甲");
  expect(request.instruction).toContain("模式 Skill 为 remold-policy");
  expect(request.capabilityRefs).toEqual([{ kind: "cloud-template", id: cloud }]);
  expect(request.resourceRefs).toEqual([{kind:"attachment",id:"original-resource",revision:4}]);
  expect(request.model).toBe("chosen-model"); expect(request.service).toBe("chosen-service");
  expect(button("魔改")).toBeUndefined();
  expect(button("确认并开始创作")).toBeDefined(); expect(fixture.confirm).not.toHaveBeenCalled();
  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "new-book" } });
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([cloud, "remold-policy"]);
});

it("preserves a failed draft, suppresses duplicate clicks, and retries with the same context", async () => {
  await act(async () => root.render(<Harness />));
  const files = [{ id: "ref", filename: "设定.txt", mediaType: "text/plain", dataUrl: "data:text/plain;base64,YQ==", size: 1, deconstructable: false }];
  await act(async () => { fixture.composer!.onChange("保留卧底设定"); fixture.composer!.attachmentControl!.onPick(files.map(file=>new File(["a"],file.filename,{type:file.mediaType}))); });
  let reject!: (error: Error) => void;
  fixture.call.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
  const generate = button("魔改")!;
  await act(async () => { generate.click(); generate.click(); });
  expect(fixture.call).toHaveBeenCalledTimes(2);
  expect(button("魔改")?.getAttribute("aria-pressed")).toBe("true");
  expect(button("续写")?.getAttribute("aria-pressed")).toBe("false");
  expect(button("魔改")?.disabled).toBe(true);
  expect(host.querySelectorAll(".idraft-delegate button")).toHaveLength(3);
  await act(async () => reject(new Error("网关暂不可用")));
  expect(fixture.composer!.value).toBe("保留卧底设定");
  expect(fixture.composer!.summoned).toEqual(selected);
  expect(fixture.composer!.attachmentControl!.items).toMatchObject([{filename:"设定.txt"}]);
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("魔改")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toBe(fixture.call.mock.calls[1][0].instruction);
  expect(fixture.composer!.value).toBe("");
  expect(fixture.composer!.attachmentControl!.items).toEqual([]);
});

it("preserves a failed sequel request so the same mode can be retried", async () => {
  await act(async () => root.render(<Harness />));
  await act(async () => fixture.composer!.onChange("主角是原作配角"));
  fixture.call.mockRejectedValueOnce(new Error("网关暂不可用"));
  await act(async () => button("续写")!.click());
  expect(fixture.composer!.value).toBe("主角是原作配角");
  expect(button("续写")).toBeDefined();
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("续写")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("主角是原作配角");
  expect(button("确认并开始创作")).toBeDefined();
});

it("keeps an autonomous remold proposal behind manual confirmation even when autoConfirm is set", async () => {
  const draft = createRef<IntentDraftHandle>();
  await act(async () => root.render(<MemoryRouter><IntentDraftStage ref={draft} instruction="二创" initialInput={{ text: "二创", summoned: selected, files: [], model: null }}
    strategy="fast" autoConfirm onCreated={() => {}} /></MemoryRouter>));
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => { await draft.current!.send({ text: "帮我生成魔改方案", summoned: selected, files: [], model: null, intentDraftMode: "remold" }); });
  expect(button("确认并开始创作")).toBeDefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => { await draft.current!.send({ text: "换个书名", summoned: selected, files: [], model: null }); });
  expect(button("确认并开始创作")).toBeDefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it("keeps context choices visible and guides the user when a source is removed", async () => {
  await act(async () => root.render(<Harness />));
  await act(async () => fixture.composer!.onSummonedChange(EMPTY_SUMMON));
  fixture.call.mockResolvedValueOnce({ response: "请选择一本已拆母本。" });
  await act(async () => button("魔改")!.click());
  expect(host.textContent).toContain("选择一本已拆母本");
  expect(fixture.call).toHaveBeenCalledTimes(2);
  expect(host.querySelector("output")?.textContent).toBe("clarifying");
  await act(async () => fixture.composer!.onSummonedChange(selected));
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("帮我拟一版方案")!.click());
  expect(button("确认并开始创作")).toBeDefined();
});

it("does not invent choices for an open question without a mother book", async () => {
  fixture.call.mockResolvedValueOnce({ response: "说说你想写什么？" });
  await act(async () => root.render(<Harness summoned={EMPTY_SUMMON} />));
  expect(optionLabels()).toEqual([]);
});

it("offers one delegation exit for an open template question without inventing mode choices", async () => {
  fixture.call.mockResolvedValueOnce({ response: "你希望把母本的设定换成什么？" });
  await act(async () => root.render(<Harness />));
  expect(optionLabels()).toEqual(["帮我拟一版方案"]);
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("帮我拟一版方案")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("propose_action");
  expect(button("通过意图卡，继续")).toBeDefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it("shows a plain-text clarification without reporting a failed request or a confirmation card", async () => {
  await act(async () => root.render(<Harness />));
  fixture.call.mockResolvedValueOnce({ response: "还需要补充设定。" });
  await act(async () => button("魔改")!.click());
  expect(host.textContent).not.toContain("尚未生成可确认的意图卡");
  expect(host.querySelector("output")?.textContent).toBe("clarifying");
  expect(button("魔改")).toBeUndefined();
  expect(button("确认并开始创作")).toBeUndefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it("accepts a follow-up candidate question and preserves the chosen mode through its answer", async () => {
  await act(async () => root.render(<Harness />));
  fixture.call.mockResolvedValueOnce({ response: "选择一个新设定：\n\n1. 殡葬业：夜班接运工\n2. 直播禁区：规则直播间" });
  await act(async () => button("魔改")!.click());
  expect(host.querySelector("output")?.textContent).toBe("clarifying");
  expect(optionLabels()).toEqual(["殡葬业", "直播禁区"]);
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("殡葬业")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("remold-policy");
  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "new-book" } });
  await act(async () => button("通过意图卡，继续")!.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([source, "remold-policy"]);
});

it("replaces stale choices with the current clarification when no new choices are returned", async () => {
  fixture.call.mockResolvedValueOnce({ response: "候选方向：\n\n1. 殡葬业：夜班接运工\n2. 直播禁区：规则直播间" });
  await act(async () => root.render(<Harness />));
  fixture.call.mockResolvedValueOnce({ response: "还需要补充设定。" });
  await act(async () => button("殡葬业")!.click());
  expect(host.querySelector("output")?.textContent).toBe("clarifying");
  expect(optionLabels()).toEqual(["帮我拟一版方案"]);
  expect(button("通过意图卡，继续")).toBeUndefined();
});

it("pauses the old card's confirmation while a revision asks a new choice", async () => {
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => root.render(<Harness />));
  fixture.call.mockResolvedValueOnce({ response: "开局换成哪个？\n\n1. 夜班接运：第一次出车\n2. 禁区直播：第一次开播" });
  await act(async () => fixture.composer!.onChange("换一个开局"));
  await act(async () => fixture.composer!.onSend());
  expect(optionLabels()).toEqual(["夜班接运", "禁区直播"]);
  expect(button("通过意图卡，继续")).toBeUndefined();
  expect(button("确认并开始创作")).toBeUndefined();
});

it("keeps an existing card when a later conversation request fails", async () => {
  fixture.call.mockResolvedValueOnce(card());
  const draft = createRef<IntentDraftHandle>();
  await act(async () => root.render(<MemoryRouter><IntentDraftStage ref={draft} instruction="二创" initialInput={{ text: "二创", summoned: selected, files: [], model: null }} strategy="fast" onCreated={() => {}} /></MemoryRouter>));
  fixture.call.mockRejectedValueOnce(new Error("暂不可用"));
  await act(async () => { await expect(draft.current!.send({ text: "换个方向", summoned: selected, files: [], model: null })).rejects.toThrow("暂不可用"); });
  expect(button("确认并开始创作")).toBeDefined();
  expect(host.textContent).toContain("替命登仙");
});

it("retains a manually chosen original role through first server echo and carries its portrait into the next request",async()=>{
 await act(async()=>root.render(<Harness/>));
 const agent={name:"原角色UID",persona:"冷静的卧底",graphId:"source",tier:"major",agentType:"character",plotWeight:90,flowTags:[],bio:"不可丢失的原档案",appearance:"",goal:"",conflict:"",abilities:"",relationships:"",growth:"",behavior:""};
 await act(async()=>{fixture.composer!.onSummonedChange({...selected,agents:[agent]});fixture.composer!.onChange("第一轮讨论");});
 await act(async()=>fixture.composer!.onSend());const original=fixture.input!;expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("不可丢失的原档案");
 fixture.general={...emptyGeneralAgentState("remold-session"),inputs:[{...original,state:"applied"}]};
 await act(async()=>root.render(<Harness/>));expect(fixture.composer!.summoned.agents).toEqual([agent]);
 await act(async()=>fixture.composer!.onChange("第二轮继续使用该角色"));await act(async()=>fixture.composer!.onSend());
 expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("原角色UID");expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("不可丢失的原档案");
});
it("keeps a completed intent attempt without a card editable instead of freezing it as an uncertain send",async()=>{
 await act(async()=>root.render(<Harness/>));await act(async()=>fixture.composer!.onChange("补充要求"));
 fixture.call.mockResolvedValueOnce({response:"还需要补充故事冲突。"});await act(async()=>button("魔改")!.click());
 expect(fixture.composer!.readOnly).toBe(false);expect(fixture.composer!.value).toBe("");expect(host.textContent).not.toContain("尚未生成可确认的意图卡");expect(host.querySelector("output")?.textContent).toBe("clarifying");
 const first=fixture.input!;await act(async()=>fixture.composer!.onChange("新的冲突要求"));fixture.call.mockResolvedValueOnce(card());await act(async()=>fixture.composer!.onSend());
 expect(fixture.input!.messageId).not.toBe(first.messageId);expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("新的冲突要求");expect(button("确认并开始创作")).toBeDefined();
});


it("renders the reported fanfic POV choices as a normal clarification and confirms the selected branch", async () => {
  fixture.call.mockResolvedValueOnce({ response: "请选模式：\n\n1. 同人：独立支线\n2. 魔改：新主角" });
  await act(async () => root.render(<Harness />));
  fixture.call.mockResolvedValueOnce({ response: "在出卡前我需要确认一个关键点。\n\n**你要写谁的那一面？** 母本正史目前停在第13章。可选：\n\n1. **厉千绝视角**：宗卷与护送\n2. **赵铁头视角**：采药旧事\n3. **老瘸子视角**：破庙旧闻\n4. **另拟**：其他角色" });
  await act(async () => button("同人")!.click());
  expect(host.querySelector("output")?.textContent).toBe("clarifying");
  expect(optionLabels()).toEqual(["厉千绝视角", "赵铁头视角", "老瘸子视角", "另拟"]);
  expect(host.textContent).not.toContain("本次请求未完成");
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("厉千绝视角")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("fanfic-policy");
  expect(button("确认并开始创作")).toBeDefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
});


it("confirms a single-source fusion without inventing or requiring a second source", async () => {
  fixture.call.mockResolvedValueOnce({ response: "请选择：\n\n1. 同人：支线\n2. 混改：融入新设定" });
  await act(async () => root.render(<Harness />));
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("混改")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].instruction).toContain("mixed-policy");
  expect(button("确认并开始创作")).toBeDefined();
  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "one-source-fusion" } });
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([source, "mixed-policy"]);
});


it.each([
  ["续作", "sequel-policy"], ["魔改", "remold-policy"],
  ["融合", "mixed-policy"], ["同人", "fanfic-policy"],
])("renders nested remix choices and sends %s to its Skill", async (label, skill) => {
  fixture.call.mockResolvedValueOnce({ response: `请补上这几点，我就能直接给你出确认卡：

1. 二创模式（四选一）：
   - 续作：接母本终局往下写
   - 魔改：留世界与武道体系，换主角、换剧情
   - 融合：与另一本母本合并
   - 同人：沿用母本正史人物世界，写时间点上的独立支线
2. 新书的方向：主角、开局处境、核心冲突。
3. 可选：书名、平台、篇幅。` });
  await act(async () => root.render(<Harness />));
  expect(optionLabels()).toEqual(["续作", "魔改", "融合", "同人"]);
  expect(button("帮我拟一版方案")).toBeUndefined();
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button(label)!.click());
  const request = fixture.call.mock.calls.at(-1)![0];
  expect(request.instruction).toContain(skill);
  expect(request.requestedSkills).toEqual([source]);
  expect(button("确认并开始创作")).toBeDefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it("keeps real reference recommendations visible when the same turn also produces an intent card", async () => {
  await act(async () => root.render(<Harness />));
  const result = card();
  fixture.call.mockResolvedValueOnce({ ...result, details: { toolExecutions: [
    { id: "recommend", tool: "recommend_novel_references", status: "completed", details: { sources: [
      { graphId: "partial-graph", title: "未拆完参考书", statusLabel: "已有资料，尚未拆完", graphChapters: 3,
        graphChapterRanges: [{ from: 1, to: 2 }, { from: 4, to: 4 }], importedChapters: 100,
        writingChapters: null, confirmedWritingChapters: null, plannedChapters: null, writingStatus: "unknown", deconstructionStatus: "not_completed" },
    ] } }, ...result.details.toolExecutions,
  ] } });
  await act(async () => button("魔改")!.click());
  const list = host.querySelector('section[aria-label="可参考的知识图谱书目"]');
  expect(list?.textContent).toContain("未拆完参考书");
  expect(list?.textContent).toContain("导入 100 章");
  expect(list?.textContent).toContain("目录 3 章：1–2、4");
  expect(button("确认并开始创作")).toBeDefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
});


it("renders normalized proposal candidates and submits the user's choice instead of raw model arguments", async () => {
  const candidates = ["大道诡异行", "独行诡途", "诡仙问长生"];
  const createBook = { title: candidates[0], titleCandidates: candidates, templateIds: [source, "mixed-policy"] };
  fixture.call.mockResolvedValueOnce({ details: { toolExecutions: [{ id: "proposal", tool: "propose_action", status: "completed",
    args: { action: "create_book", title: "融合方案", instruction: "原始参数", createBook: { titleCandidates: candidates } },
    details: { kind: "proposed_action", action: "create_book", title: "融合意图卡", instruction: "校正后的融合方案", actionPayload: { createBook } },
  }] } });
  await act(async () => root.render(<Harness />));
  for (const name of candidates) expect(button(name)).toBeDefined();
  expect(host.textContent).toContain("新书书名（3 选 1）");
  await act(async () => button(candidates[1])!.click());
  fixture.confirm.mockResolvedValueOnce({ creationLoop: { bookId: "new-book" } });
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls[0][0].createBook).toMatchObject({ ...createBook, title: candidates[1] });
});


it("does not present raw arguments from a failed proposal as a confirmable intent card", async () => {
  const failed = card();
  Object.assign(failed.details.toolExecutions[0], { status: "error", details: { status: "failed", message: "missing title" } });
  fixture.call.mockResolvedValueOnce(failed);
  await act(async () => root.render(<Harness />));
  expect(button("确认并开始创作")).toBeUndefined();
  expect(fixture.confirm).not.toHaveBeenCalled();
});


it("loads the user's graph references in fusion even when the model only returns a proposal", async () => {
  const data = { sources: ["第一本", "第二本"].map((title, i) => ({ graphId: `graph-${i}`, title, statusLabel: "已有资料，尚未拆完", graphChapters: 3,
    graphChapterRanges: [{from:1,to:3}], importedChapters: 100, writingChapters: null, confirmedWritingChapters: null, plannedChapters: null,
    writingStatus: "unknown", deconstructionStatus: "not_completed" })) };
  fixture.references.mockResolvedValue(data);
  const use = vi.fn(() => true), draft = createRef<IntentDraftHandle>();
  await act(async () => root.render(<MemoryRouter><IntentDraftStage ref={draft} externalConversation instruction="" strategy="fast" onCreated={() => {}} onUseReferences={use}/></MemoryRouter>));
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => { await draft.current!.send({text:"融合",summoned:selected,files:[],model:null,intentDraftMode:"mixed"}); });
  expect(fixture.references).toHaveBeenCalledTimes(1);
  expect(host.querySelector('section[aria-label="本书参考资料"]')).not.toBeNull();
  expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  expect(use).not.toHaveBeenCalled();
  expect(button("确认并开始创作")!.disabled).toBe(false);
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it("keeps a generated intent usable and its summary visible when optional reference lookup fails", async () => {
  fixture.references.mockRejectedValueOnce(new Error("图谱暂时不可用")).mockResolvedValueOnce({sources:[]});
  await act(async () => root.render(<Harness />));
  fixture.call.mockResolvedValueOnce(card());
  await act(async () => button("融合")!.click());
  expect(host.querySelector('section[aria-label="本书参考资料"]')).not.toBeNull();
  expect(button("确认并开始创作")!.disabled).toBe(false);
  expect(button("重新加载推荐")).toBeUndefined();

});


it("restores a fusion proposal and its picker from only the current session receipt without rerunning the model", async () => {
  const proposal=card(); proposal.details.toolExecutions[0].details.actionPayload.createBook.templateIds=[source,"mixed-policy"];
  fixture.snapshot.mockResolvedValue({messages:[{capabilityRefs:[]}],runs:[{id:"saved-run"}],events:[{type:"tool",runId:"saved-run",payload:{name:"propose_action",status:"succeeded",callId:"saved-call"}}]});
  fixture.receipt.mockResolvedValue({name:"propose_action",callId:"saved-call",status:"succeeded",receipt:{details:proposal.details.toolExecutions[0].details}});
  fixture.references.mockResolvedValue({sources:[]});
  await act(async()=>root.render(<MemoryRouter><IntentDraftStage instruction="" strategy="fast" externalConversation restoredSessionId="saved-fusion" onCreated={()=>{}} /></MemoryRouter>));
  expect(fixture.receipt.mock.calls[0].slice(0,3)).toEqual(["saved-fusion","saved-run","saved-call"]);
  expect(button("确认并开始创作")).toBeDefined();
  expect(host.querySelector<HTMLInputElement>('input[aria-label="书名"]')?.value).toBe("替命登仙");
  expect(fixture.references).toHaveBeenCalled(); expect(fixture.call).not.toHaveBeenCalled(); expect(fixture.confirm).not.toHaveBeenCalled();
});


it("waits for fusion reference selection, submits all selected teams and preserves them after generation and confirmation", async () => {
  fixture.references.mockResolvedValue({ sources: ["第一本", "第二本"].map((title,i) => ({graphId:`graph-${i}`,title,statusLabel:"已有图谱资料",graphChapters:3,graphChapterRanges:[{from:1,to:3}],importedChapters:100,writingChapters:null,confirmedWritingChapters:null,plannedChapters:null,writingStatus:"unknown",deconstructionStatus:"not_completed"})) });
  await act(async () => root.render(<Harness prepareFusion />));
  const calls = fixture.call.mock.calls.length;
  await act(async () => button("融合")!.click());
  expect(fixture.call).toHaveBeenCalledTimes(calls);
  expect(button("确认并开始创作")).toBeUndefined();
  expect(host.textContent).toContain("选择融合参考作品");
  for (const checkbox of host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) await act(async () => checkbox.click());
  expect(fixture.composer!.summoned.caps.map(item=>item.label)).toEqual(["专家团：第一本","专家团：第二本"]);
  let finish!: (value: ReturnType<typeof card>) => void;
  fixture.call.mockImplementationOnce(() => new Promise(resolve => {finish=resolve;}));
  await act(async () => button("按当前选择生成意图卡")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].capabilityRefs).toEqual([{kind:"book-team",id:"graph-0"},{kind:"book-team",id:"graph-1"}]);
  expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  expect(host.querySelector('section[aria-label="本书参考资料"]')?.textContent).toContain("第一本");
  await act(async () => finish(card()));
  expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  expect(host.querySelector('section[aria-label="本书参考资料"]')?.textContent).toContain("第二本");
  expect(fixture.composer!.summoned.caps).toHaveLength(2);
  await act(async () => button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls.at(-1)![0].createBook.referenceBookIds).toEqual(["graph-0","graph-1"]);
});


it("reopens checked references after generation and regenerates the card before confirming a changed selection", async () => {
  fixture.references.mockResolvedValue({sources:["第一本","第二本"].map((title,i)=>({graphId:`graph-${i}`,title,statusLabel:"部分资料",graphChapters:2,graphChapterRanges:[{from:1,to:2}],importedChapters:100,writingChapters:null,confirmedWritingChapters:null,plannedChapters:null,writingStatus:"unknown",deconstructionStatus:"not_completed"}))});
  await act(async()=>root.render(<Harness prepareFusion/>));
  await act(async()=>button("融合")!.click());
  for (const box of host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) await act(async()=>box.click());
  fixture.call.mockResolvedValueOnce(card());
  await act(async()=>button("按当前选择生成意图卡")!.click());
  const calls=fixture.call.mock.calls.length;
  await act(async()=>button("调整参考")!.click());
  expect(fixture.call).toHaveBeenCalledTimes(calls);
  expect([...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(b=>b.checked)).toEqual([true,true]);
  await act(async()=>host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!.click());
  expect(button("确认并开始创作")).toBeUndefined();
  expect(fixture.call).toHaveBeenCalledTimes(calls);
  fixture.call.mockResolvedValueOnce(card());
  await act(async()=>button("更新意图卡")!.click());
  expect(fixture.call.mock.calls.at(-1)![0].capabilityRefs).toEqual([{kind:"book-team",id:"graph-0"}]);
  expect(host.querySelector('section[aria-label="本书参考资料"]')?.textContent).toContain("第一本");
  expect(host.querySelector('section[aria-label="本书参考资料"]')?.textContent).not.toContain("第二本");
  await act(async()=>button("确认并开始创作")!.click());
  expect(fixture.confirm.mock.calls.at(-1)![0].createBook.referenceBookIds).toEqual(["graph-0"]);
});
