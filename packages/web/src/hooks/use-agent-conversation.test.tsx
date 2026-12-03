// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAgentConversation } from "./use-agent-conversation";
import { emptyGeneralAgentState, receiveGeneralEvent } from "../lib/general-agent-state";
import { workflowInteraction, type PublicEvent } from "../lib/general-agent-contracts";
import { executeAgentInteraction, fetchAgentInteraction, openAgentInteraction, openDeconstructionConversation } from "../lib/general-agent-api";
import {ApiError} from "../lib/api";
import { readModelChoice, writeModelChoice, writeThinkingChoice } from "../lib/model-choice";

const fixture = vi.hoisted(() => ({ state: null as ReturnType<typeof emptyGeneralAgentState> | null, refresh: vi.fn(), cancel: vi.fn(), reconnect: vi.fn() }));
vi.mock("./use-general-agent", () => ({ useGeneralAgent: () => ({ state:fixture.state,connection:"connected",error:null,refresh:fixture.refresh,cancel:fixture.cancel,reconnect:fixture.reconnect }) }));
vi.mock("../lib/general-agent-api", () => ({ openAgentInteraction:vi.fn(),openDeconstructionConversation:vi.fn(),fetchAgentInteraction:vi.fn(),executeAgentInteraction:vi.fn() }));
vi.mock("../lib/api", () => ({ fetchRequestModel:async()=>readModelChoice() ?? {service:"chosen",id:"chosen-model"}, ApiError:class extends Error {status:number;code?:string;constructor(status:number,message:string,code?:string){super(message);this.status=status;this.code=code;}} }));
let current!:ReturnType<typeof useAgentConversation>,host:HTMLDivElement,root:ReturnType<typeof createRoot>;
const binding={kind:"book" as const,id:"2"};
const snapshot=()=>workflowInteraction(binding,{workflowId:"book-2",version:7,status:"paused",currentStepId:"source_analysis-3"},"来源分析");
const progress=vi.fn();
function View({revision=1,preferred="original",project="2"}:{revision?:number;preferred?:string;project?:string}) {
  current=useAgentConversation({session:{kind:"binding",binding:{...binding,id:project},preferredSessionId:preferred},interactionKey:revision,onProgress:progress});
  return <output>{current.sessionId}:{current.activity?.message}</output>;
}
beforeEach(()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);vi.clearAllMocks();fixture.state=emptyGeneralAgentState("persisted");
  fixture.refresh.mockResolvedValue(undefined);fixture.cancel.mockResolvedValue(undefined);
  vi.mocked(openAgentInteraction).mockResolvedValue({sessionId:"persisted"});vi.mocked(fetchAgentInteraction).mockResolvedValue(snapshot());
  host=document.createElement("div");document.body.append(host);root=createRoot(host);
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();writeThinkingChoice(null);writeModelChoice(null);vi.unstubAllGlobals();});
const render=(revision=1)=>act(async()=>root.render(<View revision={revision}/>));
it.each([true,false])("passes the visible thinking=%s into a workflow recovery command",async thinking=>{
 writeThinkingChoice(thinking);await render();vi.mocked(executeAgentInteraction).mockResolvedValue(snapshot());
 await act(async()=>current.action("resume"));
 expect(vi.mocked(executeAgentInteraction).mock.calls[0]?.[0]).toMatchObject({thinking});
});
function event(type:"status"|"message",payload:unknown){const seq=fixture.state!.cursor+1;fixture.state=receiveGeneralEvent(fixture.state!,{type,payload,seq,eventId:`event-${seq}`,sessionId:"persisted",runId:"run",createdAt:"2026-10-15T00:00:00Z"} as PublicEvent);}
it("opens the server-owned conversation with its preferred session and never starts or confirms a workflow on mount",async()=>{
  await render();expect(openAgentInteraction).toHaveBeenCalledWith(binding,"original",expect.any(AbortSignal));expect(current.sessionId).toBe("persisted");
  expect(current.interaction?.snapshot.target).toEqual({workflowId:"book-2",version:7,stepId:"source_analysis-3"});expect(executeAgentInteraction).not.toHaveBeenCalled();
});
it("refreshes business state for real transitions and parent revisions without reloading it for streaming text",async()=>{
  await render();event("status",{status:"running",summary:"正在调度"});await render();
  const requests=vi.mocked(fetchAgentInteraction).mock.calls.length,notifications=progress.mock.calls.length;
  event("message",{messageId:"reply",role:"assistant",parts:[{type:"text",text:"逐字输出"}],final:false});await render();
  expect(fetchAgentInteraction).toHaveBeenCalledTimes(requests);expect(progress).toHaveBeenCalledTimes(notifications);
  await render(2);expect(fetchAgentInteraction).toHaveBeenCalledTimes(requests+1);
});
it("retries an uncertain action with the original request, target and model, retaining the current conversation",async()=>{
  writeThinkingChoice(false);
  await render();vi.mocked(executeAgentInteraction).mockRejectedValueOnce(new TypeError("断网"));
  await act(async()=>current.action("resume"));const first=vi.mocked(executeAgentInteraction).mock.calls[0]![0];
  expect(first).toMatchObject({binding,kind:"resume",target:snapshot().target,thinking:false});expect(first.model).toBeUndefined();
  writeThinkingChoice(true);
  vi.mocked(executeAgentInteraction).mockResolvedValueOnce({...snapshot(),status:"queued",running:true,actions:[{kind:"pause",label:"暂停"}]});
  await act(async()=>current.action("resume"));expect(vi.mocked(executeAgentInteraction).mock.calls[1]![0]).toEqual(first);expect(current.sessionId).toBe("persisted");
});
it("does not expose invented workflow actions when the authoritative snapshot cannot be read",async()=>{
  vi.mocked(fetchAgentInteraction).mockRejectedValueOnce(new Error("工作流暂不可读取"));await render();
  expect(current.interaction).toBeUndefined();expect(current.error).toContain("工作流暂不可读取");expect(executeAgentInteraction).not.toHaveBeenCalled();
});
it("reconnects the original conversation after initialization reaches a readable review without submitting a command",async()=>{
  const initializing=new ApiError(409,"创作初始化仍在执行","CREATION_INITIALIZING");
  vi.mocked(openAgentInteraction).mockRejectedValueOnce(initializing);
  vi.mocked(fetchAgentInteraction).mockRejectedValueOnce(initializing);
  await render();expect(current.sessionId).toBeNull();expect(current.error).toContain("初始化");
  const waiting=workflowInteraction(binding,{workflowId:"original-loop",version:12,status:"awaiting_review",currentStepId:"worldview"},"世界观生成");
  vi.mocked(fetchAgentInteraction).mockResolvedValue(waiting);
  await render(12);
  expect(current.sessionId).toBe("persisted");expect(current.error).toBeNull();
  expect(current.interaction?.snapshot).toEqual(waiting);
  expect(openAgentInteraction).toHaveBeenCalledTimes(2);expect(executeAgentInteraction).not.toHaveBeenCalled();
});
it("does not reopen a session when an unrelated browser preference changes",async()=>{
  await render();await act(async()=>window.dispatchEvent(new StorageEvent("storage",{key:"skoob.composer.thinking.owner",newValue:"on"})));
  expect(openAgentInteraction).toHaveBeenCalledTimes(1);expect(current.sessionId).toBe("persisted");
});
it("keeps the original source conversation model and existing references through the shared controller",async()=>{
  const original={sessionId:"original-session",filename:"上传原件.txt",encoding:"gb18030",ref:{kind:"attachment" as const,id:"source-upload",revision:3}};
  vi.mocked(openDeconstructionConversation).mockResolvedValueOnce({sessionId:"persisted",model:{service:"source-service",model:"source-model"},original});
  function Source(){current=useAgentConversation({session:{kind:"source",sourceId:"original-source"}});return null;}
  await act(async()=>root.render(<Source/>));
  expect(current.selection).toMatchObject({model:{service:"source-service",model:"source-model"},officialPersonaId:"tianwang",capabilityRefs:[{kind:"source",id:"original-source"}]});
  expect(current.original).toEqual(original);
  expect(executeAgentInteraction).not.toHaveBeenCalled();
});
it("locks execution controls while a command is pending without inventing its accepted workflow state",async()=>{
  await render();let complete!:(value:ReturnType<typeof snapshot>)=>void;
  vi.mocked(executeAgentInteraction).mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}));
  let operation!:Promise<boolean>;await act(async()=>{operation=current.action("resume");await Promise.resolve();});
  expect(current.activity?.running).toBe(true);expect(current.interaction?.busy).toBe(true);expect(current.interaction?.snapshot.status).toBe("paused");
  await act(async()=>{complete(snapshot());await operation;});expect(current.interaction?.busy).toBe(false);
});
it("ignores an obsolete project connection result after the resource changes",async()=>{
  let complete!:(value:{sessionId:string})=>void;vi.mocked(openAgentInteraction).mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}));
  await render();vi.mocked(openAgentInteraction).mockResolvedValueOnce({sessionId:"new-project"});
  await act(async()=>root.render(<View project="3"/>));expect(current.sessionId).toBe("new-project");
  await act(async()=>complete({sessionId:"obsolete"}));expect(current.sessionId).toBe("new-project");
});
it("keeps an explicit pending configuration operation locked while the workflow is paused and restores its exact stop action",async()=>{
 const stop=vi.fn();
 function Configuration({pending}:{pending:boolean}){current=useAgentConversation({session:{kind:"binding",binding},operationActivity:{running:pending,message:"正在应用创作配置",onStop:stop}});return null;}
 await act(async()=>root.render(<Configuration pending={true}/>));
 expect(current.interaction?.snapshot.status).toBe("paused");expect(current.activity?.running).toBe(true);expect(current.activity?.message).toBe("正在应用创作配置");current.activity?.onStop?.();expect(stop).toHaveBeenCalledOnce();
 await act(async()=>root.render(<Configuration pending={false}/>));expect(current.activity?.running).toBe(false);expect(current.activity?.message).toContain("暂停");
});

