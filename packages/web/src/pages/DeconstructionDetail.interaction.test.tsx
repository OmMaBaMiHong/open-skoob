// @vitest-environment jsdom
import {act, type ReactNode} from "react";
import {createRoot,type Root} from "react-dom/client";
import {MemoryRouter} from "react-router-dom";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import DeconstructionDetail from "./DeconstructionDetail";
import {I18nProvider} from "../i18n";
import {writeAuth} from "../lib/auth-storage";
import type {DeconstructionOriginal} from "../lib/general-agent-api";
import type {DeconstructionExecution, MasterProgress} from "../lib/api";
import type {DeconstructionProcessLines} from "../hooks/use-deconstruction-activity";
const state=vi.hoisted(()=>({paused:false,status:"running",scope:0,owner:true,count:1,fail:false,failedReason:undefined as string|undefined,failPublication:false,interactionStatus:null as string|null,activityChange:null as (()=>void)|null,activityLog:[] as DeconstructionProcessLines,execution:undefined as DeconstructionExecution|undefined,activitySnapshot:undefined as DeconstructionExecution|undefined,missing:[] as {number:number;kind:"retryable"|"permanent";reason:string}[],repair:vi.fn(),refresh:vi.fn(async()=>undefined),original:undefined as DeconstructionOriginal|undefined,preview:vi.fn(),wait:null as Promise<void>|null,calls:vi.fn(),page:vi.fn(async()=>({items:[],total:1})),action:vi.fn(),options:vi.fn(),chat:vi.fn(),expand:vi.fn(),pause:vi.fn(),masters:[] as MasterProgress[]}));
vi.mock("../hooks/use-agent-conversation",()=>({useAgentConversation:(options:unknown)=>{
  state.options(options);
  return {action:state.action,refresh:state.refresh,original:state.original,resources:[{sessionId:"unrelated-session",kind:"attachment",resource:{id:"unrelated-attachment",revision:1,filename:"原书.txt"}}],interaction:{busy:false,snapshot:{status:state.interactionStatus ?? (state.paused?"paused":state.status),running:["running","stopping"].includes(state.interactionStatus ?? (state.paused?"paused":state.status)),actions:[{kind:"pause"},{kind:"resume"},{kind:"retry"}]}}};
}}));
vi.mock("../components/agent/DeconstructionChat",()=>({DeconstructionChat:(props:unknown)=>{state.chat(props);return null;}}));
vi.mock("../components/agent/DeconstructionResource",()=>({DeconstructionResource:(props:{selection:unknown;onClose:()=>void})=>{state.preview(props);return <section aria-label="文件预览"><button type="button" onClick={props.onClose}>关闭预览，返回阅读</button></section>;}}));
vi.mock("../hooks/use-deconstruction-activity",()=>({useDeconstructionActivity:(_slug:string|undefined,onChange?:()=>void,snapshot?:DeconstructionExecution)=>{state.activityChange=onChange??null;state.activitySnapshot=snapshot;return {lines:[],log:state.activityLog,execution:_slug?state.execution:undefined,sequence:0,connected:true};}}));
vi.mock("../lib/api",async original=>({...await original<object>(),
  fetchJson:async(path:string)=>{state.calls(path);if(path.endsWith("/publication")&&state.failPublication)throw new Error("发布状态暂不可用");return {canManage:state.owner,templateOnly:false};},
  fetchAssetPage:state.page,
  fetchDeconstruction:async()=>{state.calls("detail");const wait=state.wait;state.wait=null;await wait;if(state.fail)throw new Error("连接暂时中断");return {categories:[{kind:"chapters",label:"章节目录",group:"章节",count:state.count,hint:""}],slug:"source-1",title:"原书",status:state.status,paused:state.paused,scopeChapters:state.scope,
    masters:state.masters,currentMaster:"weaver",stageDone:2,stageTotal:8,agentCount:0,bookChapters:8,unavailableChapters:state.missing,activityMessage:"正在汇总全书骨架",failedReason:state.failedReason,execution:state.execution};},
  fetchAssetCategories:async()=>[],resumeDeconstruction:state.expand,pauseDeconstruction:state.pause,repairDeconstructionChapters:state.repair,
}));
let host:HTMLDivElement,root:Root;
beforeEach(()=>{localStorage.clear();vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);vi.stubGlobal("ResizeObserver",class{observe(){}disconnect(){}});
  state.paused=false;state.status="running";state.scope=0;state.owner=true;state.count=1;state.fail=false;state.failedReason=undefined;state.failPublication=false;state.interactionStatus=null;state.activityChange=null;state.activityLog=[];state.execution=undefined;state.activitySnapshot=undefined;state.missing=[];state.repair.mockReset();state.refresh.mockClear();state.original=undefined;state.preview.mockReset();state.wait=null;state.calls.mockClear();state.page.mockClear();state.action.mockReset();state.options.mockReset();state.chat.mockReset();state.expand.mockReset();state.pause.mockReset();state.masters=[];
  host=document.createElement("div");document.body.append(host);root=createRoot(host);
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.useRealTimers();vi.unstubAllGlobals();});
const render=()=>act(async()=>root.render(<I18nProvider><MemoryRouter><DeconstructionDetail slug="source-1"/></MemoryRouter></I18nProvider>));
it("realigns the selected or active master horizontally when the rail resizes and disconnects its observer",async()=>{
  const observers:{callback:ResizeObserverCallback;target?:Element;disconnect:ReturnType<typeof vi.fn>}[]=[];
  vi.stubGlobal("ResizeObserver",class{
    record:{callback:ResizeObserverCallback;target?:Element;disconnect:ReturnType<typeof vi.fn>};
    constructor(callback:ResizeObserverCallback){this.record={callback,disconnect:vi.fn()};observers.push(this.record);}
    observe(target:Element){this.record.target=target;}
    disconnect(){this.record.disconnect();}
  });
  state.paused=true;state.scope=3;
  state.masters=([['chronicler','纪事师','done'],['weaver','脉络师','active']] as const).map(([id,name,status],position)=>({id,name,state:status,position,duty:name,delivers:[],stages:[],produced:[],gates:[],samples:[]}));
  await render();
  const rail=host.querySelector<HTMLDivElement>(".dcw-stage-rail .dcw-rail")!;
  const active=rail.querySelector<HTMLButtonElement>(".is-active")!;
  const selected=rail.querySelector<HTMLButtonElement>(".is-done")!;
  let activeLeft=360,selectedLeft=120;
  Object.defineProperty(active,"offsetLeft",{get:()=>activeLeft});
  Object.defineProperty(selected,"offsetLeft",{get:()=>selectedLeft});
  rail.scrollTop=7;host.scrollTop=80;
  const railObserver=()=>observers.filter(observer=>observer.target===rail).at(-1);
  const resize=()=>act(async()=>railObserver()?.callback([],{} as ResizeObserver));
  await resize();
  expect(rail.scrollLeft).toBe(360);
  await act(async()=>selected.click());
  expect(rail.scrollLeft).toBe(120);
  selectedLeft=144;activeLeft=520;rail.scrollLeft=0;
  await resize();
  expect(rail.scrollLeft).toBe(144);
  expect(rail.scrollTop).toBe(7);expect(host.scrollTop).toBe(80);
  const observer=railObserver()!;
  await act(async()=>root.render(<></>));
  expect(observer.disconnect).toHaveBeenCalledOnce();
});
it("recovers an initial detail failure through the visible retry action",async()=>{
  state.fail=true;await render();expect(host.textContent).toContain("连接暂时中断");
  state.fail=false;
  await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="重新读取")!.click());
  expect(host.textContent).toContain("原书");expect(state.chat).toHaveBeenCalled();
  expect(host.textContent).not.toContain("连接暂时中断");
});
it("distinguishes an asset read failure from an empty result and retries without losing the book",async()=>{
  state.page.mockRejectedValueOnce(new Error("章纲读取暂时失败"));await render();
  await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent?.includes("章节目录"))!.click());
  expect(host.textContent).toContain("章纲读取暂时失败");
  expect(host.textContent).not.toContain("这一类还没拆出来");
  await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="重新读取")!.click());
  expect(state.page).toHaveBeenCalledTimes(2);expect(host.textContent).not.toContain("章纲读取暂时失败");
  expect(host.textContent).toContain("原书");
});
const renderExtra=async()=>{const extra=state.chat.mock.calls.at(-1)?.[0]?.interactionExtra as ReactNode|undefined;if(!extra)throw new Error("interactionExtra 未传给助手面板");
  const box=document.createElement("div");document.body.append(box);const r2=createRoot(box);
  await act(async()=>r2.render(<I18nProvider><MemoryRouter>{state.chat.mock.calls.at(-1)?.[0]?.interactionNotice as ReactNode}{extra}</MemoryRouter></I18nProvider>));
  return {box,click:async(label:string)=>{await act(async()=>[...box.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent===label)!.click());},
    update:()=>act(async()=>r2.render(<I18nProvider><MemoryRouter>{state.chat.mock.calls.at(-1)?.[0]?.interactionNotice as ReactNode}{state.chat.mock.calls.at(-1)?.[0]?.interactionExtra as ReactNode}</MemoryRouter></I18nProvider>)),
    dispose:()=>act(async()=>{r2.unmount();box.remove();})};};
