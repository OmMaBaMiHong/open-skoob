// @vitest-environment jsdom
import {act} from "react";
import {createRoot} from "react-dom/client";
import {beforeEach,expect,it,vi} from "vitest";
import {GeneralAgentMessages} from "./GeneralAgentMessages";
import {emptyGeneralAgentState,receiveGeneralEvent} from "../../lib/general-agent-state";
import type {PublicEvent} from "../../lib/general-agent-contracts";
import {fetchGeneralToolReceipt} from "../../lib/general-agent-api";
vi.mock("../../lib/general-agent-api",()=>({fetchGeneralToolReceipt:vi.fn()}));
beforeEach(() => vi.mocked(fetchGeneralToolReceipt).mockReset());

it("inserts a real external operation by its start time without reordering General items or moving it on updates", async () => {
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);const host=document.createElement("div"),root=createRoot(host);document.body.append(host);
 let state=emptyGeneralAgentState("session");
 const events = [
  {type:"message",runId:"first",payload:{messageId:"before",role:"user",parts:[{type:"text",text:"前面的请求"}]},createdAt:"2026-10-21T00:00:01Z"},
  {type:"tool",runId:"first",payload:{callId:"old",name:"deconstruction",label:"旧失败工具",status:"failed"},createdAt:"2026-10-21T00:00:02Z"},
  {type:"message",runId:"later",payload:{messageId:"after",role:"assistant",parts:[{type:"text",text:"后来的正常回复"}]},createdAt:"2026-10-21T00:00:04Z"},
 ];
 events.forEach((value,index)=>{state=receiveGeneralEvent(state,{...value,eventId:`e${index}`,sessionId:"session",seq:index+1} as PublicEvent);});
 const render=(text:string)=>act(async()=>root.render(<GeneralAgentMessages state={state} sender={()=>undefined} timelineItems={[{id:"cost-new",createdAt:"2026-10-21T00:00:03Z",content:<p>{text}</p>}]}/>));
 try {
  await render("本次REST正在读取");const text=host.textContent!;
  expect(text.indexOf("前面的请求")).toBeLessThan(text.indexOf("旧失败工具"));
  expect(text.indexOf("旧失败工具")).toBeLessThan(text.indexOf("本次REST正在读取"));
  expect(text.indexOf("本次REST正在读取")).toBeLessThan(text.indexOf("后来的正常回复"));
  await render("本次REST正在保存");expect(host.textContent!.indexOf("本次REST正在保存")).toBeLessThan(host.textContent!.indexOf("后来的正常回复"));
  expect(host.textContent).toContain("旧失败工具 · 失败");
 } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});