it("requires the displayed review target for confirm/reject while task resume remains available",async()=>{
 const waiting=workflowInteraction(binding,{workflowId:"book-2",version:8,status:"awaiting_review",currentStepId:"chapter_plan"},"章节大纲");vi.mocked(fetchAgentInteraction).mockResolvedValue(waiting);
 function Review({version}:{version:number|null}){current=useAgentConversation({session:{kind:"binding",binding},reviewTarget:version === null ? null : {...waiting.target!,version}});return null;}
 await act(async()=>root.render(<Review version={7}/>));expect(current.reviewReady).toBe(false);await act(async()=>current.action("confirm"));expect(executeAgentInteraction).not.toHaveBeenCalled();
 await act(async()=>root.render(<Review version={null}/>));await act(async()=>current.action("reject","修改"));expect(executeAgentInteraction).not.toHaveBeenCalled();
 await act(async()=>root.render(<Review version={8}/>));expect(current.reviewReady).toBe(true);vi.mocked(executeAgentInteraction).mockResolvedValue(waiting);await act(async()=>current.action("confirm"));expect(executeAgentInteraction).toHaveBeenCalledOnce();
});
it("preserves a book's model on ordinary resume and carries the explicit model only for a selected retry",async()=>{
 const book={kind:"book" as const,id:"book"};
 const paused=workflowInteraction(book,{workflowId:"original-loop",version:4,status:"paused",currentStepId:"chapter_write-3"},"第三章");
 const failed=workflowInteraction(book,{workflowId:"original-loop",version:5,status:"failed",currentStepId:"chapter_write-3"},"第三章");
 vi.mocked(fetchAgentInteraction).mockResolvedValue(paused);
 function Book(){current=useAgentConversation({session:{kind:"binding",binding:book}});return null;}
 await act(async()=>root.render(<Book/>));vi.mocked(executeAgentInteraction).mockResolvedValueOnce(failed);
 await act(async()=>current.action("resume"));
 expect(vi.mocked(executeAgentInteraction).mock.calls[0]?.[0].model).toBeUndefined();
 vi.mocked(executeAgentInteraction).mockResolvedValueOnce(failed);
 await act(async()=>current.action("retry",undefined,{service:"selected-gateway",model:"new-model"}));
 expect(vi.mocked(executeAgentInteraction).mock.calls[1]?.[0]).toMatchObject({binding:book,kind:"retry",model:{service:"selected-gateway",model:"new-model"},target:{workflowId:"original-loop",stepId:"chapter_write-3",version:5}});
});
const retryBook = { kind: "book" as const, id: "book" };
function RetryBook({ revision }: { revision: number }) {
  current = useAgentConversation({ session: { kind: "binding", binding: retryBook }, interactionKey: revision });
  return <output>{current.error ?? current.interaction?.snapshot.status}</output>;
}
const renderRetryBook = (revision: number) => act(async () => root.render(<RetryBook revision={revision} />));