it("routes the single pause button through the deconstruction domain REST",async()=>{
  await render();
  const extra=await renderExtra();
  await extra.click("暂停");
  expect(state.pause).toHaveBeenCalledWith("source-1");
  expect(state.action).not.toHaveBeenCalled();
  expect(state.expand).not.toHaveBeenCalled();
  await extra.dispose();
});
it("preserves the explicit remaining-chapters domain action rather than silently resuming the old scope",async()=>{
  state.paused=true;state.scope=3;await render();
  const extra=await renderExtra();
  await extra.click("拆完剩余");
  expect(state.expand).toHaveBeenCalledWith("source-1",{remaining:true});
  expect(state.action).not.toHaveBeenCalled();
  await extra.dispose();
});
it("does not open or expose a private conversation for a public read-only source",async()=>{
  state.owner=false;await render();
  expect(state.options.mock.calls.at(-1)?.[0].session).toEqual({kind:"session",sessionId:null});
  expect(state.chat).not.toHaveBeenCalled();
  expect(host.textContent).toContain("公开拆书成果");
});
it("keeps saved chapter coverage while the later weaving stage has its own progress",async()=>{
  state.scope=8;await render();
  expect(host.querySelector(".dcw-book-sub")?.textContent).toContain("处理范围 8/8 章");
  expect(state.options.mock.calls.at(-1)?.[0].activity.message).toBe("正在汇总全书骨架");
});

