// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect,it,vi } from "vitest";
import { AgentInteractionPanel } from "./AgentInteractionPanel";
import type { AgentConversationController } from "../../hooks/use-agent-conversation";
import { workflowInteraction } from "../../lib/general-agent-contracts";
import { emptyGeneralAgentState, receiveGeneralEvent } from "../../lib/general-agent-state";

vi.mock("./GeneralComposer",()=>({GeneralComposer:({suggestion,execution}:{suggestion:string;execution?:{running:boolean;onStop?:()=>void}})=><><textarea defaultValue={suggestion}/>{execution?.running&&execution.onStop&&<button onClick={execution.onStop}>停止输入</button>}</>}));
const base={reviewReady:true,scope:"task",sessionId:"same",state:null,resources:[],runs:[],resourceLabels:{},connecting:false,error:null,ready:vi.fn(),controlReady:vi.fn(),sent:vi.fn()} as unknown as AgentConversationController;
it("keeps files in the conversation and failures visible without duplicate success or resource summaries",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host),open=vi.fn();
  const attachment={id:"original",revision:1,filename:"原书.txt",mimeType:"text/plain",byteLength:10,status:"ready" as const};
  const artifact={id:"report",revision:1,title:"拆书报告",kind:"report" as const};
  const state=receiveGeneralEvent(emptyGeneralAgentState("same"),{type:"message",sessionId:"same",runId:"run",eventId:"file",seq:1,createdAt:"2026-10-21T00:00:00Z",payload:{messageId:"source",role:"user",parts:[{type:"resource",ref:{kind:"attachment",id:"original",revision:1}}],final:true}});
  const conversation={...base,state,resources:[{sessionId:"same",kind:"attachment" as const,resource:attachment},{sessionId:"same",kind:"artifact" as const,resource:artifact}],
    runs:[{id:"run",status:"succeeded" as const,summary:"已完成",cancelRequested:false},{id:"failed",status:"failed" as const,summary:"模型连接中断，成果保留",cancelRequested:false}]};
  try{
    await act(async()=>root.render(<AgentInteractionPanel conversation={conversation} showRunHistory={false} showResourceList={false} onOpenResource={open}/>));
    expect(host.textContent).not.toContain("本轮处理结束");
    expect(host.textContent).not.toContain("文件与产物");
    expect(host.textContent).toContain("模型连接中断，成果保留");
    const files=[...host.querySelectorAll<HTMLButtonElement>("button")].filter(button=>/原书.txt|拆书报告/.test(button.textContent??""));
    expect(files).toHaveLength(2);
    await act(async()=>files[1]!.click());
    expect(open).toHaveBeenCalledWith(expect.objectContaining({kind:"artifact",resource:artifact}));
    await act(async()=>root.render(<AgentInteractionPanel conversation={{...conversation,runs:[...conversation.runs,{id:"recovered",status:"succeeded",summary:"续拆完成",cancelRequested:false}]}} showRunHistory={false} showResourceList={false} onOpenResource={open}/>));
    expect(host.textContent).not.toContain("模型连接中断，成果保留");
  }finally{await act(async()=>root.unmount());vi.unstubAllGlobals();}
});
it("keeps a single activity line outside scrolling history and preserves the input when progress changes",async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host),stop=vi.fn();document.body.append(host);
  const render=(running:boolean,message:string)=>act(async()=>root.render(<AgentInteractionPanel conversation={{...base,activity:{running,message,onStop:stop}}} composerOptions={{suggestion:"作者草稿"}} beforeMessages={<p>历史消息</p>}/>));
  try {
    await render(true,"正在读取来源");const input=host.querySelector('textarea');
    expect(host.querySelector('.agent-interaction-messages .execution-pulse')).toBeNull();
    await render(true,"正在生成内容 · 已输出 123 字符");
    expect(host.querySelectorAll('.execution-pulse')).toHaveLength(1);expect(host.querySelector('textarea')).toBe(input);expect(input!.value).toBe("作者草稿");
    await act(async () => host.querySelector<HTMLButtonElement>('.execution-pulse button')!.click());expect(stop).toHaveBeenCalledOnce();
    await render(false,"已暂停");expect(host.querySelector('.execution-pulse.is-running')).toBeNull();expect(host.querySelector('.execution-pulse button')).toBeNull();
  } finally { await act(async () => root.unmount());host.remove();vi.unstubAllGlobals(); }
});

