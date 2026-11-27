// @vitest-environment jsdom
import {act} from "react";
import {createRoot} from "react-dom/client";
import {MemoryRouter} from "react-router-dom";
import {beforeEach,expect,it,vi} from "vitest";
import {CopilotPanel} from "../CopilotPanel";
import {workflowInteraction} from "../../lib/general-agent-contracts";
import {AgentInteractionPanel} from "./AgentInteractionPanel";
import {useAgentConversation} from "../../hooks/use-agent-conversation";
import {createGeneralSession,sendGeneralMessage,uploadGeneralAttachment,executeAgentInteraction} from "../../lib/general-agent-api";
const fixture=vi.hoisted(()=>({model:{id:"model",service:"service",name:"原模型",serviceLabel:"原服务"},review:null as ReturnType<typeof import("../../lib/general-agent-contracts").workflowInteraction>|null}));
vi.mock("../../lib/auth-storage",()=>({readAuth:()=>({userId:"owner",token:"token"}),AUTH_CHANGED_EVENT:"auth"}));
vi.mock("../../hooks/use-composer-data",()=>({useComposerData:()=>({models:[fixture.model],selected:fixture.model,skills:[],agents:[],templates:[],genres:[],loadDirectory:vi.fn(),selectModel:vi.fn(),loadModels:vi.fn()})}));
vi.mock("../../lib/api",async original=>({...await original<object>(),fetchRequestModel:async()=>fixture.model}));
vi.mock("../../hooks/use-composer-personas",()=>({useComposerPersonas:()=>({items:[],loading:false,error:null})}));
vi.mock("../../hooks/use-composer-teams",()=>({useComposerTeams:()=>({teams:[],agentCards:[],setTeam:vi.fn(),setAgentCards:vi.fn()})}));
vi.mock("../../lib/general-agent-api",async original=>({...await original<object>(),createGeneralSession:vi.fn(),sendGeneralMessage:vi.fn(),uploadGeneralAttachment:vi.fn(),fetchGeneralSkills:async()=>[],fetchGeneralAttachments:async()=>[],openAgentInteraction:async()=>({sessionId:"book-original"}),fetchAgentInteraction:async()=>fixture.review,executeAgentInteraction:vi.fn(),
 fetchGeneralSnapshot:async(id:string)=>({sessionId:id,sessionKind:"general",cursor:0,messages:[],runs:[],events:[],attachments:[],artifacts:[]}),
 readGeneralEvents:async(_s:string,_c:number,_e:unknown,signal:AbortSignal)=>new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}))}));
beforeEach(()=>{localStorage.clear();vi.clearAllMocks();vi.mocked(uploadGeneralAttachment).mockReset();vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);});
for(const withFile of [false,true])it(`keeps the one real controller/draft/input alive while creating its first session${withFile ? " and uploading its first file" : ""}`,async()=>{
 let opened!:(value:{sessionId:string})=>void,uploaded!:(value:Awaited<ReturnType<typeof uploadGeneralAttachment>>)=>void,accepted!:(value:Awaited<ReturnType<typeof sendGeneralMessage>>)=>void;
 vi.mocked(createGeneralSession).mockImplementationOnce(()=>new Promise(resolve=>{opened=resolve;}));
 vi.mocked(uploadGeneralAttachment).mockImplementationOnce(()=>new Promise(resolve=>{uploaded=resolve;}));
 vi.mocked(sendGeneralMessage).mockImplementationOnce(()=>new Promise(resolve=>{accepted=resolve;}));
 const host=document.createElement("div"),root=createRoot(host),sent=vi.fn();document.body.append(host);
 function Harness(){const conversation=useAgentConversation({session:{kind:"session",sessionId:null},onSent:sent});return <AgentInteractionPanel conversation={conversation}/>;}
 try{
  await act(async()=>root.render(<MemoryRouter><Harness/></MemoryRouter>));const input=host.querySelector<HTMLTextAreaElement>('.agent-interaction-input textarea')!;
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(input,"保留首条原草稿");input.dispatchEvent(new Event("input",{bubbles:true}));});
  if(withFile){const picker=host.querySelector<HTMLInputElement>('input[type=file]')!;Object.defineProperty(picker,"files",{value:[new File(["原稿"],"原稿.txt",{type:"text/plain"})]});await act(async()=>picker.dispatchEvent(new Event("change",{bubbles:true})));}
  await act(async()=>host.querySelector<HTMLButtonElement>('.ga-send')!.click());
  await act(async()=>opened({sessionId:"first-original-session"}));
  expect(host.querySelector('.agent-interaction-input textarea')).toBe(input);expect(input.value).toBe("保留首条原草稿");expect(vi.mocked(createGeneralSession).mock.calls[0]![1]!.aborted).toBe(false);
  if(withFile){expect(uploadGeneralAttachment).toHaveBeenCalledOnce();await act(async()=>uploaded({id:"original-file",revision:2,filename:"原稿.txt",mimeType:"text/plain",byteLength:6,status:"ready"}));}
  expect(sendGeneralMessage).toHaveBeenCalledOnce();expect(vi.mocked(sendGeneralMessage).mock.calls[0]![0]).toMatchObject({sessionId:"first-original-session",parts:expect.arrayContaining([{type:"text",text:"保留首条原草稿"}])});
  expect(vi.mocked(sendGeneralMessage).mock.calls[0]![1]!.aborted).toBe(false);
  await act(async()=>accepted({messageId:"accepted",runId:"actual-run",status:"queued"}));expect(sent).toHaveBeenCalledWith("first-original-session");expect(host.querySelector('.agent-interaction-input textarea')).toBe(input);expect(input.value).toBe("");
 }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});

it("submits the current-step rewrite once through the real Copilot/controller/draft path without its outer draft lock blocking the review command",async()=>{
 const binding={kind:"book" as const,id:"book"};fixture.review=workflowInteraction(binding,{workflowId:"workflow",version:7,status:"awaiting_review",currentStepId:"outline"},"大纲");
 let finish!:(value:NonNullable<typeof fixture.review>)=>void;vi.mocked(executeAgentInteraction).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
 const host=document.createElement("div"),root=createRoot(host);document.body.append(host);let current!:ReturnType<typeof useAgentConversation>;
 function Harness(){current=useAgentConversation({session:{kind:"binding",binding},reviewTarget:fixture.review!.target});return <CopilotPanel conversation={current} author="执笔师" hint="" quickActions={[]} onRewrite={text=>current.action("reject",text)}/>;}
 try{
  await act(async()=>root.render(<MemoryRouter><Harness/></MemoryRouter>));const input=host.querySelector<HTMLTextAreaElement>('.agent-interaction-input textarea')!;
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(input,"保留章节，修改对白");input.dispatchEvent(new Event("input",{bubbles:true}));});
  const rewrite=[...host.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent === "按输入框要求重写本步")!;
  await act(async()=>{rewrite.click();rewrite.click();});expect(executeAgentInteraction).toHaveBeenCalledOnce();expect(vi.mocked(executeAgentInteraction).mock.calls[0]![0]).toMatchObject({kind:"reject",feedback:"保留章节，修改对白",target:fixture.review!.target});
  expect(input.value).toBe("保留章节，修改对白");expect(input.readOnly || input.disabled).toBe(true);
  await act(async()=>finish({...fixture.review!,status:"running",running:true,actions:[{kind:"pause",label:"暂停"}]}));
  expect(input.value).toBe("");expect(host.querySelector('.agent-interaction-input textarea')).toBe(input);
 }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
