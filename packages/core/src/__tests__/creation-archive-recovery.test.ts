import { readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CreationFoundationAgent, type CreationFoundationAgentContext } from '../agents/creation-foundation.js';
import { chatCompletion } from '../llm/provider.js';
vi.mock('../llm/provider.js',async original=>({...await original<typeof import('../llm/provider.js')>(),chatCompletion:vi.fn()}));
const card={tier:'major',name:'林渡',type:'protagonist',persona:'谨慎而主动',appearance:'青衣',bio:'误入魔门的弟子',goal:'摆脱契约',conflict:'宗门追索',abilities:'驯养术',relationships:'与执事互相利用',growth:'从求生到破解契约',plot_weight:99};
const input={bookId:'archive-recovery',platform:'tomato',language:'zh',inspiration:'魔门求生',genreId:'xianxia',style:'克制',templateIds:[],targetChapters:500,chapterWordCount:2000};
const frozenSkill=readFileSync(new URL('../creation-loop/skills/角色设计-Skill.md',import.meta.url),'utf8');
const request={input,signal:new AbortController().signal,worldview:{storyFrame:'魔门求生',bookRules:'契约有效'},titleSynopsis:{title:'求生',synopsis:'破解契约'},outline:{planningLevel:'summary' as const,volumeMap:'弟子破解契约',pendingHooks:'谁写下契约'},characterNames:['林渡'],characterContext:'已确认魔门求生',characterSkillMarkdown:frozenSkill,archiveEntity:{name:'林渡',type:'人物',description:'破解契约的弟子'}};
const agent=()=>new CreationFoundationAgent({model:'test',client:{},projectRoot:'/tmp',skills:{}} as CreationFoundationAgentContext);
const response=(content:string,tokens=1)=>({content,usage:{promptTokens:1,completionTokens:tokens,totalTokens:tokens+1}});
beforeEach(()=>vi.mocked(chatCompletion).mockReset());
it('does not interpret a completed nested trajectory as the root of a truncated archive',async()=>{
 const raw=JSON.stringify({roles:[{...card,stage_trajectory:[{chapter_range:'379-393',stage_goal:'拼出因果'}]}]}).slice(0,-4)+',{"hostile_for';
 vi.mocked(chatCompletion).mockResolvedValue(response(raw));
 await expect(agent().generateCharacters(request)).rejects.toThrow('not valid JSON');
 const repair=vi.mocked(chatCompletion).mock.calls.map(call=>call[2].at(-1)!.content).find(content=>content.includes('输出校验错误'))!;
 expect(repair).toContain('not valid JSON');expect(repair).not.toContain('tier: Required');
});
it.each(['zh','en'])('scopes even a frozen full character Skill to basic outline archives (%s)',async language=>{
 vi.mocked(chatCompletion).mockResolvedValue(response(JSON.stringify({roles:[card]})));
 await agent().generateCharacters({...request,input:{...input,language}});
 const prompt=vi.mocked(chatCompletion).mock.calls[0][2].map(m=>m.content).join('\n');
 expect(prompt).not.toContain('每项必须有 big_cycle');
 expect(prompt).not.toContain('name、cast_role、story_function');
 expect(prompt).toContain('已确认魔门求生');
 expect(prompt).toMatch(/基础档案|basic archive/i);
});
it('reuses a valid confirmed worldview card without another model call',async()=>{
 vi.mocked(chatCompletion).mockResolvedValue(response(JSON.stringify({roles:[card]})));
 const result=await agent().generateCharacters({...request,worldview:{...request.worldview,roles:[card]}} as never);
 expect(result.output.roles[0]).toMatchObject(card);expect(chatCompletion).not.toHaveBeenCalled();
});
it('reuses a sparse confirmed worldview card with schema defaults',async()=>{
 vi.mocked(chatCompletion).mockResolvedValue(response(JSON.stringify({roles:[card]})));
 const result=await agent().generateCharacters({...request,worldview:{...request.worldview,roles:[{name:'林渡'}]}} as never);
 expect(result.output.roles[0]).toMatchObject({name:'林渡',persona:'',bio:''});
 expect(result.output.roles[0]).not.toHaveProperty('growth');
 expect(chatCompletion).not.toHaveBeenCalled();
});
it('continues a truncated response without shrinking the requested content',async()=>{
 vi.mocked(chatCompletion).mockResolvedValueOnce(response('{"goal":"完整',100)).mockResolvedValueOnce(response('目标"}'));
 const complete=agent() as unknown as {complete:(...args:unknown[])=>Promise<{output:unknown}>};
 const result=await complete.complete('summary',{input:{},signal:new AbortController().signal},'JSON','故事','zh',z.object({goal:z.string()}));
 expect(result.output).toEqual({goal:'完整目标'});
 const continuation=vi.mocked(chatCompletion).mock.calls[1][2].at(-1)!.content;
 expect(continuation).toContain('从截断处继续');expect(continuation).not.toContain('精简');
 expect(vi.mocked(chatCompletion).mock.calls.every(call=>!('maxTokens' in call[3]!))).toBe(true);
});

import {getBookPersistence} from '../state/book-persistence.js';
it('retains a sparse valid raw response with usage for a book without unnecessary repair',async()=>{
 const raw=JSON.stringify({roles:[{...card,bio:''}]});
 vi.mocked(chatCompletion).mockResolvedValue(response(raw));
 await agent().generateCharacters(request);
 const files=(await getBookPersistence().listFiles(input.bookId)).filter(p=>p.includes('creation-responses/'));
 expect(files).toHaveLength(1);
 const saved=await Promise.all(files.map(async p=>JSON.parse((await getBookPersistence().readFile(input.bookId,p))!)));
 expect(saved.map(s=>s.response.content)).toContain(raw);
 expect(saved.every(s=>s.stage==='character'&&s.response.usage.completionTokens===1&&s.messages.length>0)).toBe(true);
 expect(chatCompletion).toHaveBeenCalledTimes(1);
});

it('resumes a persisted summary through the real archive generator with a fresh agent',async()=>{
 const summary={storyOverview:'弟子破解契约',bigCycles:[{title:'入宗',goal:'找到契约破绽'}],entities:[{name:'林渡',type:'人物',description:'破解契约的弟子'}]};
 const current={...request,input:{...input,bookId:'real-archive-resume'}};
 vi.mocked(chatCompletion).mockResolvedValueOnce(response(JSON.stringify(summary))).mockResolvedValueOnce(response(JSON.stringify({roles:[{...card,name:'林度'}]}))).mockRejectedValueOnce(new Error('401 archive request rejected')).mockResolvedValueOnce(response(JSON.stringify({roles:[card]})));
 const first=agent();vi.spyOn(first as never,'buildCommonContext' as never).mockResolvedValue({input:current.input,text:'已确认魔门求生'} as never);
 await expect(first.generateOutline(current)).rejects.toThrow('401 archive request rejected');
 const progress=JSON.parse((await getBookPersistence().readFile(current.input.bookId,'.runtime/outline-build.json'))!);
 expect(progress).toMatchObject({done:1,total:1,charactersDone:0});expect(progress.text).toContain('找到契约破绽');
 const next=agent();vi.spyOn(next as never,'buildCommonContext' as never).mockRejectedValue(new Error('must reuse frozen context'));
 const result=await next.generateOutline(current);
 expect(result.output.roles?.[0].name).toBe('林渡');expect(chatCompletion).toHaveBeenCalledTimes(4);
 expect(JSON.parse((await getBookPersistence().readFile(current.input.bookId,'.runtime/outline-build.json'))!).buildKey).toBe(progress.buildKey);
});