it("shows an optional live tool summary without fetching or replacing the original receipt",async()=>{
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);const host=document.createElement("div"),root=createRoot(host);document.body.append(host);
 const state=emptyGeneralAgentState("session");state.tools.call={runId:"run",callId:"call",name:"deconstruction",label:"拆书",summary:"真实派发回执",status:"executing",order:1};
 vi.mocked(fetchGeneralToolReceipt).mockReset().mockResolvedValue({callId:"call",name:"deconstruction",status:"succeeded",receipt:{content:[{type:"text",text:"完整原始回执"}]}});
 try {
  await act(async()=>root.render(<GeneralAgentMessages state={state} sender={()=>undefined} toolContent={{summary:tool=>tool.runId==="run"&&tool.callId==="call"?<span>当前操作单行</span>:undefined}}/>));
  const detail=host.querySelector('details')!;expect(detail.querySelector('summary')?.textContent).toBe("当前操作单行");
  expect(fetchGeneralToolReceipt).not.toHaveBeenCalled();
  await act(async()=>{detail.open=true;detail.dispatchEvent(new Event("toggle"));});
  expect(host.textContent).toContain("完整原始回执");expect(fetchGeneralToolReceipt).toHaveBeenCalledWith("session","run","call",expect.any(AbortSignal));
 } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
it("keeps the original speaker identities and only reads full tool results when expanded, with a recoverable failure",async()=>{
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);const host=document.createElement("div"),root=createRoot(host);document.body.append(host);
 let state=emptyGeneralAgentState("session"),seq=0;
 const add=(type:string,payload:unknown)=>{seq++;state=receiveGeneralEvent(state,{type,payload,sessionId:"session",runId:"run",eventId:`e${seq}`,seq,createdAt:"2026-10-15T00:00:00Z"} as PublicEvent);};
 add("message",{messageId:"coauthor",role:"user",parts:[{type:"text",text:"共同作者的意见"}],sender:{id:"other-author",name:"共同作者"}});
 add("message",{messageId:"speaker",role:"assistant",parts:[{type:"text",text:"原画像建议"}],sender:{id:"world_builder",name:"世界观架构师"}});
 add("tool",{callId:"call",name:"read_source",label:"读取母本",status:"succeeded",summary:"保留原工具摘要"});
 try{
  await act(async()=>root.render(<GeneralAgentMessages state={state} sender={()=>({name:"当前页面助手"})}/>));
  expect(host.textContent).toContain("共同作者");expect(host.textContent).toContain("世界观架构师");expect(host.textContent).not.toContain("当前页面助手");expect(fetchGeneralToolReceipt).not.toHaveBeenCalled();
  vi.mocked(fetchGeneralToolReceipt).mockRejectedValueOnce(new Error("全文暂不可读"));
  const detail=host.querySelector('details')!;await act(async()=>{detail.open=true;detail.dispatchEvent(new Event("toggle"));});
  expect(fetchGeneralToolReceipt).toHaveBeenCalledWith("session","run","call",expect.any(AbortSignal));expect(host.textContent).toContain("全文暂不可读");expect(host.textContent).toContain("保留原工具摘要");
  vi.mocked(fetchGeneralToolReceipt).mockResolvedValueOnce({callId:"call",name:"read_source",status:"succeeded",receipt:{content:[{type:"text",text:"真实完整回执"}]}});
  await act(async()=>[...host.querySelectorAll('button')].find(button=>button.textContent==="重新读取回执")!.click());expect(host.textContent).toContain("真实完整回执");
 }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});

it("renders original theatre system, whisper, round, time and profile actions through the shared message row", async () => {
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);const host=document.createElement("div"),root=createRoot(host);document.body.append(host);const open=vi.fn();
 let state=emptyGeneralAgentState("theatre"),seq=0;
 const add=(payload:unknown)=>{seq++;state=receiveGeneralEvent(state,{type:"message",payload,sessionId:"theatre",runId:"round",eventId:`e${seq}`,seq,createdAt:"2026-10-15T00:00:00Z"} as PublicEvent);};
 add({messageId:"system",role:"assistant",parts:[{type:"text",text:"导演注入已送达"}],presentation:{kind:"system",action:"director_event",round:2,timestamp:1000}});
 add({messageId:"whisper",role:"assistant",parts:[{type:"text",text:"这是保留的角色耳语"}],sender:{id:"actor-original",name:"原角色"},presentation:{kind:"agent",action:"send_dm",round:3,timestamp:Date.parse("2026-10-15T04:35:00Z")}});
 try {
  await act(async()=>root.render(<GeneralAgentMessages state={state} sender={()=>undefined} onOpenProfile={open}/>));
  expect(host.querySelector('.sim-msg.is-system')?.textContent).toBe("导演注入已送达");
  const whisper=host.querySelector('.sim-msg.is-whisper')!;expect(whisper.textContent).toContain("私信 · 只有导演看得到");expect(whisper.textContent).toContain("第 3 轮");expect(whisper.querySelector('.sim-msg-time')?.textContent).toMatch(/\d{2}:35/);
  await act(async()=>whisper.querySelector<HTMLButtonElement>('button.sim-msg-avatar')!.click());expect(open).toHaveBeenCalledWith({kind:"agent",name:"actor-original"});
 } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});

