// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect,it,vi } from "vitest";
import { AgentInteractionPanel } from "./AgentInteractionPanel";
import { emptyGeneralAgentState,receiveGeneralEvent } from "../../lib/general-agent-state";
import { workflowInteraction,type PublicEvent } from "../../lib/general-agent-contracts";
import type { AgentConversationController } from "../../hooks/use-agent-conversation";
vi.mock("./GeneralComposer",()=>({GeneralComposer:({sessionId,onSent,question}:{sessionId:string;onSent:(id:string)=>void;question?:{question:string}})=><><textarea defaultValue="保留原草稿" aria-label="共享输入"/><button onClick={()=>onSent(sessionId)}>发送讨论</button>{question&&<span>{question.question}</span>}</>}));
it("owns the real timeline, composer, task actions and connection recovery in one canonical surface",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host),sent=vi.fn(),reconnect=vi.fn(),command=vi.fn();document.body.append(host);
  let state=emptyGeneralAgentState("same-session");
  state=receiveGeneralEvent(state,{type:"message",payload:{messageId:"reply",role:"assistant",parts:[{type:"text",text:"原会话内容"}],final:true},sessionId:"same-session",runId:"run",eventId:"e",seq:1,createdAt:"2026-10-15T00:00:00Z"} as PublicEvent);
  const conversation={reviewReady:true,scope:"book:2",sessionId:"same-session",state,resources:[],runs:[],resourceLabels:{},connecting:false,ready:vi.fn(),sent,reconnect,
    activity:{running:false,message:"已暂停 · 来源分析"},interaction:{snapshot:workflowInteraction({kind:"book",id:"2"},{workflowId:"book-2",version:3,status:"paused",currentStepId:"source_analysis"},"来源分析"),onAction:command},error:null} as unknown as AgentConversationController;
  const render=(error:string|null)=>act(async()=>root.render(<AgentInteractionPanel conversation={{...conversation,error}} sender={()=>({name:"编剧助手"})}/>));
  try {
    await render(null);const input=host.querySelector('textarea');expect(host.textContent).toContain("原会话内容");expect(host.textContent).toContain("编剧助手");
    await act(async()=>[...host.querySelectorAll('button')].find(button=>button.textContent==="继续生成")!.click());expect(command).toHaveBeenCalledWith("resume",undefined);
    await act(async()=>[...host.querySelectorAll('button')].find(button=>button.textContent==="发送讨论")!.click());expect(sent).toHaveBeenCalledWith("same-session");
    await render("连接中断，内容仍保留");expect(host.querySelector('textarea')).toBe(input);expect((input as HTMLTextAreaElement).value).toBe("保留原草稿");
    await act(async()=>[...host.querySelectorAll('button')].find(button=>button.textContent==="重新连接")!.click());expect(reconnect).toHaveBeenCalledOnce();expect(host.textContent).toContain("原会话内容");
  }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
