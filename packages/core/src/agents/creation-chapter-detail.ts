import { parseModelJson } from "../utils/model-json.js";
import {z} from 'zod';
import {createHash} from 'node:crypto';
import type {AgentContext} from './base.js';
import {chatCompletion} from '../llm/provider.js';
import {workflowUsageFromLLMUsage} from '../llm/usage-cost.js';
import {mergeWorkflowUsage} from '../workflow/usage.js';
import {getBookPersistence} from '../state/book-persistence.js';
import {pacingStrategyGuidance} from './strategy-packs.js';
import {getSceneBeatSpec} from '../creation-loop/skill-assembly.js';

const DetailSchema = z.object({
  chapter_num:z.coerce.number().int().positive(),title:z.string().min(1),
  scenes:z.array(z.object({content:z.string().min(1)}).passthrough()).min(1),
}).passthrough();

/** 已确认的目录固定因果与标题，仅把当前章展开为可执笔场景。 */
export async function ensureCreationChapterOutline(context:AgentContext, request:{bookId:string;chapterNumber:number;cyclePlan:Readonly<Record<string,unknown>>;signal:AbortSignal;language?:string;genreId?:string;sourceReference?:string;pacingGuidance?:string}) {
  const active=request.cyclePlan.active_chapter as Record<string,unknown> | undefined;
  if (Number(active?.chapter_num)!==request.chapterNumber) throw new Error('当前章纲编号与待写章节不一致');
  let usage={tokens:0,costUsd:0} as ReturnType<typeof workflowUsageFromLLMUsage>;
  if (Array.isArray(active?.scenes) && active.scenes.length) return {cyclePlan:request.cyclePlan,usage};
  const persistence=getBookPersistence();
  const [state,summaries]=await Promise.all([
    persistence.readFile(request.bookId,'story/current_state.md'),
    persistence.readFile(request.bookId,'story/chapter_summaries.md'),
  ]);
  const pacingBlock=request.pacingGuidance ?? pacingStrategyGuidance(request.genreId);
  // 缓存键不含模型名（2026-10-09 治理）：细纲是客观的场景规划，跨模型复用语义无损；
  // 键里掺模型会让每次换模型都作废缓存、重新烧一次生成（用户 381 事故里 28 连败的放大器）。
  // 键只认内容：节奏模板+章纲+循环+状态+摘要+语言+题材+母本素材。
  const detailKey=createHash('sha256').update(JSON.stringify({pacing:'duofan-doudou-v2',pacingBlock,active,cycle:request.cyclePlan.cycle,state,summaries,language:request.language,genre:request.genreId ?? '',source:request.sourceReference ?? ''})).digest('hex');
  const cachePath=`story/runtime/chapter-${String(request.chapterNumber).padStart(4,'0')}.detail-cache.json`;
  const cached=await persistence.readFile(request.bookId,cachePath);
  if(cached) {
    try {
      const saved=JSON.parse(cached);
      const detail=DetailSchema.parse(saved.detail);
      if(saved.key===detailKey && detail.chapter_num===request.chapterNumber && detail.title===active?.title) {
        return {cyclePlan:{...request.cyclePlan,active_chapter:{...active,...detail}},usage};
      }
    } catch { /* 仅损坏或不匹配的细纲需要重新生成，已确认目录不变。 */ }
  }
  // 节拍方法论来自「章节章纲 Skill」的「场景节拍标准」（用户可订阅覆盖）——
  // 翻几翻、beat/emotion 枚举、揭底落差这些标准不写死在本文件。
  const sceneSpec=await getSceneBeatSpec();
  const prompt=`把已确认的当前章目录细化成 active_chapter 场景章纲。只输出 JSON 对象，chapter_num/title 必须与目录完全一致，scenes 为对象数组，每项含 purpose/content/outcome，节拍与情绪按下方「场景节拍标准」执行；${pacingBlock ? `${pacingBlock}\n` : ''}补充收益与结尾钩子。不能改动目录的因果、状态锚点或提前消费后续章节。字符串语言：${request.language ?? 'zh'}。\n当前目录：${JSON.stringify(active)}\n本循环：${JSON.stringify(request.cyclePlan.cycle ?? {})}\n已发生状态：${state?.slice(0,3000) ?? ''}\n近期摘要：${summaries?.slice(-3000) ?? ''}${request.sourceReference ? `\n${request.sourceReference}\n母本素材学它怎么施压、反转、兑现；人物与设定按上面写明的二创方式处理，不照搬原文。` : ''}\n\n## 场景节拍标准\n${sceneSpec}`;
  let feedback='';
  for(let attempt=0;attempt<2;attempt++) {
    await context.onStageText?.({phase:'start',stage:'chapter_detail',label:'规划师 · 细化本章场景',structured:true});
    const response=await chatCompletion(context.client,context.model,[{role:'system',content:'You expand only the current confirmed chapter outline. Return one JSON object.'},{role:'user',content:prompt+feedback}],{
      responseFormat:{type:'json_object'},temperature:0.5,signal:request.signal,
      onTextDelta:text=>context.onStageText?.({phase:'delta',stage:'chapter_detail',text,structured:true}),
    });
    usage=mergeWorkflowUsage(usage,workflowUsageFromLLMUsage(response.usage));
    try {
      const parsed=parseModelJson(response.content) as Record<string,unknown>;
      // 章号/标题是锚点字段,模型幻觉直接纠正而不是拦整章(2026-10-15 老板裁决)。
      const detail={...DetailSchema.parse({...parsed,title:active?.title}),chapter_num:request.chapterNumber};
      await persistence.putFile(request.bookId,`story/runtime/chapter-${String(request.chapterNumber).padStart(4,'0')}.plan.md`,JSON.stringify({...active,...detail},null,2));
      await persistence.putFile(request.bookId,cachePath,JSON.stringify({key:detailKey,detail}));
      await context.onStageText?.({phase:'complete',stage:'chapter_detail',label:'本章场景已细化',structured:true,text:JSON.stringify(detail)});
      return {cyclePlan:{...request.cyclePlan,active_chapter:{...active,...detail}},usage};
    } catch(error) {
      request.signal.throwIfAborted();
      if(attempt===1) throw error;
      feedback=`\n修正输出校验错误：${error instanceof Error ? error.message : String(error)}。返回完整 JSON。`;
    }
  }
  throw new Error('当前章纲细化失败');
}