it("reconciles a lost retry response when the same workflow advances", async () => {
  const workflow = { workflowId: "original-loop", version: 4, currentStepId: "chapter_write-3" };
  vi.mocked(fetchAgentInteraction).mockResolvedValue(workflowInteraction(retryBook, { ...workflow, status: "failed" }, "第三章"));
  await renderRetryBook(1);
  vi.mocked(executeAgentInteraction).mockRejectedValueOnce(new ApiError(503, "服务暂时不可用"));
  await act(async () => current.action("retry"));
  expect(host.textContent).toBe("服务暂时不可用");
  vi.mocked(fetchAgentInteraction).mockResolvedValue(workflowInteraction(retryBook, { ...workflow, version: 5, status: "running" }, "第三章"));
  await renderRetryBook(2);
  expect(host.textContent).toBe("running");
  expect(executeAgentInteraction).toHaveBeenCalledTimes(1);
});

it("keeps the persisted progress when its snapshot arrives before the retry transport error", async () => {
  const original = { workflowId: "loop", version: 3, currentStepId: "chapter" };
  vi.mocked(fetchAgentInteraction).mockResolvedValue(workflowInteraction(retryBook, { ...original, status: "failed" }, "正文"));
  await renderRetryBook(1);
  let loseResponse!: (reason: Error) => void;
  vi.mocked(executeAgentInteraction).mockImplementationOnce(() => new Promise((_, reject) => { loseResponse = reject; }));
  let pending!: Promise<boolean>;
  await act(async () => { pending = current.action("retry"); });
  vi.mocked(fetchAgentInteraction).mockResolvedValue(workflowInteraction(retryBook, { ...original, status: "running", version: 4 }, "正文"));
  await renderRetryBook(2);
  await act(async () => { loseResponse(new TypeError("连接中断")); await pending; });
  expect(current.error).toBeNull();
  expect(current.interaction?.snapshot.status).toBe("running");
  expect(executeAgentInteraction).toHaveBeenCalledTimes(1);
});

