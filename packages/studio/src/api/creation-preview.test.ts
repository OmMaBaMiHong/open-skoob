import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {setImmediate} from 'node:timers/promises';
import {chatCompletion,isRetryableLLMError,type LLMClient} from '../../../core/src/llm/provider.js';
const {putFile,files}=vi.hoisted(()=>({putFile:vi.fn(),files:new Map<string,string>()}));
vi.mock('@skoob/core',()=>({recordExecutionSpan:vi.fn(),getBookPersistence:()=>({putFile,readFile:async (_book:string,path:string)=>files.get(path)??null})}));
vi.mock('../../../core/src/llm/model-admission.js',()=>({withModelAdmission:(_provider:string,signal:AbortSignal|undefined,execute:(signal:AbortSignal|undefined)=>Promise<unknown>)=>execute(signal)}));
import {createCreationPreview,createGenerationPreview,readCreationPreview} from './creation-preview.js';
beforeEach(()=>{files.clear();putFile.mockReset().mockImplementation(async (_book,path,value)=>{files.set(path,value);});});
afterEach(()=>{vi.unstubAllGlobals();});
it('batches deltas and persists the latest text with book and attempt identity',async()=>{
 const broadcast=vi.fn();
 const preview=createCreationPreview('book','outline','request-2',broadcast);
 await preview.onStageText({phase:'start',stage:'outline-1',label:'卷一'});
 for(const text of ['开','始','写']) preview.onStageText({phase:'delta',stage:'outline-1',text});
 expect(broadcast).toHaveBeenCalledTimes(1);
 await preview.flush();
 expect(broadcast).toHaveBeenLastCalledWith('creation-loop:text',expect.objectContaining({bookId:'book',requestId:'request-2',stepId:'outline',text:'开始写',textOffset:0,updatedAt:expect.any(Number)}));
 expect(JSON.parse(putFile.mock.calls.at(-1)![2])).toMatchObject({text:'开始写',stage:'outline-1'});
 await preview.onStageText({phase:'delta',stage:'outline-1',text:'作。'});
 await preview.flush();
 expect(broadcast).toHaveBeenLastCalledWith('creation-loop:text',expect.objectContaining({text:'作。',textOffset:3}));
 preview.onStageText({phase:'start',stage:'outline-2',label:'卷二'});
 preview.onStageText({phase:'delta',stage:'outline-2',text:'下一卷'});
 await preview.flush();
 expect(JSON.parse(putFile.mock.calls.at(-1)![2])).toMatchObject({text:'下一卷',stage:'outline-2'});
});

it('resets each real model call and retries preview persistence without failing paid generation',async()=>{
 const emit=vi.fn(),persist=vi.fn().mockRejectedValueOnce(new Error('object store unavailable')).mockResolvedValue(undefined),onStorageError=vi.fn();
 const preview=createGenerationPreview({identity:{projectId:'2'},emit,persist,onStorageError});
 const first={stage:'source_analysis',workflowId:'workflow-1',stepId:'source_analysis-1',attempt:1,requestId:'request-1',callId:'call-1'};
 preview.onStageText({...first,phase:'start',text:'',structured:true});
 preview.onStageText({...first,phase:'delta',text:'broken JSON'});
 await preview.flush();expect(onStorageError).toHaveBeenCalled();
 preview.onStageText({...first,callId:'call-2',phase:'start',text:''});
 preview.onStageText({...first,callId:'call-2',phase:'delta',text:'新正文'});
 await preview.flush();
 expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({projectId:'2',callId:'call-2',text:'新正文'}),true);
 expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({phase:'delta',callId:'call-2',text:'新正文'}));
 expect(preview.snapshot()).toMatchObject({workflowId:'workflow-1',stepId:'source_analysis-1',text:'新正文'});
});