it("refreshes running details directly and reuses unchanged asset pages and publication state",async()=>{
  vi.useFakeTimers();await render();
  await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent?.includes("章节目录"))!.click());
  expect(state.page).toHaveBeenCalledTimes(1);
  await act(async()=>{await vi.advanceTimersByTimeAsync(20000);});
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(5);
  expect(state.page).toHaveBeenCalledTimes(1);
  state.count=2;
  await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(6);
  expect(state.page).toHaveBeenCalledTimes(2);
  expect(state.calls.mock.calls.filter(([path])=>path.endsWith("/publication"))).toHaveLength(1);
  expect(state.calls.mock.calls.some(([path])=>path.endsWith("/revision"))).toBe(false);
});
it("retains displayed products after a failed refresh and reads the latest data on recovery",async()=>{
  vi.useFakeTimers();await render();state.fail=true;
  await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
  expect(host.textContent).toContain("原书");state.fail=false;state.count=3;
  await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(3);
  expect(host.textContent).toContain("章节目录");
});

it("reuses the first view after history restoration and refreshes preserved products when back online",async()=>{
  state.paused=true;await render();
  const requests=state.calls.mock.calls.length;
  await act(async()=>state.options.mock.calls.at(-1)?.[0].onProgress("restored"));
  expect(state.calls).toHaveBeenCalledTimes(requests);
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(1);
  state.count=3;
  await act(async()=>window.dispatchEvent(new Event("online")));
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(2);
  expect(host.textContent).toContain("原书");
});

it("does not retain a prior account's loaded view after identity changes",async()=>{
  await render();state.owner=false;
  await act(async()=>writeAuth({userId:"other-owner",token:"other-session"}));
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(2);
  expect(host.textContent).toContain("公开拆书成果");
  expect(state.options.mock.calls.at(-1)?.[0].session).toEqual({kind:"session",sessionId:null});
});