it("retains a separate conversation read error when an uncertain book command is superseded", async () => {
  const target = { workflowId: "loop", version: 1, currentStepId: "chapter" };
  vi.mocked(fetchAgentInteraction).mockResolvedValue(workflowInteraction(retryBook, { ...target, status: "failed" }, "正文"));
  await renderRetryBook(1);
  vi.mocked(executeAgentInteraction).mockRejectedValueOnce(new TypeError("连接中断"));
  await act(async () => current.action("retry"));
  fixture.refresh.mockRejectedValueOnce(new ApiError(403, "会话访问被拒绝"));
  await act(async () => current.refresh());
  vi.mocked(fetchAgentInteraction).mockResolvedValue(workflowInteraction(retryBook, { ...target, version: 2, status: "running" }, "正文"));
  await renderRetryBook(2);
  expect(current.error).toBe("会话访问被拒绝");
  expect(executeAgentInteraction).toHaveBeenCalledTimes(1);
});

it.each([
  { http: 409, status: "running", workflowId: "loop", version: 2 },
  { http: 503, status: "running", workflowId: "another-loop", version: 2 },
  { http: 503, status: "failed", workflowId: "loop", version: 2 },
])("keeps the retry error for HTTP $http and a later $status snapshot of $workflowId", async ({ http, status, workflowId, version }) => {
  const target = { workflowId: "loop", version: 1, currentStepId: "chapter" };
  vi.mocked(fetchAgentInteraction).mockResolvedValue(workflowInteraction(retryBook, { ...target, status: "failed" }, "正文"));
  await renderRetryBook(1);
  vi.mocked(executeAgentInteraction).mockRejectedValueOnce(new ApiError(http, "原请求失败"));
  await act(async () => current.action("retry"));
  vi.mocked(fetchAgentInteraction).mockResolvedValue(workflowInteraction(retryBook, { ...target, workflowId, version, status }, "正文"));
  await renderRetryBook(2);
  expect(current.error).toBe("原请求失败");
  expect(executeAgentInteraction).toHaveBeenCalledTimes(1);
});

