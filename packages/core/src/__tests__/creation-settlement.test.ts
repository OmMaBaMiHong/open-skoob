import {expect,it,vi} from 'vitest';
import {join} from 'node:path';
import {settleCreationChapter,settleChapterOnAuthorRequest} from '../agents/creation-settlement.js';
import {WriterAgent} from '../agents/writer.js';
import {StateValidatorAgent} from '../agents/state-validator.js';
import {getBookPersistence} from '../state/book-persistence.js';
import {parseChapterChanges} from '../agents/chapter-changes.js';
import {createChapterCheckpoints} from '../creation-loop/chapter-checkpoints.js';
import {bookFs} from '../state/book-fs.js';
vi.mock('../agents/writer.js',()=>({WriterAgent:vi.fn()}));
vi.mock('../agents/state-validator.js',()=>({StateValidatorAgent:vi.fn()}));
vi.mock('../agents/rules-reader.js',()=>({readGenreProfile:vi.fn().mockResolvedValue({profile:{numericalSystem:false}})}));
it('saves prose with missing metadata without calling an observer, reflector, validator or repair model',async()=>{
 const persistence=getBookPersistence();
 await persistence.saveBook({id:'single-response-settlement',title:'书',genre:'fantasy',language:'zh'} as never);
 await persistence.putFile('single-response-settlement','story/current_state.md','旧状态');
 const settleChapterState=vi.fn().mockRejectedValue(new Error('must not call a settlement model'));
 const repairChapterProfiles=vi.fn(); const validate=vi.fn(); const saveChapter=vi.fn();
 vi.mocked(WriterAgent).mockImplementation(()=>({settleChapterState,repairChapterProfiles,saveChapter}) as never);
 vi.mocked(StateValidatorAgent).mockImplementation(()=>({validate}) as never);
 const result=await settleCreationChapter({projectRoot:'/tmp'} as never,{bookId:'single-response-settlement',chapterNumber:1,title:'章',content:'短正文',chapterIntent:'章纲'});
 expect(settleChapterState).not.toHaveBeenCalled();
 expect(repairChapterProfiles).not.toHaveBeenCalled();
 expect(validate).not.toHaveBeenCalled();
 expect(saveChapter).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({content:'短正文'}),false,'zh',{skipStateFiles:true});
 expect(result.profileChanges).toEqual([]);
 expect(await persistence.readFile('single-response-settlement','story/current_state.md')).toBe('旧状态');
});
it('does not report valid profile fields as failed just because relations or state metadata are missing',async()=>{
 const persistence=getBookPersistence();await persistence.saveBook({id:'separate-metadata-warnings',title:'书',genre:'fantasy',language:'zh'} as never);
 const content='姐姐接过钥匙。';
 const changes=parseChapterChanges(content+'<CHAPTER_CHANGES_JSON>'+JSON.stringify({profiles:[{ref:'profile:sister',fields:{bio:'姐姐守宅并接过钥匙。'},evidence:[{field:'bio',quote:'姐姐接过钥匙'}]}]})+'</CHAPTER_CHANGES_JSON>',{chapterNumber:1,profiles:[{uid:'sister',name:'姐姐',bio:'姐姐守宅。'}]});
 vi.mocked(WriterAgent).mockImplementation(()=>({saveChapter:vi.fn()}) as never);
 const result=await settleCreationChapter({projectRoot:'/tmp'} as never,{bookId:'separate-metadata-warnings',chapterNumber:1,title:'钥匙',content,chapterIntent:'章纲',changes});
 expect(result.profileChanges).toEqual([expect.objectContaining({uid:'sister',fields:{bio:'姐姐守宅并接过钥匙。'}})]);
 expect(result.profileSyncError).toBeUndefined();expect(result.warnings.join(' ')).toContain('关系变化未提供');
});
it('settles and validates final prose; failed validation delivers the chapter but never overwrites state (2026-10-15 老板裁决)',async()=>{
 const persistence=getBookPersistence();
 await persistence.saveBook({id:'settlement-book',title:'书',genre:'fantasy',language:'zh'} as never);
 await persistence.putFile('settlement-book','story/current_state.md','旧状态');
 const settleChapterState=vi.fn().mockResolvedValue({updatedState:'新状态',updatedHooks:'伏笔',workflowUsage:{tokens:3,costUsd:0}});
 const saveChapter=vi.fn();const saveNewTruthFiles=vi.fn();const validate=vi.fn().mockResolvedValueOnce({passed:false,warnings:[{description:'缺少依据'}]}).mockResolvedValue({passed:true});
 vi.mocked(WriterAgent).mockImplementation(()=>({settleChapterState,saveChapter,saveNewTruthFiles}) as never);
 vi.mocked(StateValidatorAgent).mockImplementation(()=>({validate}) as never);
 const progress=vi.fn();
 const input={bookId:'settlement-book',chapterNumber:1,title:'章',content:'最终正文',chapterIntent:'当前章纲'};
 // 校验 FAIL:正文照存(降级保存,状态档案不动),明示用户,不再拒绝。
 await settleChapterOnAuthorRequest({projectRoot:'/tmp',onExecutionProgress:progress} as never,input);
 expect(saveChapter).toHaveBeenCalledTimes(1);
 expect(saveChapter).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({content:'最终正文'}),false,'zh',{skipStateFiles:true});
 expect(saveNewTruthFiles).not.toHaveBeenCalled();
 await expect(persistence.readFile('settlement-book','story/current_state.md')).resolves.toBe('旧状态');
 expect(progress).toHaveBeenCalledWith(expect.objectContaining({stage:'state-validator',status:'done',message:expect.stringContaining('缺少依据')}));
 progress.mockClear();
 // 校验 PASS:全量保存,状态档案正常入账。
 await settleChapterOnAuthorRequest({projectRoot:'/tmp',onExecutionProgress:progress} as never,input);
 expect(saveChapter).toHaveBeenCalledTimes(2);
 expect(saveChapter).toHaveBeenLastCalledWith(expect.anything(),expect.anything(),false,'zh',{skipStateFiles:false});
 expect(saveNewTruthFiles).toHaveBeenCalledTimes(1);
 expect(progress.mock.calls.map(([event])=>`${event.stage}:${event.status}`)).toEqual(["settler:running","settler:done","state-validator:running","state-validator:done","save:running","save:done"]);
 expect(settleChapterState).toHaveBeenCalledWith(expect.objectContaining({content:'最终正文',chapterIntent:'当前章纲'}));
});