it("shows saved recommendations without expanding tools, including after restoring the conversation", async () => {
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);const host=document.createElement("div"),root=createRoot(host);document.body.append(host);
 const state=emptyGeneralAgentState("saved-session");state.tools.recommend={runId:"saved-run",callId:"saved-call",name:"recommend_novel_references",label:"推荐参考作品",status:"succeeded",order:1};
 vi.mocked(fetchGeneralToolReceipt).mockResolvedValue({callId:"saved-call",name:"recommend_novel_references",status:"succeeded",receipt:{details:{sources:[
  {graphId:"readable",title:"已有设定的小说",statusLabel:"已有图谱资料",graphChapters:0,graphChapterRanges:[],importedChapters:null,writingChapters:0,confirmedWritingChapters:0,plannedChapters:500,writingStatus:"outlining",deconstructionStatus:"unknown"},
 ]}}});
 try {
  await act(async()=>root.render(<GeneralAgentMessages state={state} sender={()=>undefined}/>));
  expect(fetchGeneralToolReceipt).toHaveBeenLastCalledWith("saved-session","saved-run","saved-call",expect.any(AbortSignal));
  expect(host.querySelector("details")?.open).toBe(true);
  expect(host.textContent).toContain("已有设定的小说");expect(host.textContent).toContain("大纲创作中");
  expect(host.textContent).toContain("已写 0 章");expect(host.textContent).toContain("计划 500 章");
  expect(host.textContent).toContain("暂无章节目录");
 } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});


it("folds an earlier recommendation when the same run queries again",async()=>{
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);const host=document.createElement("div"),root=createRoot(host);document.body.append(host);
 const state=emptyGeneralAgentState("session");
 state.tools.first={runId:"run",callId:"first",name:"recommend_novel_references",label:"选择知识库作品",status:"succeeded",order:1};
 vi.mocked(fetchGeneralToolReceipt).mockResolvedValue({callId:"first",name:"recommend_novel_references",status:"succeeded",receipt:{details:{sources:[
  {kind:"source",id:"source",graphId:"graph",title:"同一知识库作品",statusLabel:"部分资料",graphChapters:2,graphChapterRanges:[],importedChapters:100,writingChapters:null,confirmedWritingChapters:null,plannedChapters:null,writingStatus:"unknown",deconstructionStatus:"not_completed"},
 ]}}});
 try {
  const render=()=>act(async()=>root.render(<GeneralAgentMessages state={state} sender={()=>undefined} onUseReferences={vi.fn()}/>));
  await render();expect(host.querySelector('input[type="checkbox"]')).not.toBeNull();
  state.tools.second={...state.tools.first!,callId:"second",order:2};await render();
  expect(host.querySelectorAll('.novel-references')).toHaveLength(1);expect(host.querySelectorAll('details.ga-resource[open]')).toHaveLength(1);
  expect(host.querySelector('details.ga-resource')?.hasAttribute('open')).toBe(false);
 } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});

it("lets the workspace own recommendations without rendering a second book selector in chat",async()=>{
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);const host=document.createElement("div"),root=createRoot(host);document.body.append(host);
 const state=emptyGeneralAgentState("workspace");
 state.tools.recommend={runId:"run",callId:"recommend",name:"recommend_novel_references",label:"选择知识库作品",status:"succeeded",order:1};
 vi.mocked(fetchGeneralToolReceipt).mockResolvedValue({callId:"recommend",name:"recommend_novel_references",status:"succeeded",receipt:{details:{sources:[]}}});
 try {
  await act(async()=>root.render(<GeneralAgentMessages state={state} sender={()=>undefined} toolContent={{render:()=> <button>在意图卡查看书目</button>}}/>));
  expect(host.textContent).toContain("在意图卡查看书目");expect(host.querySelector('.novel-references')).toBeNull();
 } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