it("rechecks an uncertain book retry before submitting the newly selected model",async()=>{
 const book={kind:"book" as const,id:"book"},failed=workflowInteraction(book,{workflowId:"original-loop",version:4,status:"failed",currentStepId:"chapter_write-3"},"第三章");
 vi.mocked(fetchAgentInteraction).mockResolvedValue(failed);
 function Book(){current=useAgentConversation({session:{kind:"binding",binding:book}});return null;}
 await act(async()=>root.render(<Book/>));
 vi.mocked(executeAgentInteraction).mockRejectedValueOnce(new ApiError(400,"所选模型已下线"));
 await act(async()=>current.action("retry",undefined,{service:"chosen",model:"A"}));
 vi.mocked(executeAgentInteraction).mockRejectedValueOnce(new TypeError("网络结果未知"));
 await act(async()=>current.action("retry",undefined,{service:"chosen",model:"B"}));
 const first=vi.mocked(executeAgentInteraction).mock.calls[0]![0],second=vi.mocked(executeAgentInteraction).mock.calls[1]![0];
 expect(second.model?.model).toBe("B");expect(second.requestId).not.toBe(first.requestId);
 vi.mocked(executeAgentInteraction).mockResolvedValueOnce(failed);
 await act(async()=>current.action("retry",undefined,{service:"chosen",model:"C"}));
 const third=vi.mocked(executeAgentInteraction).mock.calls[2]![0];
 expect(third.model?.model).toBe("C");expect(third.requestId).not.toBe(second.requestId);
 vi.mocked(executeAgentInteraction).mockRejectedValueOnce(new TypeError("回执丢失"));
 await act(async()=>current.action("retry",undefined,{service:"chosen",model:"C"}));
 const uncertain=vi.mocked(executeAgentInteraction).mock.calls[3]![0];
 vi.mocked(executeAgentInteraction).mockRejectedValueOnce(new TypeError("回执丢失"));
 await act(async()=>current.action("retry",undefined,{service:"chosen",model:"C"}));
 expect(vi.mocked(executeAgentInteraction).mock.calls[4]![0]).toEqual(uncertain);
 vi.mocked(fetchAgentInteraction).mockResolvedValueOnce({...failed,target:{...failed.target!,version:5}});
 await act(async()=>current.action("retry",undefined,{service:"chosen",model:"D"}));
 expect(executeAgentInteraction).toHaveBeenCalledTimes(5);
});
it("submits the newly selected window model when retrying a book action with modelSelection='current'",async()=>{
 const book={kind:"book" as const,id:"book"};
 const rawFailed=workflowInteraction(book,{workflowId:"original-loop",version:4,status:"failed",currentStepId:"chapter_write-3"},"第三章");
 const failed={...rawFailed,actions:rawFailed.actions.map(action=>({...action,modelSelection:"current" as const}))};
 vi.mocked(fetchAgentInteraction).mockResolvedValue(failed);
 function Book(){current=useAgentConversation({session:{kind:"binding",binding:book}});return null;}
 await act(async()=>root.render(<Book/>));
 writeModelChoice({service:"gaotk",serviceLabel:"中转站",id:"gemini-3.8-flash",name:"gemini-3.8-flash"});
 vi.mocked(executeAgentInteraction).mockRejectedValueOnce(new TypeError("网络结果未知"));
 await act(async()=>current.action("retry"));
 expect(vi.mocked(executeAgentInteraction).mock.calls[0]?.[0].model).toEqual({service:"gaotk",model:"gemini-3.8-flash"});
 writeModelChoice({service:"gaotk",serviceLabel:"中转站",id:"deepseek-v4.1-flash",name:"deepseek-v4.1-flash"});
 vi.mocked(executeAgentInteraction).mockResolvedValueOnce(failed);
 await act(async()=>current.action("retry"));
 expect(vi.mocked(executeAgentInteraction).mock.calls[1]?.[0].model).toEqual({service:"gaotk",model:"deepseek-v4.1-flash"});
});
it("uses the current model only when the domain action declares that policy",async()=>{
 vi.mocked(fetchAgentInteraction).mockResolvedValue({...snapshot(),actions:[{kind:"resume",label:"继续生成",modelSelection:"current"}]});
 await render();vi.mocked(executeAgentInteraction).mockResolvedValue(snapshot());
 await act(async()=>current.action("resume"));
 expect(vi.mocked(executeAgentInteraction).mock.calls[0]?.[0].model).toEqual({service:"chosen",model:"chosen-model"});
});

it("distinguishes restored history from a live transition so consumers can reuse saved data",async()=>{
  event("status",{status:"succeeded"});await render();
  expect(progress).toHaveBeenCalledExactlyOnceWith("restored");
  event("status",{status:"running"});await render();
  expect(progress).toHaveBeenLastCalledWith("changed");
  await render();expect(progress).toHaveBeenCalledTimes(2);
});
