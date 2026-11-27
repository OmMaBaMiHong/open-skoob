import { expect, it, vi } from "vitest";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { runChapterWritingSession, type ChapterWritingSessionOptions } from "../agents/chapter-writing-session.js";
import {createHash} from "node:crypto";
import {splitChapterAgentCards} from "../utils/length-metrics.js";

const model:Model<Api>={id:"fixture",provider:"fixture",name:"Fixture",api:"openai-completions",baseUrl:"http://unused.invalid",input:["text"],reasoning:false,contextWindow:100000,maxTokens:4000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const usage={input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const message=(text:string,stopReason:AssistantMessage["stopReason"]="stop"):AssistantMessage=>({role:"assistant",api:model.api,model:model.id,provider:model.provider,timestamp:Date.now(),content:[{type:"text",text}],stopReason,usage});
function options(storage=new MemoryStorage()):ChapterWritingSessionOptions {
 vi.spyOn(storage,"close").mockResolvedValue(undefined);
 return {context:{client:{_piModel:model} as never,model:model.id,projectRoot:"/tmp"},bookId:"streamed-chapter",chapterNumber:1,language:"zh",targetLength:2000,identity:"received-output",attempt:1,instructions:"保留正文。",materials:"写本章。",temperature:1,signal:new AbortController().signal,openStorage:async()=>storage};
}
function answer(text:string,stopReason:AssistantMessage["stopReason"]="stop"):StreamFn {
 return ()=>{const events=createAssistantMessageEventStream(),value=message(text,stopReason);queueMicrotask(()=>{if(stopReason==="error"||stopReason==="aborted")events.push({type:"error",reason:stopReason,error:value});else events.push({type:"done",reason:stopReason,message:value});events.end(value);});return events;};
}

it("streams received prose before the provider ends and awaits its persistence when paused",async()=>{
 const controller=new AbortController(),base=options();let release!:()=>void;
 const saving=new Promise<void>(resolve=>{release=resolve;});let stored="",settled=false;
 const onStageText=vi.fn(async(event:{phase:string;text?:string})=>{if(event.phase==="delta"){await saving;stored+=event.text;}});
 const stream:StreamFn=(_model,_transcript,request)=>{
  const events=createAssistantMessageEventStream(),partial=message("# 第一章\n已收到的半章正文。","aborted");
  queueMicrotask(()=>{events.push({type:"start",partial:{...partial,content:[]}});events.push({type:"text_start",contentIndex:0,partial:{...partial,content:[{type:"text",text:""}]}});events.push({type:"text_delta",contentIndex:0,delta:partial.content[0]!.type==="text"?partial.content[0]!.text:"",partial});});
  request?.signal?.addEventListener("abort",()=>{events.push({type:"error",reason:"aborted",error:partial});events.end(partial);},{once:true});
  return events;
 };
 const outcome=runChapterWritingSession({...base,signal:controller.signal,context:{...base.context,onStageText},stream}).then(result=>({result}),error=>({error})).finally(()=>{settled=true;});
 await vi.waitFor(()=>expect(onStageText).toHaveBeenCalledWith(expect.objectContaining({phase:"delta",text:"# 第一章\n已收到的半章正文。"})));
 controller.abort(new Error("user paused"));await Promise.resolve();expect(settled).toBe(false);release();
 expect(await outcome).toMatchObject({error:expect.any(Error)});expect(stored).toBe("# 第一章\n已收到的半章正文。");
 const resumed=vi.fn<StreamFn>(answer("接着走出了门。"));
 const output=await runChapterWritingSession({...base,attempt:2,stream:resumed});
 expect(output.content).toBe("# 第一章\n已收到的半章正文。接着走出了门。");expect(resumed).toHaveBeenCalledOnce();
 expect(JSON.stringify(resumed.mock.calls[0]?.[1].messages)).toContain("已收到的半章正文");
});

it("keeps paid error text available for an explicit recovery without repeating its prefix",async()=>{
 const base=options(),first=vi.fn<StreamFn>(answer("# 第一章\n已付费前缀。","error"));
 await expect(runChapterWritingSession({...base,stream:first})).rejects.toThrow();
 const resumed=vi.fn<StreamFn>(answer("# 第一章\n已付费前缀。新结尾。"));
 const result=await runChapterWritingSession({...base,stream:resumed,attempt:2});
 expect(result.content).toBe("# 第一章\n已付费前缀。新结尾。");expect(resumed).toHaveBeenCalledOnce();
});

it.each(["stop","length"] as const)("saves the provider's %s output unchanged without an automatic length request",async stopReason=>{
 const stream=vi.fn<StreamFn>(answer("# 第一章\n"+"字".repeat(1500),stopReason)),base=options();
 expect((await runChapterWritingSession({...base,stream})).content).toBe("# 第一章\n"+"字".repeat(1500));
 expect(stream).toHaveBeenCalledOnce();
 expect(getCurrentSystemPrompt(stream.mock.calls[0]![1].messages)).toContain("2000 字左右");
});

it.each(["", "# 第一章\n灯火亮了。\n"])("surfaces an SSE relay timeout without saving its text (existing prose=%j)", async prose => {
 const base = options(), onStageText = vi.fn();
 const notice = "[req_aff2a4a7] [glm-5.3-flash]\n\n**Request exceeded 570s limit**\nHow to fix: send continue.";
 const stream: StreamFn = () => {
  const events = createAssistantMessageEventStream();
  const chunks = [prose, "[", "req_aff", "2a4a7] [glm-5.3-flash]\n\n**Request exceeded ", "570s limit**\nHow to fix: send continue."];
  let value = "";
  for (const delta of chunks) {
   value += delta;
   events.push({type:"text_delta",contentIndex:0,delta,partial:message(value)});
  }
  const terminal = message(value);
  events.push({type:"done",reason:"stop",message:terminal});
  events.end(terminal);
  return events;
 };
 await expect(runChapterWritingSession({...base,context:{...base.context,onStageText},stream})).rejects.toThrow(notice);
 const previews = onStageText.mock.calls.map(([event])=>event.text??"").join("");
 expect(previews).not.toContain("[req_");
 expect(previews).not.toContain("exceeded");
 if (prose) expect(previews).toContain(prose);
 expect(onStageText.mock.calls.some(([event])=>event.phase==="complete")).toBe(false);
 const retry = vi.fn<StreamFn>(answer("窗外传来一声响。"));
 const recovered = await runChapterWritingSession({...base,attempt:2,stream:retry});
 expect(recovered.content).toBe(prose + "窗外传来一声响。");
 expect(retry).toHaveBeenCalledOnce();
});

it("keeps novel dialogue that mentions a request timeout",async()=>{
 const prose="# 第一章\n「Request exceeded 570s limit」这行字闪在终端上。";
 expect((await runChapterWritingSession({...options(),stream:answer(prose)})).content).toBe(prose);
});

it("preserves raw same-response metadata while publishing only chapter prose",async()=>{
 const base=options(),onStageText=vi.fn();
 const prose="# 第一章\n灯火亮了。",raw=prose+'<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":1},"profiles":[]}</CHAPTER_CHANGES_JSON>';
 const result=await runChapterWritingSession({...base,context:{...base.context,onStageText},stream:answer(raw)});
 expect(result.content).toBe(raw);
 expect(onStageText).toHaveBeenCalledWith(expect.objectContaining({phase:"complete",text:prose}));
 expect(onStageText.mock.calls.every(([event])=>!event.text?.includes("CHAPTER_CHANGES_JSON"))).toBe(true);
});

it("repairs an actual metadata JSON syntax error in the same native conversation without changing paid prose",async()=>{
 const base=options(),prose="# 第一章\n已经付费生成的正文，不能因JSON修复而改写。";
 const broken=prose+'<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":</CHAPTER_CHANGES_JSON>';
 const repaired='<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":1},"profiles":[]}</CHAPTER_CHANGES_JSON>';
 const requests:Parameters<StreamFn>[1][]=[];
 const stream:StreamFn=(model,context,request)=>{requests.push(structuredClone(context));return answer(requests.length===1?broken:"不应覆盖正文的修复说明。"+repaired)(model,context,request);};
 const result=await runChapterWritingSession({...base,stream});
 expect(requests).toHaveLength(2);
 const hash=(text:string)=>createHash("sha256").update(text).digest("hex");
 expect(hash(splitChapterAgentCards(result.content).prose)).toBe(hash(prose));
 expect(result.content).toBe(prose+repaired);
 const correction=requests[1]!.messages.filter(message=>message.role==="system").map(message=>typeof message.content==="string"?message.content:"").find(text=>text.includes("仅修复本章变化块的JSON语法"));
 expect(correction).toContain('{"runtimeStateDelta":');expect(correction).not.toContain(prose);
});

it("does not confuse missing fields with invalid JSON or pay to fill them",async()=>{
 const stream=vi.fn<StreamFn>(answer('# 第一章\n实际正文。<CHAPTER_CHANGES_JSON>{"profiles":[]}</CHAPTER_CHANGES_JSON>'));
 await runChapterWritingSession({...options(),stream});expect(stream).toHaveBeenCalledOnce();
});

it("keeps the original broken metadata pending when its repair response contains only ordinary text",async()=>{
 const base=options(),prose="# 第一章\n已经保存的正文保持唯一。";
 const broken=prose+'<CHAPTER_CHANGES_JSON>{"profiles":</CHAPTER_CHANGES_JSON>';
 const fixed='<CHAPTER_CHANGES_JSON>{"profiles":[],"relations":[]}</CHAPTER_CHANGES_JSON>';
 const requests:Parameters<StreamFn>[1][]=[];
 const stream:StreamFn=(model,transcript,request)=>{requests.push(structuredClone(transcript));return answer(requests.length===1?broken:requests.length===2?"格式已经处理好了。":fixed)(model,transcript,request);};
 const result=await runChapterWritingSession({...base,stream});
 expect(requests).toHaveLength(3);expect(result.content).toBe(prose+fixed);
 const feedback=requests[2]!.messages.filter(message=>message.role==="system").map(message=>typeof message.content==="string"?message.content:"").find(text=>text.includes("修复响应未返回变化块"));
 expect(feedback).toContain('{"profiles":');expect(feedback).not.toContain(prose);
});

it("does not pay for JSON repair when saving the received chapter fails",async()=>{
 const base=options(),stream=vi.fn<StreamFn>(answer('# 第一章\n原正文。<CHAPTER_CHANGES_JSON>{"profiles":</CHAPTER_CHANGES_JSON>'));
 await expect(runChapterWritingSession({...base,stream,context:{...base.context,onStageText:async event=>{if(event.phase==="complete")throw new Error("metadata save failed");}}})).rejects.toThrow("metadata save failed");
 expect(stream).toHaveBeenCalledOnce();
});

it("continues the paid metadata prefix after a repair pause while keeping prose previews and the original response",async()=>{
 const storage=new MemoryStorage(),base=options(storage),controller=new AbortController(),onStageText=vi.fn();
 const prose="# 第一章\n修复前已经保存的唯一正文。",broken=prose+'<CHAPTER_CHANGES_JSON>{"profiles":</CHAPTER_CHANGES_JSON>';
 let started=false,calls=0;
 const stream:StreamFn=(model,transcript,request)=>{
  if(++calls===1)return answer(broken)(model,transcript,request);
  const events=createAssistantMessageEventStream(),partial=message('<CHAPTER_CHANGES_JSON>{"profiles":[',"aborted");
  queueMicrotask(()=>{events.push({type:"start",partial:{...partial,content:[]}});events.push({type:"text_start",contentIndex:0,partial:{...partial,content:[{type:"text",text:""}]}});events.push({type:"text_delta",contentIndex:0,delta:'<CHAPTER_CHANGES_JSON>{"profiles":[',partial});started=true;});
  request?.signal?.addEventListener("abort",()=>{events.push({type:"error",reason:"aborted",error:partial});events.end(partial);},{once:true});return events;
 };
 const outcome=runChapterWritingSession({...base,signal:controller.signal,stream,context:{...base.context,onStageText}}).then(result=>({result}),error=>({error}));
 await vi.waitFor(()=>expect(started).toBe(true));controller.abort(new Error("paused during format repair"));
 expect(await outcome).toMatchObject({error:expect.any(Error)});

 expect(onStageText.mock.calls.filter(([event])=>event.phase==="complete").map(([event])=>event.text)).toEqual([prose]);
 const resumeStream=vi.fn<StreamFn>((...args)=>answer(resumeStream.mock.calls.length===1?'],"relations":[]}</CHAPTER_CHANGES_JSON>':'',resumeStream.mock.calls.length===1?'stop':'error')(...args));
 const restored=await runChapterWritingSession({...base,attempt:2,stream:resumeStream,context:{...base.context,onStageText}});
 expect(resumeStream).toHaveBeenCalledOnce();
 expect(restored.content).toBe(prose+'<CHAPTER_CHANGES_JSON>{"profiles":[],"relations":[]}</CHAPTER_CHANGES_JSON>');
 const recovery=resumeStream.mock.calls[0]![1].messages.filter(message=>message.role==="system").map(message=>typeof message.content==="string"?message.content:"").find(text=>text.includes('只继续已收到的metadata前缀'));
 expect(recovery).toContain('<CHAPTER_CHANGES_JSON>{"profiles":[');
 expect(splitChapterAgentCards(restored.content).prose).toBe(prose);
 expect(onStageText.mock.calls.filter(([event])=>event.phase==="complete").every(([event])=>event.text===prose)).toBe(true);
 const page=await storage.scanEntries({conversationId:1,order:"ascending"},100,undefined,(await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT);
 expect(JSON.stringify(page.items)).toContain('修复前已经保存的唯一正文');
 expect(JSON.stringify(page.items)).toContain('profiles\\":</CHAPTER_CHANGES_JSON>');
});