it("retains readable products when publication metadata fails and recovers on the next refresh",async()=>{
  vi.useFakeTimers();state.failPublication=true;await render();
  expect(host.textContent).toContain("原书");expect(host.textContent).toContain("章节目录");
  state.failPublication=false;await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(2);
  expect(state.calls.mock.calls.filter(([path])=>path.endsWith("/publication"))).toHaveLength(2);
  expect(state.options.mock.calls.at(-1)?.[0].session).toEqual({kind:"source",sourceId:"source-1"});
});

it.each([{status:"ready",paused:false},{status:"running",paused:true}])("does not poll an inactive source (%j)",async({status,paused})=>{
  vi.useFakeTimers();state.status=status;state.paused=paused;await render();
  const requests=state.calls.mock.calls.length;
  await act(async()=>{await vi.advanceTimersByTimeAsync(20000);});
  expect(state.calls).toHaveBeenCalledTimes(requests);
  expect(state.calls.mock.calls.some(([path])=>path.endsWith("/revision"))).toBe(false);
});

it("refreshes existing asset contents for a live tool change even when their counts stay the same",async()=>{
  state.paused=true;state.scope=3;await render();
  expect(state.page).toHaveBeenCalledTimes(1);
  await act(async()=>state.options.mock.calls.at(-1)?.[0].onProgress("changed"));
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(2);
  expect(state.page).toHaveBeenCalledTimes(2);
});

it("joins an in-flight refresh when the polling timer fires",async()=>{
  vi.useFakeTimers();await render();let release!:()=>void;
  state.wait=new Promise<void>(resolve=>{release=resolve;});
  await act(async()=>state.options.mock.calls.at(-1)?.[0].onProgress("changed"));
  await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
  await act(async()=>release());
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(2);
});

it("rereads after a real change arrives during an in-flight refresh",async()=>{
  vi.useFakeTimers();await render();let release!:()=>void;
  state.wait=new Promise<void>(resolve=>{release=resolve;});
  await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
  await act(async()=>state.options.mock.calls.at(-1)?.[0].onProgress("changed"));
  await act(async()=>release());
  expect(state.calls.mock.calls.filter(([path])=>path==="detail")).toHaveLength(3);
});


it("reconciles resume then pause with the returned book state instead of retaining an optimistic run",async()=>{
  state.paused=true;state.scope=3;
  state.expand.mockImplementation(async()=>{state.paused=false;return "已续跑";});
  state.pause.mockImplementation(async()=>{state.paused=true;return {paused:true,message:"已暂停"};});
  await render();const extra=await renderExtra();
  await extra.click("拆完剩余");await extra.update();
  expect(extra.box.textContent).toContain("暂停");
  await extra.click("暂停");await extra.update();
  expect(extra.box.textContent).toContain("拆完剩余");
  expect([...extra.box.querySelectorAll("button")].some(button=>button.textContent==="暂停")).toBe(false);
  await extra.dispose();
});

it.each(["ready","failed"])("uses the authoritative %s result after a resume",async(status)=>{
  state.paused=true;state.scope=3;
  state.expand.mockImplementation(async()=>{state.paused=false;state.status=status;return "已接收";});
  await render();const extra=await renderExtra();
  await extra.click("拆完剩余");await extra.update();
  expect([...extra.box.querySelectorAll("button")].some(button=>button.textContent==="暂停")).toBe(false);
  expect(extra.box.textContent).toContain(status==="ready"?"开始新任务":"重试拆书");
  await extra.dispose();
});

it("keeps the submitted pause disabled until its refreshed book state arrives",async()=>{
  let release!:()=>void;
  state.pause.mockImplementation(async()=>{state.paused=true;state.wait=new Promise<void>(resolve=>{release=resolve;});return {paused:true,message:"已暂停"};});
  await render();const extra=await renderExtra();
  await extra.click("暂停");await extra.update();
  expect([...extra.box.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="正在暂停…")?.disabled).toBe(true);
  await act(async()=>release());await extra.update();
  expect(extra.box.textContent).toContain("继续拆");
  await extra.dispose();
});