it('keeps paid text through a retry with no first token and replaces it only on new text',async()=>{
 const saved:unknown[]=[],emit=vi.fn();
 const preview=createGenerationPreview({identity:{projectId:'2'},emit,persist:async snapshot=>{saved.push({...snapshot});}});
 const first={stage:'source_analysis',workflowId:'workflow-1',stepId:'source_analysis-1',attempt:1,requestId:'request-1',callId:'call-1'};
 preview.onStageText({...first,phase:'start',structured:true});
 preview.onStageText({...first,phase:'delta',text:'上一调用已付费正文',structured:true});
 await preview.flush();
 const retry={...first,attempt:2,requestId:'request-2',callId:'call-2'};
 preview.onStageText({...retry,phase:'start',text:'',structured:true});
 await preview.flush();
 expect(saved.at(-1)).toMatchObject({text:'上一调用已付费正文',callId:'call-2',awaitingText:true});
 preview.onStageText({...retry,phase:'complete',text:''});
 await preview.flush();
 expect(preview.snapshot()).toMatchObject({text:'上一调用已付费正文',awaitingText:true});
 expect(saved.at(-1)).toMatchObject({text:'上一调用已付费正文'});
 preview.onStageText({...retry,phase:'delta',text:'新'});
 preview.onStageText({...retry,phase:'delta',text:'正文'});
 await preview.flush();
 expect(preview.snapshot()).toMatchObject({text:'新正文',awaitingText:false});
 expect(saved.at(-1)).toMatchObject({text:'新正文'});
});

it('never overwrites a persisted preview with an empty restart before receiving text',async()=>{
 let stored={text:'已落盘正文'} as Record<string,unknown>;
 const persist=vi.fn(async snapshot=>{stored={...snapshot};});
 const preview=createGenerationPreview({identity:{projectId:'2'},emit:vi.fn(),persist});
 const retry={stage:'source_analysis',workflowId:'workflow-1',stepId:'source_analysis-1',attempt:2,requestId:'request-2',callId:'call-1'};
 preview.onStageText({...retry,phase:'start',text:''});await preview.flush();
 preview.onStageText({...retry,phase:'complete',text:''});await preview.flush();
 expect(stored).toEqual({text:'已落盘正文'});
 expect(persist).not.toHaveBeenCalled();
 preview.onStageText({...retry,phase:'delta',text:'恢复后新正文'});await preview.flush();
 expect(stored).toMatchObject({text:'恢复后新正文',awaitingText:false});
});

it('uses the same retry preservation through the original novel wrapper',async()=>{
 const preview=createCreationPreview('novel','chapter_write-1','request-3',vi.fn());
 preview.onStageText({phase:'start',stage:'chapter_write'});
 preview.onStageText({phase:'delta',stage:'chapter_write',text:'小说已付费正文'});await preview.flush();
 preview.onStageText({phase:'start',stage:'chapter_write'});await preview.flush();
 expect(JSON.parse(putFile.mock.calls.at(-1)![2])).toMatchObject({text:'小说已付费正文',awaitingText:true});
 preview.onStageText({phase:'delta',stage:'chapter_write',text:'新小说正文'});await preview.flush();
 expect(JSON.parse(putFile.mock.calls.at(-1)![2])).toMatchObject({text:'新小说正文',awaitingText:false});
});

it.each(['worldview','outline','chapter_write-1'])('durably saves an interrupted %s response before acknowledging its formal delta',async stepId=>{
 const files=new Map<string,string>();
 let release!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;});
 putFile.mockImplementation(async (_book,path,value)=>{await held;files.set(path,value);});
 const preview=createCreationPreview('book',stepId,'interrupted-request',vi.fn());
 preview.onStageText({phase:'start',stage:stepId,callId:'partial-call',structured:stepId!=='chapter_write-1'});
 let acknowledged=false;
 const saved=Promise.resolve(preview.onStageText({phase:'delta',stage:stepId,callId:'partial-call',text:'生成中已经收到的正式内容'})).then(()=>{acknowledged=true;});
 await Promise.resolve();
 expect(acknowledged).toBe(false);
 release();await saved;
 expect(JSON.parse(files.get(`.runtime/creation-previews/${stepId}.json`)!)).toMatchObject({bookId:'book',stepId,text:'生成中已经收到的正式内容',draft:true});
 await preview.flush();
 putFile.mockReset().mockResolvedValue(undefined);
});

