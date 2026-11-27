import { beforeEach, expect, it, vi } from "vitest";
import { getStepSkillProtocol } from "../creation-loop/skill-assembly.js";
import { resolveStepPrompt, saveBookPromptReferences, saveTaskPromptReferences, readTaskPromptReferences } from "../creation-loop/prompt-library.js";
const f = vi.hoisted(() => ({ pins:new Map<string,unknown>(), tasks:new Map<string,unknown>(), load:vi.fn(), owner:"alice" }));
vi.mock("../llm/credential-port.js",()=>({currentUserId:()=>f.owner}));
vi.mock("../db/capability-store.js",()=>({listSubscribed:async()=>[],readCapabilityFiles:async()=>[]}));
vi.mock("../db/skill-loader.js",()=>({SkillLoader:class {loadInstructions(...args:unknown[]){return f.load(...args);}}}));
vi.mock("../db/pool.js",()=>({requirePool:()=>({})}));
vi.mock("../db/index.js",()=>({getPool:()=>({}), requirePool:()=>({}), getCachedAssets:async()=>[],getCachedContent:async()=>null,
 getPlatformConfig:async(key:string)=>key==='prompt.library.v1'?JSON.stringify({templates:[
  {id:'writing-chapter_write',business:'writing',step:'chapter_write',name:'内置',content:'旧副本',enabled:true,isDefault:true},
  {id:'style-cold',business:'style',step:'style',name:'冷峻',content:'冷峻、少对白。',enabled:true,isDefault:false},
 ],routes:[],agents:['intent','outline','episode_plan','episode_write','export'].map(step=>({id:`agent-drama-${step}`}))}):null,
 queryStrict:async(sql:string,args:unknown[])=>{
  if(sql.startsWith('SELECT slot')) return [...f.pins].filter(([k])=>k.startsWith(`${args[0]}:`)).map(([k,selection])=>({slot:k.slice(String(args[0]).length+1),selection}));
  if(sql.startsWith('INSERT INTO book_prompt_selection')) {const k=`${args[0]}:${args[1]}`;const value=JSON.parse(String(args[2]));f.pins.set(k,value);return [{selection:value}];}
  if(sql.startsWith('INSERT INTO book_prompt_task_selection')) {f.tasks.set(`${args[0]}:${args[1]}`,JSON.parse(String(args[2])));return [];}
  if(sql.startsWith('SELECT refs')) return [{refs:f.tasks.get(`${args[0]}:${args[1]}`)}];
  throw new Error(sql);
 }
}));
// Existing catalog initialization is covered by its integration suite; these
// tests exercise resolution against the same non-mutating read view.
beforeEach(()=>{f.pins.clear();f.tasks.clear();f.load.mockReset();f.owner='alice';f.load.mockImplementation(async(owner:string,assetId:string,version:number)=>{
 if(owner!=='alice')throw new Error('技能不存在或不可访问');
 return {assetId,version,manifest:{name:'对白开场',description:'正文写法',body:`版本 ${version}：用平实对白开场，不使用金句。`},resources:[{path:'references/dialogue.md'}]};
});});
it('default uses golden opening, while style supplements only expression',async()=>{
 const base=await getStepSkillProtocol('chapter_write');
 expect(base.markdown).toContain('标题之后的第一句正文必须采用黄金一句');
 const styled=await getStepSkillProtocol('chapter_write',undefined,{refs:[{kind:'prompt-template-once',id:'style-cold'}]});
 expect(styled.markdown).toContain('黄金一句');expect(styled.markdown).toContain('冷峻、少对白');
 expect(styled.markdown).toContain('覆盖正文写法中与本风格明确冲突');expect(f.load).not.toHaveBeenCalled();
});
it('explicit replacement accepts ordinary Skill packages without stage headers and preserves version on replay',async()=>{
 const refs=[{kind:'prompt-template' as const,id:'chapter-skill-42-v3'}];
 await saveBookPromptReferences('book-a',refs);
 for(let i=0;i<2;i++){
  const p=await getStepSkillProtocol('chapter_write',undefined,{bookId:'book-a'});
  expect(p.sourceSkill).toEqual({assetId:'42',version:3});expect(p.markdown).toContain('版本 3');
  expect(p.markdown).not.toContain('默认开篇要求');expect(p.markdown).toContain('references/dialogue.md');
 }
 expect(f.load).toHaveBeenLastCalledWith('alice','42',3);
 const other=await getStepSkillProtocol('chapter_write',undefined,{bookId:'book-b'});
 expect(other.sourceSkill).toBeUndefined();expect(other.markdown).toContain('黄金一句');
});
it('once-only selection survives task retry and does not replace the book preference',async()=>{
 await saveBookPromptReferences('book-a',[{kind:'prompt-template',id:'chapter-skill-42-v3'}]);
 await saveTaskPromptReferences('book-a','chapter-1',[{kind:'prompt-template-once',id:'chapter-skill-43-v2'}]);
 const refs=await readTaskPromptReferences('book-a','chapter-1');
 const once=await getStepSkillProtocol('chapter_write',undefined,{bookId:'book-a',refs});
 expect(once.sourceSkill).toEqual({assetId:'43',version:2});
 expect((await getStepSkillProtocol('chapter_write',undefined,{bookId:'book-a'})).sourceSkill).toEqual({assetId:'42',version:3});
});
it('does not expose or substitute a private Skill for another user',async()=>{
 f.owner='bob';await expect(resolveStepPrompt('writing','chapter_write',{refs:[{kind:'prompt-template-once',id:'chapter-skill-42-v3'}]})).rejects.toThrow('不可访问');
 expect(f.pins.size).toBe(0);
});
it('an explicit replacement does not load the superseded book Skill',async()=>{
 await saveBookPromptReferences('book-a',[{kind:'prompt-template',id:'chapter-skill-42-v3'}]);
 f.load.mockImplementation(async(_owner:string,assetId:string,version:number)=>{
  if(assetId==='42')throw new Error('原 Skill 已不可访问');
  return {assetId,version,manifest:{name:'新写法',description:'正文',body:'以平实对白开篇。'},resources:[]};
 });
 const current=await getStepSkillProtocol('chapter_write',undefined,{bookId:'book-a',refs:[{kind:'prompt-template-once',id:'chapter-skill-43-v2'}]});
 expect(current.sourceSkill).toEqual({assetId:'43',version:2});
});
