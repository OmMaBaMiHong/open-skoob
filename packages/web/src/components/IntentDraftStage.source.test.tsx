// @vitest-environment jsdom
import { act, createRef, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IntentDraftStage, type IntentDraftHandle } from "./IntentDraftStage";
import { CopilotPanel } from "./CopilotPanel";
import type { Composer } from "./Composer";
import type { AgentEvent } from "../lib/api";
import { EMPTY_SUMMON, type Summoned } from "../types/composer";

const fixture = vi.hoisted(() => ({ call: vi.fn(), confirm: vi.fn(), snapshot: vi.fn(), subscribe: vi.fn(), disconnect: vi.fn(),
  event: null as ((event: AgentEvent) => void) | null, composer: null as ComponentProps<typeof Composer> | null,
  data: { skills: [], agents: [], genres: [], templates: [], installed: [], models: [], selected: null, selectModel: vi.fn() } }));
vi.mock("../lib/api", async original => ({ ...await original<object>(), createSession: async () => ({ sessionId: "source-session" }),
  callAgent: (...args: unknown[]) => fixture.call(...args), confirmCreateBook: (...args: unknown[]) => fixture.confirm(...args),
  AgentEventSource: class {
    constructor(event: (event: AgentEvent) => void, _error: unknown, options: unknown) { fixture.event = event; fixture.subscribe(options); }
    connect() {}
    disconnect() { fixture.disconnect(); }
  } }));
vi.mock("../lib/model-choice", async original => ({ ...await original<object>(), modelChoiceParams: () => ({}), readModelChoice: () => fixture.data.selected }));
vi.mock("../lib/general-agent-api", async original => ({ ...await original<object>(), fetchGeneralSnapshot: (...args: unknown[]) => fixture.snapshot(...args) }));
vi.mock("../hooks/use-composer-data", () => ({ useComposerData: () => fixture.data, withInstalledSkills: (value: unknown) => value }));
vi.mock("./Composer", () => ({ Composer: (props: ComponentProps<typeof Composer>) => { fixture.composer = props; return <button onClick={props.onSend}>发送修改</button>; } }));
let root: Root, host: HTMLDivElement;
const source = "novel-source-general-55063640e5e5d858d2455b8e7ae4fa9feae8c052-759bf07e09ac";
const selected: Summoned = { ...EMPTY_SUMMON, skills: [{ id: source, name: "神秘复苏" }] };
const proposal = () => {
  const args = {
  action: "create_book", instruction: "鬼怪方向", createBook: { title: "万鬼复苏", genre: "horror", templateIds: ["novel-source-shenmi-fusu", "remold-policy"] },
};
  return { response: "新版意图卡", details: { toolExecutions: [{ id: "proposal", tool: "propose_action", status: "completed", args,
    details: { kind: "proposed_action", action: args.action, instruction: args.instruction, actionPayload: { createBook: args.createBook } },
  }] } };
};
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); Element.prototype.scrollTo = vi.fn(); fixture.call.mockReset(); fixture.confirm.mockReset();
  fixture.subscribe.mockClear(); fixture.disconnect.mockClear(); fixture.event = null;
  fixture.call.mockResolvedValue(proposal()); fixture.confirm.mockResolvedValue({ creationLoop: { bookId: "万鬼复苏", loopId: "loop" } });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it("restores a failed intent with no generated content and keeps normal retry available", async () => {
  const error = "429: Upstream rate limit exceeded, please retry later";
  const retry = vi.fn(async () => true), phase = vi.fn(), draft = createRef<IntentDraftHandle>();
  fixture.snapshot.mockResolvedValueOnce({ messages: [], events: [], runs: [{ id: "failed-run", status: "failed", summary: error }] });
  await act(async () => root.render(<MemoryRouter><IntentDraftStage ref={draft} externalConversation restoredSessionId="failed-session" instruction="" strategy="fast"
    onRetryMessage={retry} onPhase={phase} onCreated={() => {}} /></MemoryRouter>));
  expect(phase).toHaveBeenLastCalledWith("error");
  expect(fixture.subscribe).not.toHaveBeenCalled();
  expect(host.textContent).toContain(error);
  await act(async () => { await draft.current!.retry(); });
  expect(retry).toHaveBeenCalledOnce();
  expect(fixture.call).not.toHaveBeenCalled();
});