it('reads every saved step and original call after a retry and a fresh preview host',async()=>{
 const first=createCreationPreview('book','worldview','r1',vi.fn());
 await first.onStageText({phase:'start',stage:'worldview',callId:'first'});
 await first.onStageText({phase:'delta',stage:'worldview',callId:'first',text:'上一调用半截正式世界观'});
 await first.flush();
 const retry=createCreationPreview('book','worldview','r2',vi.fn());
 await retry.onStageText({phase:'start',stage:'worldview',callId:'second'});
 expect((await readCreationPreview('book','worldview'))?.text).toBe('上一调用半截正式世界观');
 await retry.onStageText({phase:'delta',stage:'worldview',callId:'second',text:'新的世界观草稿'});
 const next=createCreationPreview('book','outline','r3',vi.fn());
 await next.onStageText({phase:'start',stage:'summary',callId:'outline'});
 await next.onStageText({phase:'delta',stage:'summary',callId:'outline',text:'大纲生成中的正式文本'});
 expect((await readCreationPreview('book','worldview','first','r1'))?.text).toBe('上一调用半截正式世界观');
 expect((await readCreationPreview('book','worldview'))?.text).toBe('新的世界观草稿');
 expect((await readCreationPreview('book','outline'))?.text).toBe('大纲生成中的正式文本');
 expect((await readCreationPreview('book'))?.stepId).toBe('outline');
 await Promise.all([retry.flush(),next.flush()]);
});

it('continues pre-index chapter prose only from a prior attempt of the same generation', async () => {
 const first = createCreationPreview('book', 'chapter_write-4', 'wf:chapter_write-4:2', vi.fn());
 const event = {stage:'chapter_write', callId:'old', dependencyKey:'old-prompt-digest'};
 await first.onStageText({...event, phase:'start'});
 await first.onStageText({...event, phase:'delta', text:'已经写好的半章'});
 const retry = createCreationPreview('book', 'chapter_write-4', 'wf:chapter_write-4:3', vi.fn());
 const prior = ['wf:chapter_write-4:2'];
 expect((await retry.readDraft(event.stage, 'book-skill:new', prior))?.text).toBe('已经写好的半章');
 expect(await retry.readDraft(event.stage, 'book-skill:new', [])).toBeNull();
 expect(await retry.readDraft(event.stage, 'book-skill:new', ['wf:chapter_write-4:1'])).toBeNull();
 await first.onStageText({...event, phase:'complete',text:'整章'});
 expect(await retry.readDraft(event.stage, 'book-skill:new', prior)).toBeNull();
 await Promise.all([first.flush(),retry.flush()]);
});

it('reports a failed durable write and retries its latest received text on flush',async()=>{
 const persist=vi.fn().mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValue(undefined);
 const preview=createGenerationPreview({identity:{bookId:'book',stepId:'outline'},emit:vi.fn(),persist});
 await preview.onStageText({phase:'start',stage:'summary'});
 await expect(preview.onStageText({phase:'delta',stage:'summary',text:'已收到正文'})).rejects.toThrow('storage unavailable');
 await preview.flush();
 expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({text:'已收到正文',draft:true}),true);
});

it('restores only the same stage and generation input while retaining the old draft after rework',async()=>{
 const first=createCreationPreview('book','outline','request-1',vi.fn());
 await first.onStageText({phase:'start',stage:'summary',callId:'old',dependencyKey:'generation-1'});
 await first.onStageText({phase:'delta',stage:'summary',callId:'old',dependencyKey:'generation-1',structured:true,text:'{"storyOverview":"原构建半截'});
 const restarted=createCreationPreview('book','outline','request-2',vi.fn());
 expect(await restarted.readDraft('summary','generation-1')).toMatchObject({text:'{"storyOverview":"原构建半截',structured:true});
 expect(await restarted.readDraft('summary','generation-2')).toBeNull();
 expect(await restarted.readDraft('character','generation-1')).toBeNull();
 await restarted.onStageText({phase:'start',stage:'summary',callId:'new',dependencyKey:'generation-2'});
 await restarted.onStageText({phase:'delta',stage:'summary',callId:'new',dependencyKey:'generation-2',structured:true,text:'{"storyOverview":"重做中的新稿'});
 expect((await restarted.readDraft('summary','generation-1'))?.text).toBe('{"storyOverview":"原构建半截');
 await Promise.all([first.flush(),restarted.flush()]);
});