it("refreshes the paused interaction after a lock-release activity even when book progress is unchanged",async()=>{
  state.paused=true;state.scope=3;state.interactionStatus="stopping";
  await render();const extra=await renderExtra();
  expect(host.querySelector(".dcw-book-state")?.textContent).toBe("正在暂停");
  expect([...extra.box.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="正在暂停…")?.disabled).toBe(true);
  state.interactionStatus="paused";
  await act(async()=>state.activityChange?.());await extra.update();
  expect(state.refresh).toHaveBeenCalledOnce();
  expect(extra.box.textContent).toContain("拆完剩余");
  expect(extra.box.textContent).not.toContain("正在暂停…");
  expect(host.querySelector(".dcw-book-state")?.textContent).toBe("已暂停");
  await extra.dispose();
});

it("updates the visible book progress from live chapter coverage rather than master completion",async()=>{
  state.paused=true;state.scope=3;await render();
  const progress=()=>host.querySelector<HTMLElement>('[role="progressbar"]')!;
  expect(progress().getAttribute("aria-valuenow")).toBe("3");
  expect(progress().getAttribute("aria-valuemax")).toBe("8");
  expect(progress().querySelector("i")?.style.width).toBe("37.5%");
  state.scope=4;await act(async()=>state.activityChange?.());
  expect(progress().getAttribute("aria-valuenow")).toBe("4");
  expect(progress().querySelector("i")?.style.width).toBe("50%");
  expect(host.querySelector(".dcw-book-heading")?.textContent).toContain("原书");
});

it("shows the original pause error next to its action without claiming the book paused",async()=>{
  state.pause.mockRejectedValue(new Error("暂停请求未成功"));
  await render();const extra=await renderExtra();
  await extra.click("暂停");await extra.update();
  expect(extra.box.querySelector('[role="alert"]')?.textContent).toBe("暂停请求未成功");
  expect([...extra.box.querySelectorAll("button")].some(button=>button.textContent==="暂停")).toBe(true);
  expect(host.querySelector(".dcw-book-state")?.textContent).toBe("拆解中");
  await extra.dispose();
});

it("uses the live paused status instead of retaining an earlier acceptance message",async()=>{
  state.pause.mockImplementation(async()=>{state.paused=true;return {paused:true,message:"正在跑的那一批会先跑完"};});
  await render();const extra=await renderExtra();
  await extra.click("暂停");await extra.update();
  expect(host.querySelector(".dcw-book-state")?.textContent).toBe("已暂停");
  expect(extra.box.textContent).not.toContain("拆书已暂停，已有成果保留");
  expect(extra.box.textContent).toContain("继续拆");
  expect(extra.box.textContent).not.toContain("正在跑的那一批会先跑完");
  await extra.dispose();
});