it.each(['settler', 'validator'])('preserves prose when %s is unavailable without claiming state was saved', async stage => {
 const persistence = getBookPersistence();
 const bookId = `settlement-error-${stage}`;
 await persistence.saveBook({id:bookId,title:'书',genre:'fantasy',language:'zh'} as never);
 await persistence.putFile(bookId,'story/current_state.md','旧状态');
 const settled = {chapterNumber:1,title:'章',content:'原正文',updatedState:'新状态',updatedHooks:'伏笔'};
 const settleChapterState = stage === 'settler' ? vi.fn().mockRejectedValue(new Error('503 unavailable')) : vi.fn().mockResolvedValue(settled);
 const validate = vi.fn().mockRejectedValue(new Error('503 unavailable'));
 const saveChapter = vi.fn(); const saveNewTruthFiles = vi.fn(); const progress = vi.fn();
 vi.mocked(WriterAgent).mockImplementation(()=>({settleChapterState,saveChapter,saveNewTruthFiles}) as never);
 vi.mocked(StateValidatorAgent).mockImplementation(()=>({validate}) as never);
 await expect(settleChapterOnAuthorRequest({projectRoot:'/tmp',onExecutionProgress:progress} as never,
   {bookId,chapterNumber:1,title:'章',content:'最终正文',chapterIntent:'章纲'})).resolves.toMatchObject({settled:true});
 expect(saveChapter).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({content:'最终正文',chapterNumber:1,title:'章'}),false,'zh',{skipStateFiles:true});
 expect(saveNewTruthFiles).not.toHaveBeenCalled();
 expect(progress.mock.calls.at(-1)?.[0].message).toContain('本次状态档案未更新');
 expect(await persistence.readFile(bookId,'story/current_state.md')).toBe('旧状态');
});