it("uses the preview stream only for its own accepted task and releases it while awaiting the receipt", async () => {
  let complete!: (value: ReturnType<typeof proposal>) => void;
  fixture.call.mockImplementationOnce((_input, onJob: (id: string) => void) => {
    onJob("intent-job");
    return new Promise(resolve => { complete = resolve; });
  });
  await act(async () => root.render(<MemoryRouter><IntentDraftStage instruction="二创" strategy="fast" onCreated={() => {}} /></MemoryRouter>));
  expect(fixture.subscribe).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "source-session", pauseWhenHidden: true }));
  const chunk = { sessionId: "source-session", runId: "intent-run", startedAt: 1, updatedAt: 2, offset: 0, text: "先梳理主角" };
  await act(async () => fixture.event?.({ type: "intent:thinking", data: { ...chunk, sessionId: "other-session" } }));
  expect(host.querySelector("[data-chapter-thinking]")).toBeNull();
  await act(async () => fixture.event?.({ type: "intent:thinking", data: chunk }));
  await act(async () => fixture.event?.({ type: "intent:thinking", data: { ...chunk, offset: 2, text: "理主角" } }));
  expect(host.querySelector("[data-chapter-thinking] .so-block-body")?.textContent).toBe("先梳理主角");
  await act(async () => fixture.event?.({ type: "agent:job", data: { jobId: "other-job" } }));
  expect(fixture.disconnect).not.toHaveBeenCalled();
  await act(async () => fixture.event?.({ type: "agent:job", data: { jobId: "intent-job" } }));
  expect(fixture.disconnect).toHaveBeenCalledOnce();
  expect(fixture.subscribe).toHaveBeenCalledOnce();
  await act(async () => complete(proposal()));
  expect(host.querySelector("[data-chapter-thinking]")).toBeNull();
  expect(host.textContent).toContain("确认并开始创作");
});

it("opens the existing session preview when restoring a running draft", async () => {
  fixture.snapshot.mockResolvedValueOnce({ messages: [], events: [], runs: [{ id: "active-run", status: "running" }] });
  await act(async () => root.render(<MemoryRouter><IntentDraftStage externalConversation restoredSessionId="restored-session" instruction="" strategy="fast" onCreated={() => {}} /></MemoryRouter>));
  expect(fixture.subscribe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "restored-session" }));
  expect(fixture.call).not.toHaveBeenCalled();
});

it("carries the selected source through repeated intent edits and confirmation without accepting the model's rewritten ID", async () => {
  const draft = createRef<IntentDraftHandle>();
  await act(async () => root.render(<><IntentDraftStage ref={draft} instruction="二创" initialInput={{ text: "二创", files: [], model: null, summoned: selected }} strategy="fast" onCreated={() => {}} />
</>));
  expect(fixture.call.mock.calls[0][0].requestedSkills).toEqual([source]);
  for (const text of ["异响不清楚，改一下", "不要点名，回到鬼的方向"]) {
    await act(async () => { await draft.current!.send({text,summoned:selected,files:[],model:null}); });
    expect(fixture.call.mock.calls.at(-1)![0].requestedSkills).toEqual([source]);
  }
  const confirm = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("确认并开始创作"))!;
  await act(async () => confirm.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([source, "remold-policy"]);
});

it("uses the explicitly selected cloud source in the creation card", async () => {
  const cloud = "cloud:contributed-source";
  await act(async () => root.render(<IntentDraftStage instruction="二创" initialInput={{ text: "二创", files: [], model: null,
    summoned: { ...EMPTY_SUMMON, caps: [{ ref: { kind: "cloud-template", id: cloud }, label: "母本" }] } }} strategy="fast" onCreated={() => {}} />));
  const confirm = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("确认并开始创作"))!;
  await act(async () => confirm.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).toEqual([cloud, "remold-policy"]);
});