it("keeps chapter repair available beside task actions and reconciles its missing cards without faking a running book",async()=>{
  state.paused=true;state.scope=3;state.missing=[{number:2,kind:"retryable",reason:"章卡读取失败"}];
  state.repair.mockImplementation(async()=>{state.missing=[];return {started:true,retryable:[2],permanent:[],message:"补拆已提交，已有成果保留"};});
  await render();const extra=await renderExtra();
  await extra.click("补拆 1 章");await extra.update();
  expect(state.repair).toHaveBeenCalledWith("source-1");
  expect(extra.box.textContent).not.toContain("补拆已提交，已有成果保留");
  expect(extra.box.textContent).toContain("拆完剩余");
  expect([...extra.box.querySelectorAll("button")].some(button=>button.textContent==="暂停")).toBe(false);
  expect(host.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("3");
  await extra.dispose();
});

it("restores repair after an unsuccessful attempt leaves the same missing chapters",async()=>{
  state.paused=true;state.scope=3;state.missing=[{number:2,kind:"retryable",reason:"模型连接失败"}];
  state.repair.mockImplementation(async()=>{state.paused=false;return {started:true,retryable:[2],permanent:[],message:"补拆已开始"};});
  await render();const extra=await renderExtra();
  const button=()=>[...extra.box.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="补拆 1 章")!;
  await extra.click("补拆 1 章");await extra.update();
  expect(button().disabled).toBe(true);
  state.paused=true;
  await act(async()=>state.activityChange?.());await extra.update();
  expect(button().disabled).toBe(false);
  expect(extra.box.textContent).toContain("拆完剩余");
  await extra.dispose();
});

it.each(["failed","ready"])("shows pause for an active repair even when the preserved book stage is %s",async(status)=>{
  state.status=status;state.interactionStatus="running";state.scope=3;
  await render();const extra=await renderExtra();
  expect(host.querySelector(".dcw-book-state")?.textContent).toBe("拆解中");
  expect(extra.box.textContent).toContain("暂停");expect(extra.box.textContent).not.toContain("重试拆书");
  if(status==="failed") expect([...extra.box.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="从头重拆")?.disabled).toBe(true);
  state.interactionStatus=status==="failed"?"failed":"succeeded";await act(async()=>state.activityChange?.());await extra.update();
  expect(host.querySelector(".dcw-book-state")?.textContent).toBe(status==="failed"?"拆解中断":"已拆完");
  expect(extra.box.textContent).toContain(status==="failed"?"重试拆书":"开始新任务");
  await extra.dispose();
});

it("keeps a stopped repair's retained failure folded and its recovery beside chat",async()=>{
  state.status="failed";state.paused=true;state.interactionStatus="failed";
  await render();const extra=await renderExtra();
  expect(host.querySelector(".dcw-book-state")?.textContent).toBe("拆解中断");
  expect(extra.box.querySelector("details")?.open).toBe(false);
  expect(extra.box.querySelector('[role="alert"]')?.textContent).toContain("本段拆解中断，已有成果保留");
  expect(extra.box.textContent).toContain("重试拆书");
  await extra.dispose();
});


it("recovers the paused book's conversation and resume controls through the visible publication retry",async()=>{
  state.paused=true;state.scope=3;state.failPublication=true;await render();
  expect(host.textContent).toContain("原书");
  expect(host.textContent).toContain("正在核对访问权限");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("发布状态暂不可用");
  expect(state.chat).not.toHaveBeenCalled();
  const retry=[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="重新读取");
  expect(retry).toBeDefined();
  state.failPublication=false;
  await act(async()=>retry!.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(state.chat).toHaveBeenCalled();
  expect(state.options.mock.calls.at(-1)?.[0].session).toEqual({kind:"source",sourceId:"source-1"});
  const extra=await renderExtra();
  expect(extra.box.textContent).toContain("拆完剩余");
  await extra.click("拆完剩余");
  expect(state.expand).toHaveBeenCalledWith("source-1",{remaining:true});
  await extra.dispose();
});

it("opens the exact original projection beside the book title with its own session and revision",async()=>{
  state.paused=true;state.scope=3;
  state.original={sessionId:"original-owner-session",ref:{kind:"attachment",id:"source-original-attachment",revision:7},filename:"原书.txt",encoding:"gb18030"};
  await render();
  const original=host.querySelector<HTMLButtonElement>('button[aria-label="查看原文：原书.txt"]');
  expect(original).toBeDefined();
  expect(original?.textContent).toContain("原书.txt");
  expect(original?.title).toBe("原书.txt");
  expect(host.querySelector(".dcw-book-heading")?.contains(original!)).toBe(true);
  await act(async()=>original!.click());
  expect(host.querySelector('[aria-label="文件预览"]')).not.toBeNull();
  expect(state.preview).toHaveBeenLastCalledWith(expect.objectContaining({selection:{
    sessionId:"original-owner-session",kind:"attachment",resource:{id:"source-original-attachment",revision:7,filename:"原书.txt",encoding:"gb18030"},
  }}));
  expect(state.action).not.toHaveBeenCalled();
  expect(state.expand).not.toHaveBeenCalled();
  await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="关闭预览，返回阅读")!.click());
  expect(host.querySelector('[aria-label="文件预览"]')).toBeNull();
  expect(host.querySelector(".dcw-book-heading")?.textContent).toContain("原书");
});

