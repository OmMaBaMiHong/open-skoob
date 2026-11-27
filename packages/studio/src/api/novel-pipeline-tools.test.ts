import {expect,it,vi} from 'vitest';
import {createNovelPipelineTools,type NovelPipelineToolsDeps} from './novel-pipeline-tools.js';
import { GeneralAgentError } from '@skoob/core/db';
const snapshot={status:'failed',currentStepId:'outline',steps:[{id:'worldview',status:'confirmed',output:{}},{id:'outline',status:'failed',error:'character 林渡 output is not valid JSON'},{id:'chapter_plan-1',status:'pending'},{id:'chapter_write-1',status:'pending'}]};
function setup(){const regenerate=vi.fn().mockResolvedValue({ok:true});const deps={startBuild:vi.fn(),readBookState:async()=>({loopId:'loop',status:'failed',error:'历史错误'}),service:{status:()=>snapshot,advance:vi.fn(),review:vi.fn()},regenerate} as NovelPipelineToolsDeps;return {regenerate,tools:createNovelPipelineTools(deps)};}
it('continues the requested regeneration with a notice when an optional skill is unavailable', async()=>{
 const {regenerate}=setup();
 const deps={startBuild:vi.fn(),readBookState:async()=>({loopId:'loop'}),service:{status:()=>snapshot},regenerate,
   readSkill:async()=>{throw new GeneralAgentError('SKILL_NOT_FOUND','技能不存在',404);}} as unknown as NovelPipelineToolsDeps;
 const result=await createNovelPipelineTools(deps).find(t=>t.name==='novel_pipeline_regenerate')!.execute('missing',{bookId:'book',stepId:'chapter_write-1',feedback:'原来的修改意见',skillRefs:[{assetId:'41',version:2}]});
 expect(regenerate).toHaveBeenCalledWith(expect.objectContaining({feedback:'原来的修改意见'}));
 expect(JSON.stringify(result)).toContain('暂不可用，已跳过');
});
it('passes only model-requested skill packages to the actual regeneration stage', async()=>{
 const {regenerate}=setup();
 const readSkill=vi.fn(async(ref:{assetId:string;version:number})=>({...ref,packageHash:'a'.repeat(64),manifest:{name:'用户去AI文',body:'用户规则：保留未命中句。'}}));
 const deps={startBuild:vi.fn(),readBookState:async()=>({loopId:'loop'}),service:{status:()=>snapshot},regenerate,readSkill} as unknown as NovelPipelineToolsDeps;
 const tool=createNovelPipelineTools(deps).find(t=>t.name==='novel_pipeline_regenerate')!;
 await tool.execute('without',{bookId:'book',stepId:'chapter_write-1',feedback:'改写'});
 expect(readSkill).not.toHaveBeenCalled();
 await tool.execute('chosen',{bookId:'book',stepId:'chapter_write-1',feedback:'改写',skillRefs:[{assetId:'41',version:2},{assetId:'41',version:2}]});
 expect(readSkill).toHaveBeenCalledExactlyOnceWith({assetId:'41',version:2});
 expect(regenerate.mock.calls[1]![0].feedback).toContain('保留未命中句');
 expect(regenerate.mock.calls[1]![0].feedback).toContain('41');
});
it('renames the active book without requiring a workflow',async()=>{
 const renameBook=vi.fn(async(bookId:string,title:string)=>({bookId,title}));
 const readBookState=vi.fn(async()=>({}));
 const deps={...setup(),activeBookId:'黑巫师',renameBook,readBookState,service:{status:vi.fn(),advance:vi.fn(),review:vi.fn()}} as unknown as NovelPipelineToolsDeps;
 const tool=createNovelPipelineTools(deps).find(t=>t.name==='rename_book');
 expect(tool).toBeDefined();
 const result=await tool!.execute('rename',{title:' 深渊黑巫师 '});
 expect(renameBook).toHaveBeenCalledExactlyOnceWith('黑巫师','深渊黑巫师');
 expect(JSON.stringify(result)).toContain('黑巫师');
 expect(readBookState).not.toHaveBeenCalled();
 await expect(tool!.execute('empty',{title:'  '})).rejects.toThrow('书名');
 await expect(tool!.execute('mother',{bookId:'mother',title:'新名'})).rejects.toThrow('当前书');
 expect(renameBook).toHaveBeenCalledTimes(1);
});
it.each(['novel_pipeline_status','novel_pipeline_advance','novel_pipeline_regenerate','novel_pipeline_confirm','novel_pipeline_derive'])(
 'rejects the mother ID before %s reads or mutates a workflow',async name=>{
 const {tools:_,...base}=setup();const readBookState=vi.fn(async()=>({loopId:'loop'}));
 const deps={...base,activeBookId:'黑巫师',readBookState,service:{status:vi.fn(),advance:vi.fn(),review:vi.fn()}} as unknown as NovelPipelineToolsDeps;
 const tool=createNovelPipelineTools(deps).find(t=>t.name===name)!;
 await expect(tool.execute('wrong',{bookId:'mother',loopId:'loop',stepId:'intent',entityName:'组织'})).rejects.toThrow('当前书');
 expect(readBookState).not.toHaveBeenCalled();
});
it('rejects a loop from another book even when the book ID matches',async()=>{
 const review=vi.fn();const deps={activeBookId:'黑巫师',readBookState:async()=>({loopId:'correct'}),service:{review,status:vi.fn()}} as unknown as NovelPipelineToolsDeps;
 await expect(createNovelPipelineTools(deps).find(t=>t.name==='novel_pipeline_confirm')!.execute('wrong',{bookId:'黑巫师',loopId:'mother-loop',stepId:'intent'})).rejects.toThrow('任务流');
 expect(review).not.toHaveBeenCalled();
});
it('reports the current step error and actual pending step IDs',async()=>{
 const {tools}=setup();const result=await tools.find(t=>t.name==='novel_pipeline_status')!.execute('test',{bookId:'book'});
 const text=JSON.stringify(result);expect(text).toContain('林渡');expect(text).not.toContain('历史错误');expect(text).toContain('chapter_plan-1');expect(text).toContain('novel_pipeline_advance');
});
it('rejects nonexistent character before invoking a regeneration and reports valid IDs',async()=>{
 const {tools,regenerate}=setup();const tool=tools.find(t=>t.name==='novel_pipeline_regenerate')!;
 expect(tool.description).not.toContain('/ character /');
 await expect(tool.execute('test',{bookId:'book',stepId:'character'})).rejects.toThrow('chapter_plan-1');expect(regenerate).not.toHaveBeenCalled();
});
it('uses the actual dynamic chapter step ID',async()=>{
 const {tools,regenerate}=setup();await tools.find(t=>t.name==='novel_pipeline_regenerate')!.execute('test',{bookId:'book',stepId:'chapter_plan-1'});
 expect(regenerate).toHaveBeenCalledWith(expect.objectContaining({stepId:'chapter_plan-1'}));
});
it('reports interrupted initialization without starting work from a read-only status call', async () => {
 const recoverWorkflow=vi.fn(async()=>({status:'awaiting_review',currentStepId:'worldview',steps:[]}));
 const deps={readBookState:async()=>({loopId:'loop',status:'starting'}),
 service:{status:()=>{throw new Error('Workflow loop not found.');}},recoverWorkflow} as unknown as NovelPipelineToolsDeps;
 const result=await createNovelPipelineTools(deps).find(t=>t.name==='novel_pipeline_status')!.execute('test',{bookId:'book'});
 expect(recoverWorkflow).not.toHaveBeenCalled();
 expect(JSON.stringify(result)).toContain('已确认');
 expect(JSON.stringify(result)).toContain('novel_pipeline_advance');
});
it('recovers confirmed initialization only through advance and returns its review gate', async () => {
 const recoverWorkflow=vi.fn(async()=>({status:'awaiting_review',currentStepId:'worldview',steps:[]}));
 const advance=vi.fn();
 const deps={readBookState:async()=>({loopId:'loop',status:'starting'}),
 service:{status:()=>{throw new Error('Workflow loop not found.');},advance},recoverWorkflow} as unknown as NovelPipelineToolsDeps;
 const result=await createNovelPipelineTools(deps).find(t=>t.name==='novel_pipeline_advance')!.execute('test',{bookId:'book'});
 expect(recoverWorkflow).toHaveBeenCalledExactlyOnceWith('book','loop');
 expect(advance).not.toHaveBeenCalled();
 expect(JSON.stringify(result)).toContain('worldview');
});
it('recovers a confirmed error loop only when its workflow is missing and keeps the prior error visible in status', async () => {
 const recoverWorkflow=vi.fn(async()=>({status:'awaiting_review',currentStepId:'worldview',steps:[]}));
 const deps={readBookState:async()=>({loopId:'loop',status:'error',error:'初始化中断：原任务未建成'}),
 service:{status:()=>{throw new Error('Workflow loop not found.');},advance:vi.fn()},recoverWorkflow} as unknown as NovelPipelineToolsDeps;
 const tools=createNovelPipelineTools(deps);
 const status=await tools.find(t=>t.name==='novel_pipeline_status')!.execute('test',{bookId:'book'});
 expect(JSON.stringify(status)).toContain('初始化中断：原任务未建成');
 expect(recoverWorkflow).not.toHaveBeenCalled();
 const advanced=await tools.find(t=>t.name==='novel_pipeline_advance')!.execute('test',{bookId:'book'});
 expect(recoverWorkflow).toHaveBeenCalledExactlyOnceWith('book','loop');
 expect(JSON.stringify(advanced)).toContain('worldview');
});
it.each(['starting','error','running','awaiting_review','paused','stopped'] as const)(
 'routes a missing confirmed %s workflow through controlled advance recovery', async status => {
 const recoverWorkflow=vi.fn(async()=>({status:'awaiting_review',currentStepId:'worldview',steps:[]}));
 const deps={readBookState:async()=>({loopId:'loop',status}),
 service:{status:()=>{throw new Error('Workflow loop not found.');},advance:vi.fn()},recoverWorkflow} as unknown as NovelPipelineToolsDeps;
 const tools=createNovelPipelineTools(deps);
 const statusResult=await tools.find(t=>t.name==='novel_pipeline_status')!.execute('test',{bookId:'book'});
 expect(recoverWorkflow).not.toHaveBeenCalled();
 expect(JSON.stringify(statusResult)).toContain('novel_pipeline_advance');
 const advanced=await tools.find(t=>t.name==='novel_pipeline_advance')!.execute('test',{bookId:'book'});
 expect(recoverWorkflow).toHaveBeenCalledExactlyOnceWith('book','loop');
 expect(JSON.stringify(advanced)).toContain('worldview');
 });
