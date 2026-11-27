import { beforeEach, expect, it, vi } from 'vitest';
import { WriterAgent } from '../agents/writer.js';
import { createChapterCheckpoints } from '../creation-loop/chapter-checkpoints.js';

vi.mock('../agents/rules-reader.js',()=>({readGenreProfile:async()=>({profile:{name:'测试',language:'zh',chapterTypes:[],numericalSystem:false},body:''}),readBookRules:async()=>null}));
const prose='旧港已经封锁。';
const observation='<CHAPTER_OBSERVATIONS_JSON>{"entities":[{"name":"旧港","type":"Location","facts":[{"description":"已封锁","quote":"旧港已经封锁"}]}]}</CHAPTER_OBSERVATIONS_JSON>';
const reflected='=== POST_SETTLEMENT ===\n旧港封锁\n=== UPDATED_STATE ===\n旧港封锁\n=== UPDATED_HOOKS ===\n旧伏笔\n=== CHAPTER_SUMMARY ===\n封锁\n<PROFILE_CHANGES_JSON>[{"ref":"entity-1","fields":{"bio":"旧港已经封锁"},"evidence":[{"field":"bio","quote":"旧港已经封锁"}]}]</PROFILE_CHANGES_JSON>';
beforeEach(()=>vi.restoreAllMocks());
function setup() {
  const files=new Map<string,string>();
  const putFile=vi.fn(async(_book:string,path:string,value:string)=>{files.set(path,value);});
  const checkpoints=(attempt=1)=>createChapterCheckpoints({bookId:'observed-book',workflowId:'observed-workflow',stepId:'chapter_write-1',chapterNumber:1,generationRevision:'initial',attempt,signal:new AbortController().signal,
    persistence:{readFile:async(_book,path)=>files.get(path)??null,putFile}});
  const agent=new WriterAgent({projectRoot:'/fixture',model:'selected-model',client:{} as never});
  const chat=vi.spyOn(WriterAgent.prototype as never,'chat' as never);
  const readProfiles=vi.fn(async()=>[{uid:'a_port',name:'旧港',bio:'开放港口'}]);
  const request=(attempt=1)=>({book:{id:'observed-book',genre:'fantasy',language:'zh'} as never,bookDir:'/fixture/books/observed-book',chapterNumber:1,title:'封港',content:prose,modelCheckpoints:checkpoints(attempt),readProfiles});
  return {agent,chat,request,readProfiles,putFile};
}