it("passes the identified execution to chat without adding a central task region or floating layer",async()=>{
  state.execution={id:"cost-current",startedAt:"2026-10-21T00:00:00Z",status:"running",operation:{label:"正在读取第158章",at:"2026-10-21T00:00:01Z"}};
  state.activityLog=[{id:"reading",at:1,kind:"activity",label:"正在读取第158章"}];
  await render();
  expect(state.activitySnapshot).toBe(state.execution);
  expect(state.chat.mock.calls.at(-1)?.[0].execution).toBe(state.execution);
  expect(state.chat.mock.calls.at(-1)?.[0].activityLog).toBe(state.activityLog);
  expect(host.querySelector(".dcw-stage .dcw-task-progress")).toBeNull();
  expect(document.querySelector('[role="dialog"][aria-label="拆书任务"]')).toBeNull();
  expect(host.querySelector(".dcs-progress")).toBeNull();
  state.activityLog=[{id:"writing",at:2,kind:"activity",label:"正在整理章节"}];
  await act(async()=>state.activityChange?.());
  expect(state.chat.mock.calls.at(-1)?.[0].activityLog).toBe(state.activityLog);
  expect(state.action).not.toHaveBeenCalled();expect(state.expand).not.toHaveBeenCalled();
});

it("keeps the current execution in chat while opening and closing the original resource",async()=>{
  state.paused=true;state.scope=3;
  state.execution={id:"cost-paused",startedAt:"2026-10-21T00:00:00Z",status:"partial"};
  state.original={sessionId:"source-session",ref:{kind:"attachment",id:"source-original",revision:1},filename:"原书.txt",encoding:"utf8"};
  await render();
  await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-label="查看原文：原书.txt"]')!.click());
  expect(host.querySelector('[aria-label="文件预览"]')).not.toBeNull();
  expect(state.chat.mock.calls.at(-1)?.[0].execution).toBe(state.execution);
  expect(host.querySelector(".dcw-stage .dcw-task-progress")).toBeNull();
  await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="关闭预览，返回阅读")!.click());
  expect(state.chat.mock.calls.at(-1)?.[0].execution).toBe(state.execution);
});

it("does not pass private execution identity or task logs to a public read-only book",async()=>{
  state.owner=false;state.activityLog=[{id:"private",at:1,kind:"activity",label:"私有后台记录"}];
  state.execution={id:"private-cost",startedAt:"2026-10-21T00:00:00Z",status:"running"};
  await render();
  expect(state.chat).not.toHaveBeenCalled();expect(state.activitySnapshot).toBeUndefined();
  expect(host.querySelector(".dcw-task-progress")).toBeNull();
  expect(document.querySelector('[role="dialog"][aria-label="拆书任务"]')).toBeNull();
  expect(host.textContent).not.toContain("私有后台记录");
});

it("keeps an identified failure in its execution detail without appending the book error again",async()=>{
  state.status="failed";state.interactionStatus="failed";
  state.failedReason="循环连接失败 ENOTFOUND。已有157章保留；计划167章。";
  state.execution={id:"cost-failed",startedAt:"2026-10-21T00:00:00Z",status:"failed",operation:{label:"拆书中断",detail:state.failedReason,at:"2026-10-21T00:00:01Z"}};
  await render();
  expect(state.chat.mock.calls.at(-1)?.[0].execution.operation.detail).toBe(state.failedReason);
  const extra=await renderExtra();
  expect(extra.box.textContent).not.toContain(state.failedReason);
  expect(document.querySelector('[role="dialog"][aria-label="拆书任务"]')).toBeNull();
  await extra.dispose();
});

it("preserves legacy failure content in a folded detail without attributing it to a new execution",async()=>{
  state.status="failed";state.interactionStatus="failed";state.failedReason="旧任务的完整原始错误";
  await render();const extra=await renderExtra();
  expect(extra.box.querySelector("details")?.open).toBe(false);
  expect(extra.box.querySelector('[role="alert"]')?.textContent).toBe(state.failedReason);
  expect(state.chat.mock.calls.at(-1)?.[0].execution).toBeUndefined();
  await extra.dispose();
});

it("continues a paused partial task within its saved scope before offering full expansion",async()=>{
  state.paused=true;state.scope=3;
  await render();const extra=await renderExtra();
  expect(extra.box.textContent).toContain("继续拆");
  expect(extra.box.textContent).toContain("拆完剩余");
  await extra.click("继续拆");
  expect(state.expand).toHaveBeenCalledWith("source-1",undefined);
  await extra.dispose();
});