it('does not turn cancellation into successful chapter delivery', async () => {
 const persistence = getBookPersistence();
 await persistence.saveBook({id:'settlement-cancel',title:'书',genre:'fantasy',language:'zh'} as never);
 const controller = new AbortController(); const saveChapter = vi.fn();
 vi.mocked(WriterAgent).mockImplementation(()=>({saveChapter,settleChapterState:async()=>{controller.abort();throw controller.signal.reason;}}) as never);
 await expect(settleChapterOnAuthorRequest({projectRoot:'/tmp',signal:controller.signal} as never,
   {bookId:'settlement-cancel',chapterNumber:1,title:'章',content:'正文',chapterIntent:'章纲'})).rejects.toMatchObject({name:'AbortError'});
 expect(saveChapter).not.toHaveBeenCalled();
});

it('overwrites a foreign write on retry via the draft row (2026-10-27 打更人 regression, 2026-10-29 草稿行裁决)', async () => {
 const persistence = getBookPersistence();
 const bookId = 'commit-conflict-replan';
 await persistence.saveBook({id:bookId,title:'书',genre:'fantasy',language:'zh'} as never);
 const content='正文第一段。';
 const changes=parseChapterChanges(content+'<CHAPTER_CHANGES_JSON>'+JSON.stringify({
   runtimeStateDelta:{chapter:1,currentStatePatch:{},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[],chapterSummary:{chapter:1,title:'章',characters:'甲',events:'事',stateChanges:'无',hookActivity:'无'}},
 })+'</CHAPTER_CHANGES_JSON>',{chapterNumber:1,profiles:[]});
 expect(changes.present).toBe(true);
 // saveChapter 按真实行为落章节文件:运行状态的耐久进度(章节文件+索引)依赖它。
 const saveChapter=vi.fn(async(bookDir:string,output:{content:string})=>{
   await bookFs.writeFile(join(bookDir,'chapters','0001_章.md'),`# 第1章 章\n${output.content}`,'utf-8');
 });
 vi.mocked(WriterAgent).mockImplementation(()=>({saveChapter}) as never);
 vi.mocked(StateValidatorAgent).mockImplementation(()=>({validate:vi.fn()}) as never);
 const request={bookId,chapterNumber:1,title:'章',content,chapterIntent:'章纲',changes};
 // 第一次结算:正常落盘,伏笔池是投影渲染的表格。
 await expect(settleCreationChapter({projectRoot:'/tmp'} as never,request)).resolves.toMatchObject({settled:true});
 const settled=await persistence.readFile(bookId,'story/pending_hooks.md');
 expect(settled?.startsWith('# 伏笔池')).toBe(true);
 // 计划外真实写入(如落盘兜底重放旧步骤产出)盖掉伏笔池——旧机制在此永久冲突死锁。
 await persistence.putFile(bookId,'story/pending_hooks.md','超品大劫倒计时三个月\n姬白晴血脉真相未明\n');
 // 草稿行机制:重试直接重渲染整份覆盖,不比对 before、不可能冲突。
 await expect(settleCreationChapter({projectRoot:'/tmp'} as never,request)).resolves.toMatchObject({settled:true});
 const healed=await persistence.readFile(bookId,'story/pending_hooks.md');
 expect(healed?.startsWith('# 伏笔池')).toBe(true);
 // 再来一次仍然稳定(幂等整份重写)。
 await expect(settleCreationChapter({projectRoot:'/tmp'} as never,request)).resolves.toMatchObject({settled:true});
 expect((await persistence.readFile(bookId,'story/pending_hooks.md'))?.startsWith('# 伏笔池')).toBe(true);
});