it('uses the existing two calls for state and profile changes and includes observer usage',async()=>{
  const f=setup();
  f.chat.mockResolvedValueOnce({content:observation,usage:{promptTokens:1,completionTokens:2,totalTokens:3}} as never)
    .mockResolvedValueOnce({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never);
  const result=await f.agent.settleChapterState(f.request());
  expect(f.chat).toHaveBeenCalledTimes(2);
  expect(f.readProfiles).toHaveBeenCalledWith([{name:'旧港',type:'Location',facts:[{description:'已封锁',quote:'旧港已经封锁'}]}]);
  expect(result.profileChanges).toMatchObject([{uid:'a_port',name:'旧港',fields:{bio:'旧港已经封锁'}}]);
  expect(result.workflowUsage?.tokens).toBe(10);
  expect(result.tokenUsage?.totalTokens).toBe(10);
});

it('reuses a paid observer when the reflector fails and only retries the unfinished stage',async()=>{
  const f=setup();
  f.chat.mockResolvedValueOnce({content:observation,usage:{promptTokens:1,completionTokens:2,totalTokens:3}} as never)
    .mockRejectedValueOnce(new Error('reflector unavailable'))
    .mockResolvedValueOnce({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never);
  await expect(f.agent.settleChapterState(f.request())).rejects.toThrow('reflector unavailable');
  const result=await f.agent.settleChapterState(f.request());
  expect(f.chat).toHaveBeenCalledTimes(3);
  expect(result.profileChanges?.[0]?.uid).toBe('a_port');
  expect(result.workflowUsage?.tokens).toBe(7);
});

it('repairs only a missing profile block from paid observations without repeating prose or state extraction',async()=>{
  const f=setup();
  f.chat.mockResolvedValueOnce({content:observation,usage:{promptTokens:1,completionTokens:2,totalTokens:3}} as never)
    .mockResolvedValueOnce({content:reflected.replace(/<PROFILE_CHANGES_JSON>[\s\S]*?<\/PROFILE_CHANGES_JSON>/,''),usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never)
    .mockResolvedValueOnce({content:reflected.match(/<PROFILE_CHANGES_JSON>[\s\S]*?<\/PROFILE_CHANGES_JSON>/)![0],usage:{promptTokens:2,completionTokens:3,totalTokens:5}} as never);
  const saved=await f.agent.settleChapterState(f.request());
  expect(saved.profileSyncError).toContain('缺少档案');
  const repaired=await f.agent.repairChapterProfiles({...f.request(),observation:saved.observation,error:saved.profileSyncError,attempt:2});
  expect(f.chat).toHaveBeenCalledTimes(3);
  expect(repaired.profileChanges).toMatchObject([{uid:'a_port',fields:{bio:'旧港已经封锁'}}]);
  expect(repaired.workflowUsage.tokens).toBe(5);
});

it('reuses the paid repaired observation across attempts when only its reflector failed',async()=>{
  const f=setup();
  f.chat.mockResolvedValueOnce({content:'旧格式观察',usage:{promptTokens:1,completionTokens:2,totalTokens:3}} as never)
    .mockResolvedValueOnce({content:reflected.replace(/<PROFILE_CHANGES_JSON>[\s\S]*?<\/PROFILE_CHANGES_JSON>/,''),usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never)
    .mockResolvedValueOnce({content:observation,usage:{promptTokens:2,completionTokens:3,totalTokens:5}} as never)
    .mockRejectedValueOnce(new Error('profile reflector unavailable'))
    .mockResolvedValueOnce({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never);
  const saved=await f.agent.settleChapterState(f.request());
  const first=await f.agent.repairChapterProfiles({...f.request(2),error:saved.profileSyncError,attempt:2});
  expect(first.profileSyncError).toContain('profile reflector unavailable');
  expect(first.observation?.entities[0]?.name).toBe('旧港');
  const resumed=await f.agent.repairChapterProfiles({...f.request(3),error:saved.profileSyncError,attempt:3});
  expect(resumed.profileSyncError).toBeUndefined();
  expect(resumed.profileChanges).toMatchObject([{uid:'a_port',fields:{bio:'旧港已经封锁'}}]);
  expect(f.chat).toHaveBeenCalledTimes(5);
  expect(resumed.workflowUsage.tokens).toBe(7);
});

it('recovers the paid repaired observation fact when its completion index failed to publish',async()=>{
  const f=setup();
  f.chat.mockResolvedValueOnce({content:'旧格式观察',usage:{promptTokens:1,completionTokens:2,totalTokens:3}} as never)
    .mockResolvedValueOnce({content:reflected.replace(/<PROFILE_CHANGES_JSON>[\s\S]*?<\/PROFILE_CHANGES_JSON>/,''),usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never)
    .mockResolvedValueOnce({content:observation,usage:{promptTokens:2,completionTokens:3,totalTokens:5}} as never)
    .mockResolvedValueOnce({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never);
  const saved=await f.agent.settleChapterState(f.request());
  const persist=f.putFile.getMockImplementation()!;
  let fail=true;
  f.putFile.mockImplementation(async(book,path,value)=>{
    if(fail&&path.endsWith('/profile-repair-observer.json')) {fail=false;throw new Error('checkpoint index unavailable');}
    await persist(book,path,value);
  });
  const first=await f.agent.repairChapterProfiles({...f.request(2),error:saved.profileSyncError,attempt:2});
  expect(first.profileSyncError).toContain('checkpoint index unavailable');
  const resumed=await f.agent.repairChapterProfiles({...f.request(3),error:saved.profileSyncError,attempt:3});
  expect(resumed.profileSyncError).toBeUndefined();
  expect(resumed.profileChanges).toMatchObject([{uid:'a_port'}]);
  expect(f.chat).toHaveBeenCalledTimes(4);
  expect(resumed.workflowUsage.tokens).toBe(7);
});

it('retains usage for invalid paid repairs and retries their projection without a fixed attempt dependency',async()=>{
  const f=setup();
  f.chat.mockResolvedValueOnce({content:'旧格式观察',usage:{promptTokens:1,completionTokens:2,totalTokens:3}} as never)
    .mockResolvedValueOnce({content:reflected.replace(/<PROFILE_CHANGES_JSON>[\s\S]*?<\/PROFILE_CHANGES_JSON>/,''),usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never)
    .mockResolvedValueOnce({content:'仍然缺少结构块',usage:{promptTokens:2,completionTokens:3,totalTokens:5}} as never)
    .mockResolvedValueOnce({content:observation,usage:{promptTokens:2,completionTokens:3,totalTokens:5}} as never)
    .mockResolvedValueOnce({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never);
  const saved=await f.agent.settleChapterState(f.request());
  const first=await f.agent.repairChapterProfiles({...f.request(2),error:saved.profileSyncError,attempt:2});
  expect(first.profileSyncError).toContain('缺少结构化实体块');
  expect(first.workflowUsage.tokens).toBe(5);
  const resumed=await f.agent.repairChapterProfiles({...f.request(3),error:saved.profileSyncError,attempt:3});
  expect(resumed.profileSyncError).toBeUndefined();
  expect(resumed.workflowUsage.tokens).toBe(12);
  expect(f.chat).toHaveBeenCalledTimes(5);
});

it('reuses valid paid reflector fields with their original before values after current profiles change',async()=>{
  const f=setup();
  f.chat.mockResolvedValueOnce({content:observation,usage:{promptTokens:1,completionTokens:2,totalTokens:3}} as never)
    .mockResolvedValueOnce({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never);
  const saved=await f.agent.settleChapterState(f.request());
  f.readProfiles.mockResolvedValue([{uid:'a_port',name:'旧港',bio:'作者后来补充的港口资料'}]);
  const repaired=await f.agent.repairChapterProfiles({...f.request(2),observation:saved.observation,attempt:2});
  expect(repaired.profileSyncError).toBeUndefined();
  expect(repaired.profileChanges).toMatchObject([{uid:'a_port',before:{bio:'开放港口'},fields:{bio:'旧港已经封锁'}}]);
  expect(f.chat).toHaveBeenCalledTimes(2);
  expect(repaired.workflowUsage.tokens).toBe(0);
});

it('reuses a valid repaired reflector checkpoint without rebasing a later edit',async()=>{
  const f=setup();
  const original=f.request();
  const parsed={entities:[{name:'旧港',type:'Location',facts:[{description:'已封锁',quote:'旧港已经封锁'}]}]};
  await original.modelCheckpoints.stage('profile-repair-reflector',{
    source:{bookId:'observed-book',chapterNumber:1,title:'封港',content:prose},observation:parsed,
    profiles:[{uid:'a_port',name:'旧港',bio:'开放港口'}],attempt:2,
  },async()=>({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}}));
  f.readProfiles.mockResolvedValue([{uid:'a_port',name:'旧港',bio:'作者后来补充的港口资料'}]);
  const restoredObservation={entities:[{facts:[{quote:'旧港已经封锁',description:'已封锁'}],type:'Location',name:'旧港'}]};
  const repaired=await f.agent.repairChapterProfiles({...f.request(3),observation:restoredObservation,attempt:3});
  expect(repaired.profileChanges).toMatchObject([{uid:'a_port',before:{bio:'开放港口'}}]);
  expect(repaired.profileSyncError).toBeUndefined();
  expect(f.chat).not.toHaveBeenCalled();
  expect(repaired.workflowUsage.tokens).toBe(0);
});

it('does not apply paid fields to a replacement UID with the same name',async()=>{
  const f=setup();
  f.chat.mockResolvedValueOnce({content:observation,usage:{promptTokens:1,completionTokens:2,totalTokens:3}} as never)
    .mockResolvedValueOnce({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never)
    .mockResolvedValueOnce({content:reflected,usage:{promptTokens:2,completionTokens:3,totalTokens:5}} as never);
  const saved=await f.agent.settleChapterState(f.request());
  f.readProfiles.mockResolvedValue([{uid:'a_replacement',name:'旧港',bio:'另一个身份的资料'}]);
  const repaired=await f.agent.repairChapterProfiles({...f.request(2),observation:saved.observation,attempt:2});
  expect(repaired.profileChanges).toMatchObject([{uid:'a_replacement',before:{bio:'另一个身份的资料'}}]);
  expect(f.chat).toHaveBeenCalledTimes(3);
  expect(repaired.workflowUsage.tokens).toBe(5);
});

it('reconciles a previously new card already applied under its server UID without another call',async()=>{
  const f=setup();
  const parsed={entities:[{name:'旧港',type:'Location',facts:[{description:'已封锁',quote:'旧港已经封锁'}]}]};
  await f.request().modelCheckpoints.stage('profile-repair-reflector',{
    source:{bookId:'observed-book',chapterNumber:1,title:'封港',content:prose},observation:parsed,profiles:[],attempt:2,
  },async()=>({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}}));
  f.readProfiles.mockResolvedValue([{uid:'a_port',name:'旧港',bio:'旧港已经封锁',kind:'Location'}]);
  const repaired=await f.agent.repairChapterProfiles({...f.request(3),observation:parsed,attempt:3});
  expect(repaired.profileChanges).toMatchObject([{uid:'a_port',before:{bio:'旧港已经封锁'}}]);
  expect(repaired.profileSyncError).toBeUndefined();
  expect(f.chat).not.toHaveBeenCalled();
});

it.each([{content:`另一章。${prose}`,chapterNumber:1},{content:prose,chapterNumber:2}])('does not reuse a repair from different source prose or chapter: %j',async different=>{
  const f=setup();
  const parsed={entities:[{name:'旧港',type:'Location',facts:[{description:'已封锁',quote:'旧港已经封锁'}]}]};
  await f.request().modelCheckpoints.stage('profile-repair-observer',{
    source:{bookId:'observed-book',chapterNumber:1,title:'封港',content:prose},attempt:2,
  },async()=>({content:observation,usage:{promptTokens:2,completionTokens:3,totalTokens:5}}));
  await f.request().modelCheckpoints.stage('profile-repair-reflector',{
    source:{bookId:'observed-book',chapterNumber:1,title:'封港',content:prose},observation:parsed,
    profiles:[{uid:'a_port',name:'旧港',bio:'开放港口'}],attempt:2,
  },async()=>({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}}));
  f.chat.mockResolvedValueOnce({content:observation,usage:{promptTokens:2,completionTokens:3,totalTokens:5}} as never)
    .mockResolvedValueOnce({content:reflected,usage:{promptTokens:3,completionTokens:4,totalTokens:7}} as never);
  const repaired=await f.agent.repairChapterProfiles({...f.request(3),...different,attempt:3});
  expect(repaired.profileSyncError).toBeUndefined();
  expect(f.chat).toHaveBeenCalledTimes(2);
  expect(repaired.workflowUsage.tokens).toBe(12);
});