function controlledWrite() {
 let resolve!:()=>void,reject!:(reason:unknown)=>void;
 const promise=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});
 void promise.catch(()=>undefined);
 return {promise,resolve,reject};
}

it('writes each received delta to its call record without rewriting three preview mirrors',async()=>{
 const preview=createCreationPreview('book','outline','mirror-request',vi.fn());
 const identity={stage:'summary',callId:'durable-call',dependencyKey:'generation'};
 for(const text of ['甲','乙','丙'])await preview.onStageText({...identity,phase:'delta',text});
 expect(putFile).toHaveBeenCalledTimes(6);
 expect((await readCreationPreview('book','outline'))?.text).toBe('甲乙丙');
 expect((await readCreationPreview('book'))?.text).toBe('甲乙丙');
 expect((await preview.readDraft('summary','generation'))?.text).toBe('甲乙丙');
 expect(JSON.parse(files.get('.runtime/creation-previews/outline.json')!)).toHaveProperty('previewRecord');
 await preview.flush();
 const writes=putFile.mock.calls.length;
 await preview.flush();
 expect(putFile).toHaveBeenCalledTimes(writes);
});

it('coalesces only queued snapshots of the same call and acknowledges their durable accumulated text',async()=>{
 const held=controlledWrite(),stored:Record<string,unknown>[]=[],persist=vi.fn(async snapshot=>{stored.push(snapshot);if(stored.length===1)await held.promise;});
 const preview=createGenerationPreview({identity:{bookId:'book'},emit:vi.fn(),persist});
 const identity={stage:'chapter_write',callId:'first'};
 const first=preview.onStageText({...identity,phase:'delta',text:'甲'});
 await setImmediate();
 let acknowledged=false;
 const second=preview.onStageText({...identity,phase:'delta',text:'乙'}).then(()=>{acknowledged=true;});
 const third=preview.onStageText({...identity,phase:'delta',text:'丙'});
 expect(acknowledged).toBe(false);
 held.resolve();await Promise.all([first,second,third]);
 expect(persist).toHaveBeenCalledTimes(2);
 expect(stored.map(snapshot=>snapshot.text)).toEqual(['甲','甲乙丙']);
 await preview.flush();
});

it('does not replace a prior paid call when a new call record fails and retries only storage on flush',async()=>{
 const preview=createCreationPreview('book','worldview','request',vi.fn());
 await preview.onStageText({phase:'complete',stage:'worldview',callId:'old',text:'已保存原稿'});
 const storageError=new Error('new call storage unavailable');
 putFile.mockRejectedValueOnce(storageError);
 await expect(preview.onStageText({phase:'delta',stage:'worldview',callId:'new',text:'新收到文本'})).rejects.toBe(storageError);
 expect((await readCreationPreview('book','worldview'))?.text).toBe('已保存原稿');
 expect((await readCreationPreview('book','worldview','old','request'))?.text).toBe('已保存原稿');
 await preview.flush();
 expect((await readCreationPreview('book','worldview'))?.text).toBe('新收到文本');
 expect((await readCreationPreview('book','worldview','old','request'))?.text).toBe('已保存原稿');
});