it("uses the current mother selection when the user replaces or removes it", async () => {
  const draft=createRef<IntentDraftHandle>();
  await act(async()=>root.render(<IntentDraftStage ref={draft} instruction="" strategy="fast" onCreated={()=>{}}/>));
  const changed={...EMPTY_SUMMON,skills:[{id:"novel-source-other",name:"另一母本"}]};
  for (const summoned of [changed,EMPTY_SUMMON]) {
    await act(async()=>{await draft.current!.send({text:"修改",summoned,files:[],model:null});});
    expect(fixture.call.mock.calls.at(-1)![0].requestedSkills).toEqual(summoned.skills.map(skill=>skill.id));
  }
});

it("does not restore a removed mother book from a stale model proposal", async () => {
  const draft = createRef<IntentDraftHandle>();
  await act(async () => root.render(<IntentDraftStage ref={draft} instruction="二创" initialInput={{ text: "二创", files: [], model: null, summoned: selected }} strategy="fast" onCreated={() => {}} />));
  await act(async () => { await draft.current!.send({ text: "去掉母本，写原创", summoned: EMPTY_SUMMON, files: [], model: null }); });
  const confirm = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("确认并开始创作"))!;
  await act(async () => confirm.click());
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).not.toContain("novel-source-shenmi-fusu");
  expect(fixture.confirm.mock.calls[0][0].createBook.templateIds).not.toContain("remold-policy");
});

it("adapts the canonical pre-book message to the original intent card and keeps explicit confirmation, title and created book identity", async () => {
  const draft = createRef<IntentDraftHandle>(), created = vi.fn();
  await act(async () => root.render(<IntentDraftStage ref={draft} externalConversation instruction="已有开场" strategy="simulate" approvalPolicy="review" creationMode="guided" onCreated={created} />));
  expect(fixture.call).not.toHaveBeenCalled();
  const session = await draft.current!.ensureSession(); expect(await draft.current!.ensureSession()).toEqual(session);
  fixture.call.mockResolvedValueOnce({ ...proposal(), details: { ...proposal().details, generalRunId: "original-durable-run" } });
  await act(async () => { expect(await draft.current!.sendMessage({ sessionId: session.sessionId, messageId: "original-id", parts: [{type:"text",text:"保留全部原约束"},{type:"resource",ref:{kind:"attachment",id:"original-file",revision:4}}],
    model:{service:"explicit-service",model:"explicit-model"}, thinking:false, selectedSkillAssetIds:["42"], selectedSkillVersions:{"42":3}, selectedAgentAssetIds:[], requestedSkills:[source],
    capabilityRefs:[{kind:"prompt-template-once",id:"once-template"}], creationStrategy:"simulate", creationMode:"guided",
    bookContext:{sessionKind:"book-create",brainstormCardId:"original-brainstorm",approvalPolicy:"review",creationMode:"guided",promptRefs:[{kind:"prompt-template-once",id:"once-template"}],actionPayload:{intentDraftMode:"remold",intentInheritScope:"style-only",intentOption:"原选项"}} })).toEqual({runId:"original-durable-run"}); });
  const request=fixture.call.mock.calls[0][0];expect(request).toMatchObject({messageId:"original-id",sessionId:"source-session",resourceRefs:[{kind:"attachment",id:"original-file",revision:4}],model:"explicit-model",service:"explicit-service",thinking:false,
    selectedSkillAssetIds:["42"],selectedSkillVersions:{"42":3},brainstormCardId:"original-brainstorm",promptRefs:[{kind:"prompt-template-once",id:"once-template"}]});
  expect(request.instruction).toContain("只借写法");expect(request.instruction).toContain("remold-policy");expect(fixture.confirm).not.toHaveBeenCalled();
  const title=host.querySelector<HTMLInputElement>('[aria-label="书名"]')!;
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(title,"用户修改的书名");title.dispatchEvent(new Event("input",{bubbles:true}));});
  await act(async()=>[...host.querySelectorAll('button')].find(button=>button.textContent?.includes("确认并开始创作"))!.click());
  expect(fixture.confirm).toHaveBeenCalledOnce();expect(fixture.confirm.mock.calls[0][0]).toMatchObject({sessionId:"source-session",createBook:{title:"用户修改的书名",templateIds:[source,"remold-policy"]},promptRefs:[{kind:"prompt-template-once",id:"once-template"}]});expect(created).toHaveBeenCalledWith("万鬼复苏");expect(fixture.call).toHaveBeenCalledOnce();
});