it("renders the current business actions above the same input, including paused and review states",async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host),command=vi.fn();document.body.append(host);
  const render=(status:string)=>act(async()=>root.render(<AgentInteractionPanel conversation={{...base,interaction:{snapshot:workflowInteraction({kind:"book",id:"2"},{workflowId:"book-2",version:4,status,currentStepId:"chapter_plan"},"章节大纲"),busy:false,onAction:command}}} composerOptions={{suggestion:"保留草稿"}} beforeMessages={<p>历史</p>}/>));
  try {
    await render("paused");const input=host.querySelector<HTMLTextAreaElement>(".agent-interaction-input textarea");
    const resume=[...host.querySelectorAll("button")].find(button=>button.textContent==="继续生成")!;
    expect(resume).toBeTruthy();await act(async()=>resume.click());expect(command).toHaveBeenCalledWith("resume",undefined);
    await render("awaiting_review");
    expect(host.querySelector(".agent-interaction-input textarea")).toBe(input);expect(input!.value).toBe("保留草稿");
    const confirm=[...host.querySelectorAll("button")].find(button=>button.textContent==="通过，继续")!;
    expect(confirm).toBeTruthy();await act(async()=>confirm.click());expect(command).toHaveBeenLastCalledWith("confirm",undefined);
    expect(host.querySelectorAll(".execution-pulse")).toHaveLength(1);
  } finally { await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals(); }
});

it("uses the external run toggle while keeping only current review actions above the shared input",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host),command=vi.fn(),view=vi.fn();document.body.append(host);
  const render=(status:string)=>act(async()=>root.render(<AgentInteractionPanel executionControls="external" onView={view} conversation={{...base,reviewReady:false,
    interaction:{snapshot:workflowInteraction({kind:"book",id:"2"},{workflowId:"book-2",version:4,status,currentStepId:"chapter_plan"},"章节大纲",{cancellable:true}),busy:false,onAction:command}}} composerOptions={{suggestion:"保留草稿"}}/>));
  try{
    await render("paused");const input=host.querySelector('textarea');expect(host.querySelector('[aria-label="当前任务操作"]')).toBeNull();
    expect(host.textContent).not.toContain("取消后续生成");expect(host.textContent).not.toContain("查看正文");
    await render("awaiting_review");expect(host.querySelector('.agent-interaction-input textarea')).toBe(input);expect(input!.value).toBe("保留草稿");
    expect(host.textContent).toContain("通过，继续");expect(host.textContent).toContain("查看正文");expect(host.textContent).not.toContain("取消后续生成");
    await render("running");expect(host.querySelector('[aria-label="当前任务操作"]')).toBeNull();
  }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});

it("keeps pending business configuration controls external but preserves a real chat run abort",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);const host=document.createElement("div"),root=createRoot(host),stop=vi.fn();document.body.append(host);
  const render=(controlOwner:"business"|"conversation")=>act(async()=>root.render(<AgentInteractionPanel executionControls="external" conversation={{...base,
    activity:{running:true,message:"正在应用配置",onStop:stop,controlOwner},interaction:{snapshot:workflowInteraction({kind:"book",id:"2"},{workflowId:"wf",version:4,status:"paused",currentStepId:"source_analysis"},"来源分析"),busy:false,onAction:vi.fn()}}}/>));
  try{await render("business");const input=host.querySelector("textarea");expect(host.querySelector('.execution-pulse button')).toBeNull();expect(host.textContent).not.toContain("停止输入");
    await render("conversation");expect(host.querySelector("textarea")).toBe(input);expect(host.querySelector('.execution-pulse button')).toBeNull();
    await act(async()=>[...host.querySelectorAll('button')].find(x=>x.textContent==='停止输入')!.click());expect(stop).toHaveBeenCalledOnce();
  }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});

it("follows domain SSE changes in the same conversation area and leaves the reader's scroll position alone",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host);document.body.append(host);
  const render=(revision:number)=>act(async()=>root.render(<AgentInteractionPanel conversation={base} followOutputKey={revision} afterMessages={<p>后台进展{revision}</p>}/>));
  try{
    await render(1);
    const messages=host.querySelector<HTMLElement>(".agent-interaction-messages")!;
    let height=300;
    Object.defineProperty(messages,"scrollHeight",{get:()=>height});
    Object.defineProperty(messages,"clientHeight",{get:()=>100});
    await render(2);expect(messages.scrollTop).toBe(300);
    await act(async()=>{messages.scrollTop=20;messages.dispatchEvent(new Event("scroll",{bubbles:true}));});
    height=450;await render(3);expect(messages.scrollTop).toBe(20);
    await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="回到最新消息")!.click());
    expect(messages.scrollTop).toBe(450);
    height=600;await render(4);expect(messages.scrollTop).toBe(600);
  }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