it('retains the last queued snapshot of every call across a call switch',async()=>{
 const held=controlledWrite(),stored:Record<string,unknown>[]=[],persist=vi.fn(async snapshot=>{stored.push(snapshot);if(stored.length===1)await held.promise;});
 const preview=createGenerationPreview({identity:{bookId:'book'},emit:vi.fn(),persist});
 const first=preview.onStageText({phase:'delta',stage:'summary',callId:'first',text:'甲'});
 await setImmediate();
 const second=preview.onStageText({phase:'delta',stage:'summary',callId:'first',text:'乙'});
 const next=preview.onStageText({phase:'delta',stage:'summary',callId:'second',text:'新调用'});
 held.resolve();await Promise.all([first,second,next]);
 expect(stored.map(snapshot=>[snapshot.callId,snapshot.text])).toEqual([['first','甲'],['first','甲乙'],['second','新调用']]);
 await preview.flush();
});

it('saves an aborted call as a paid fact without replacing a newer execution head or publishing its text',async()=>{
 const controller=new AbortController(),held=controlledWrite(),oldBroadcast=vi.fn();
 const old=createCreationPreview('book','worldview','old-request',oldBroadcast,{signal:controller.signal});
 const oldWrite=putFile.getMockImplementation()!;
 putFile.mockImplementation(async (book,path,value)=>{
  if(JSON.parse(value).callId==='old-call')await held.promise;
  return oldWrite(book,path,value);
 });
 const pending=old.onStageText({phase:'delta',stage:'worldview',callId:'old-call',text:'旧执行已付费文本'});
 await setImmediate();
 controller.abort();
 const current=createCreationPreview('book','worldview','new-request',vi.fn());
 await current.onStageText({phase:'complete',stage:'worldview',callId:'new-call',text:'当前执行正文'});
 held.resolve();await pending;await old.flush();
 expect((await readCreationPreview('book','worldview'))?.text).toBe('当前执行正文');
 expect((await readCreationPreview('book','worldview','old-call','old-request'))?.text).toBe('旧执行已付费文本');
 expect(oldBroadcast).not.toHaveBeenCalled();
});

it('saves the authoritative call before its heads and emits only after all new heads are durable',async()=>{
 const gates=Array.from({length:4},controlledWrite),broadcast=vi.fn();
 putFile.mockImplementation(async (_book,path,value)=>{
  const index=putFile.mock.calls.length-1;
  if(index<gates.length)await gates[index]!.promise;
  files.set(path,value);
 });
 const preview=createCreationPreview('book','chapter_plan','parallel-request',broadcast);
 let acknowledged=false;
 const saved=preview.onStageText({phase:'complete',stage:'catalog',callId:'parallel-call',dependencyKey:'generation-1',text:'正式卷目录草稿'})
  .then(()=>{acknowledged=true;});
 try {
  await vi.waitFor(()=>expect(putFile).toHaveBeenCalledTimes(1));
  expect(acknowledged).toBe(false);expect(broadcast).not.toHaveBeenCalled();
  gates[0]!.resolve();
  await vi.waitFor(()=>expect(putFile).toHaveBeenCalledTimes(4));
  expect(new Set(putFile.mock.calls.map(call=>call[1])).size).toBe(4);
  expect(acknowledged).toBe(false);expect(broadcast).not.toHaveBeenCalled();
  gates[3]!.resolve();gates[1]!.resolve();await setImmediate();
  expect(acknowledged).toBe(false);expect(broadcast).not.toHaveBeenCalled();
  gates[2]!.resolve();await saved;
  expect(files.size).toBe(4);
  expect(broadcast).toHaveBeenCalledExactlyOnceWith('creation-loop:text',expect.objectContaining({text:'正式卷目录草稿',draft:true}));
 } finally {for(const gate of gates)gate.resolve();await saved.catch(()=>undefined);}
});