it('does not recover a missing unconfirmed draft workflow', async () => {
 const recoverWorkflow=vi.fn();
 const deps={readBookState:async()=>({loopId:'loop',status:'pending'}),
 service:{status:()=>{throw new Error('Workflow loop not found.');},advance:vi.fn()},recoverWorkflow} as unknown as NovelPipelineToolsDeps;
 const status=createNovelPipelineTools(deps).find(t=>t.name==='novel_pipeline_status')!;
 await expect(status.execute('test',{bookId:'book'})).rejects.toThrow('Workflow loop not found.');
 expect(recoverWorkflow).not.toHaveBeenCalled();
 });
it.each(['database unavailable','Workflow another-loop not found.'])('does not recover an unrelated or failed status query: %s', async reason => {
 const recoverWorkflow=vi.fn();
 const deps={readBookState:async()=>({loopId:'loop',status:'starting'}),
 service:{status:()=>{throw new Error(reason);}},recoverWorkflow} as unknown as NovelPipelineToolsDeps;
 await expect(createNovelPipelineTools(deps).find(t=>t.name==='novel_pipeline_advance')!.execute('test',{bookId:'book',loopId:'another-loop'})).rejects.toThrow(reason);
 expect(recoverWorkflow).not.toHaveBeenCalled();
});
