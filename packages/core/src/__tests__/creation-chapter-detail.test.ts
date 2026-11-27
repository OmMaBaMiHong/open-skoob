import {beforeEach,expect,it,vi} from 'vitest';
import {ensureCreationChapterOutline} from '../agents/creation-chapter-detail.js';
import {chatCompletion} from '../llm/provider.js';
vi.mock('../llm/provider.js',()=>({chatCompletion:vi.fn()}));
const {files}=vi.hoisted(()=>({files:new Map<string,string>()}));
vi.mock('../state/book-persistence.js',()=>({getBookPersistence:()=>({readFile:vi.fn(async (_book:string,path:string)=>files.get(path) ?? '上章已破门'),putFile:vi.fn(async (_book:string,path:string,content:string)=>{files.set(path,content);})})}));
beforeEach(()=>{files.clear();vi.mocked(chatCompletion).mockReset();});
it('uses the confirmed title when the model changes punctuation instead of regenerating valid scenes',async()=>{
 const signal=new AbortController().signal;
 vi.mocked(chatCompletion).mockResolvedValue({content:JSON.stringify({chapter_num:2,title:'第二章：守城',scenes:[{content:'守城付出代价'}]}),usage:{totalTokens:12}} as never);
 const result=await ensureCreationChapterOutline({client:{},model:'test',projectRoot:'/tmp'} as never,{bookId:'b',chapterNumber:2,cyclePlan:{active_chapter:{chapter_num:2,title:'守城'}},signal});
 expect(result.cyclePlan.active_chapter).toMatchObject({chapter_num:2,title:'守城',scenes:[{content:'守城付出代价'}]});
 expect(chatCompletion).toHaveBeenCalledOnce();
});
it('preserves the full opening outline and expands only a later chapter from its confirmed directory',async()=>{
 const signal=new AbortController().signal;
 const context={client:{},model:'test',projectRoot:'/tmp'} as never;
 const opening={active_chapter:{chapter_num:1,title:'入城',scenes:[{content:'到城门'}]}};
 expect((await ensureCreationChapterOutline(context,{bookId:'b',chapterNumber:1,cyclePlan:opening,signal})).cyclePlan).toBe(opening);
 expect(chatCompletion).not.toHaveBeenCalled();
 vi.mocked(chatCompletion).mockResolvedValueOnce({content:JSON.stringify({chapter_num:2,title:'守城',scenes:[]}),usage:{totalTokens:3}} as never)
 .mockResolvedValueOnce({content:JSON.stringify({chapter_num:2,title:'守城',scenes:[{purpose:'付代价',content:'守住已打开的门'}]}),usage:{totalTokens:12}} as never);
 const result=await ensureCreationChapterOutline(context,{bookId:'b',chapterNumber:2,cyclePlan:{active_chapter:{chapter_num:2,title:'守城',summary:'守城付出代价'}},signal});
 expect(result.cyclePlan.active_chapter).toMatchObject({chapter_num:2,title:'守城',summary:'守城付出代价',scenes:[{content:'守住已打开的门'}]});
 expect(chatCompletion).toHaveBeenCalledTimes(2);
 expect(vi.mocked(chatCompletion).mock.calls[1][3]).toMatchObject({responseFormat:{type:'json_object'},signal});
});
it('invalidates an unfinished detail cache on actual pacing content changes while preserving a confirmed outline',async()=>{
 const signal=new AbortController().signal;
 const context={client:{},model:'test',projectRoot:'/tmp'} as never;
 const request={bookId:'b',chapterNumber:2,cyclePlan:{active_chapter:{chapter_num:2,title:'守城',summary:'守城付出代价'}},signal};
 vi.mocked(chatCompletion).mockResolvedValue({content:JSON.stringify({chapter_num:2,title:'守城',scenes:[{content:'守住已打开的门'}]}),usage:{totalTokens:12}} as never);
 const first=await ensureCreationChapterOutline(context,{...request,pacingGuidance:'已读取节奏A'});
 await ensureCreationChapterOutline(context,{...request,pacingGuidance:'已读取节奏A'});
 expect(chatCompletion).toHaveBeenCalledTimes(1);
 await ensureCreationChapterOutline(context,{...request,pacingGuidance:'已读取节奏B'});
 expect(chatCompletion).toHaveBeenCalledTimes(2);
 expect(vi.mocked(chatCompletion).mock.calls[1][2][1].content).toContain('已读取节奏B');
 expect((await ensureCreationChapterOutline(context,{...request,cyclePlan:first.cyclePlan,pacingGuidance:'已读取节奏C'})).cyclePlan).toBe(first.cyclePlan);
 expect(chatCompletion).toHaveBeenCalledTimes(2);
});