it('waits for every failed mirror before rejecting its first original reason or starting the next snapshot',async()=>{
 const gates=Array.from({length:4},controlledWrite),broadcast=vi.fn(),order:string[]=[];
 const firstReason={source:'call-key',message:'first original failure'},laterReason=new Error('dependency-key failure');
 putFile.mockImplementation(async (_book,path,value)=>{
  const index=putFile.mock.calls.length-1,text=JSON.parse(value).text as string;
  order.push(`start:${text}`);
  try {if(index<gates.length)await gates[index]!.promise;files.set(path,value);}
  finally {order.push(`settled:${index}`);}
 });
 const preview=createCreationPreview('book','chapter_plan','failure-request',broadcast),identity={stage:'catalog',callId:'same-call',dependencyKey:'generation-1'};
 let firstSettled=false;
 const first=preview.onStageText({...identity,phase:'complete',text:'旧快照'}).then(()=>undefined,error=>error).finally(()=>{firstSettled=true;});
 await setImmediate();
 gates[0]!.resolve();await vi.waitFor(()=>expect(putFile).toHaveBeenCalledTimes(4));
 const second=preview.onStageText({...identity,phase:'complete',text:'新快照'}).then(()=>undefined,error=>error);
 try {
  gates[2]!.reject(laterReason);gates[1]!.reject(firstReason);await setImmediate();
  expect(firstSettled).toBe(false);
  expect(order).not.toContain('start:新快照');expect(broadcast).not.toHaveBeenCalled();
  expect(firstSettled).toBe(false);
  gates[3]!.resolve();expect(await first).toBe(firstReason);expect(await second).toBeUndefined();
  expect(order.indexOf('start:新快照')).toBeGreaterThan(Math.max(...[0,1,2,3].map(index=>order.indexOf(`settled:${index}`))));
  expect([...files.values()].every(value=>JSON.parse(value).text==='新快照')).toBe(true);
  expect(broadcast).toHaveBeenCalledExactlyOnceWith('creation-loop:text',expect.objectContaining({text:'新快照'}));
 } finally {for(const gate of gates)gate.resolve();await Promise.allSettled([first,second]);}
});

it('drains every failed preview write and preserves a local sink error without repeating the paid HTTP request',async()=>{
 const gates=Array.from({length:4},controlledWrite),broadcast=vi.fn(),storageError=new Error('S3 preview write unavailable');
 putFile.mockImplementation(async (_book,path,value)=>{
  const index=putFile.mock.calls.length-1;
  if(index<gates.length)await gates[index]!.promise;
  files.set(path,value);
 });
 const fetchMock=vi.fn(async()=>new Response([
  `data: ${JSON.stringify({choices:[{delta:{content:'已付费正式目录'},finish_reason:'stop'}]})}\n\n`,'data: [DONE]\n\n',
 ].join(''),{headers:{'content-type':'text/event-stream'}}));
 vi.stubGlobal('fetch',fetchMock);
 const client:LLMClient={provider:'openai',service:'custom',configSource:'studio',apiFormat:'chat',stream:true,_apiKey:'fixture',
  _piModel:{id:'preview-test',name:'preview-test',api:'openai-completions',provider:'openai',baseUrl:'https://gateway.example/v1',reasoning:false,input:['text'],contextWindow:128000,maxTokens:8192,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}},
  defaults:{temperature:0.7,maxTokens:8192,thinkingBudget:0,extra:{}}};
 const preview=createCreationPreview('book','chapter_plan','paid-request',broadcast);
 let settled=false;
 const pending=chatCompletion(client,'preview-test',[{role:'user',content:'生成目录'}],{
  onTextDelta:text=>preview.onStageText({phase:'delta',stage:'catalog',callId:'paid-call',dependencyKey:'generation-1',text}),
 }).catch(error=>error).finally(()=>{settled=true;});
 try {
  await vi.waitFor(()=>expect(putFile).toHaveBeenCalledTimes(1));
  gates[0]!.resolve();
  await vi.waitFor(()=>expect(putFile).toHaveBeenCalledTimes(4));
  gates[1]!.reject(storageError);await setImmediate();
  expect(settled).toBe(false);expect(broadcast).not.toHaveBeenCalled();
  for(const gate of gates.slice(2))gate.resolve();
  const result=await pending;
  expect(result.cause).toBe(storageError);expect(isRetryableLLMError(result)).toBe(false);
  expect(fetchMock).toHaveBeenCalledOnce();
 } finally {for(const gate of gates)gate.resolve();await pending;}
});
