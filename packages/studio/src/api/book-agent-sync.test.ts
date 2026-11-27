import { expect, it, vi } from 'vitest';
import { AgentCardSchema, ProfileReadCache, invalidateProfileReads, type AgentSyncExecution } from '@skoob/core';
import type { AgentRecord } from '@skoob/core/db';
import { createBookAgentSync } from './book-agent-sync.js';

function fixture(cache?:ProfileReadCache) {
  const controller=new AbortController();
  const events:Array<{key:string;value:unknown}>=[];
  const graph={listAgentIdentities:vi.fn(async()=>[]),listAgentProfiles:vi.fn(async()=>[]),readAgentProfiles:vi.fn(async()=>[]),writeAgentProfileToGraph:vi.fn(async()=>undefined),writeBelongsToEdge:vi.fn(async()=>undefined)};
  const record={uid:'a_known',name:'角色',origin:'book:one',tier:'minor',agentType:'supporting',kind:'character',plotWeight:50,
    persona:'新事实',bio:'',appearance:'',goal:'',conflict:'',abilities:'',relationships:'',growth:'',flowTags:[],profileExtra:{},fieldStates:{},sourceAssetRefs:[],sourceRevision:''} as unknown as AgentRecord;
  const store={read:vi.fn(async()=>[] as AgentRecord[]),get:vi.fn(async()=>null as AgentRecord|null),list:vi.fn(async()=>[]),save:vi.fn(async()=>record)};
  const load=vi.fn(async()=>({graphId:'graph-one',graph:graph as never}));
  const execution:AgentSyncExecution={signal:controller.signal,checkpoints:{appendFact:async(key,value)=>{events.push({key,value});return key;}}};
  return {controller,events,graph,record,store,load,execution,service:createBookAgentSync({load,store,cache})};
}

it('resolves a book batch lazily and empty target reads never enumerate profiles',async()=>{
  const f=fixture();const batch=await f.service.forBatch!({bookId:'one',...f.execution});
  await batch.readProfilesByIdentity!({bookId:'one',agentUids:[],names:[],...f.execution});
  expect(f.load).not.toHaveBeenCalled();
  await batch.readProfilesByIdentity!({bookId:'one',agentUids:['a_known'],...f.execution});
  await batch.readProfilesByIdentity!({bookId:'one',names:['角色'],...f.execution});
  expect(f.load).toHaveBeenCalledTimes(1);
  expect(f.graph.listAgentProfiles).not.toHaveBeenCalled();
  expect(f.graph.readAgentProfiles).toHaveBeenCalledWith({graphId:'graph-one',agentUids:['a_known'],entityUids:undefined,names:undefined});
});

it('records committed PG facts before honoring a pause and starts no graph write',async()=>{
  const f=fixture();f.store.save.mockImplementation(async()=>{f.controller.abort();return f.record;});
  const card=AgentCardSchema.parse({name:'角色',persona:'新事实'});
  await expect(f.service.writeProfile!({bookId:'one',name:card.name,card,...f.execution})).rejects.toMatchObject({name:'AbortError'});
  expect(f.events).toContainEqual({key:'profile-pg:a_known',value:expect.objectContaining({status:'applied',uid:'a_known'})});
  expect(f.graph.writeAgentProfileToGraph).not.toHaveBeenCalled();
});

it('records a graph result returned during pause before rejecting later work',async()=>{
  const f=fixture();f.graph.writeAgentProfileToGraph.mockImplementation(async()=>{f.controller.abort();});
  const card=AgentCardSchema.parse({name:'角色',persona:'新事实'});
  await expect(f.service.writeProfile!({bookId:'one',name:card.name,card,...f.execution})).rejects.toMatchObject({name:'AbortError'});
  expect(f.events).toContainEqual({key:'profile-graph:a_known',value:expect.objectContaining({status:'applied',graphId:'graph-one'})});
});

it('reconciles an existing PG and binding without replaying that transaction to repair a graph',async()=>{
  const f=fixture();f.store.get.mockResolvedValue(f.record);f.store.read.mockResolvedValue([f.record]);
  const card=AgentCardSchema.parse({uid:'a_known',name:'角色',type:'supporting',persona:'新事实'});
  await f.service.writeProfile!({bookId:'one',name:card.name,card,...f.execution});
  expect(f.store.save).not.toHaveBeenCalled();
  expect(f.graph.writeAgentProfileToGraph).toHaveBeenCalledOnce();
  expect(f.store.read).toHaveBeenCalledWith('one',{uids:['a_known'],boundOnly:true,fresh:true});
});

it('preserves unknown outcomes and never uses a foreign book identity',async()=>{
  const f=fixture();f.store.get.mockResolvedValue({...f.record,origin:'book:other'});
  const card=AgentCardSchema.parse({uid:'a_known',name:'角色'});
  await expect(f.service.writeProfile!({bookId:'one',name:card.name,card,...f.execution})).rejects.toThrow('当前作品');
  expect(f.store.save).not.toHaveBeenCalled();
  f.store.get.mockResolvedValue(null);f.store.save.mockRejectedValue(new Error('commit connection lost'));
  await expect(f.service.writeProfile!({bookId:'one',name:card.name,card:{...card,uid:undefined},...f.execution})).rejects.toThrow('commit connection lost');
  expect(f.events.some(event=>event.key.startsWith('profile-pg:')&&(event.value as {status:string}).status==='unknown')).toBe(true);
});

it('persists new source references and field states even when all narrative fields already match',async()=>{
  const f=fixture();f.store.get.mockResolvedValue(f.record);f.store.read.mockResolvedValue([f.record]);
  const card=AgentCardSchema.parse({uid:'a_known',name:'角色',type:'supporting',persona:'新事实',
    fieldStates:{persona:{source:'chapter:1'}},sourceAssetRefs:[{chapter:1,quote:'新事实'}],sourceRevision:'chapter:1'});
  await f.service.writeProfile!({bookId:'one',name:card.name,card,...f.execution});
  expect(f.store.save).toHaveBeenCalledWith(expect.objectContaining({fieldStates:card.fieldStates,sourceAssetRefs:card.sourceAssetRefs,sourceRevision:'chapter:1'}));
});

it('reuses exact current-book PG and graph targets within a batch, including concurrent readers',async()=>{
  const f=fixture(new ProfileReadCache({subscribe:false}));f.store.read.mockResolvedValue([f.record]);
  f.graph.readAgentProfiles.mockResolvedValue([f.record] as never);
  const batch=await f.service.forBatch!({bookId:'one',...f.execution});
  const read=()=>batch.readRegisteredProfiles!({bookId:'one',agentUids:['a_known'],...f.execution});
  await Promise.all([read(),read()]);await read();
  const graphRead=()=>batch.readProfilesByIdentity!({bookId:'one',agentUids:['a_known'],...f.execution});
  await Promise.all([graphRead(),graphRead()]);await graphRead();
  expect(f.store.read).toHaveBeenCalledOnce();
  expect(f.graph.readAgentProfiles).toHaveBeenCalledOnce();
});

it('never uses a read snapshot as the write base and refreshes reads after the committed PG write',async()=>{
  const f=fixture();f.store.read.mockResolvedValue([f.record]);
  const batch=await f.service.forBatch!({bookId:'one',...f.execution});
  await batch.readRegisteredProfiles!({bookId:'one',agentUids:['a_known'],...f.execution});
  const updated={...f.record,goal:'写后事实'};
  f.store.get.mockResolvedValue({...f.record,goal:'外部更新'});
  f.store.save.mockImplementation(async()=>{f.store.read.mockResolvedValue([updated]);return updated;});
  await batch.writeProfile!({bookId:'one',name:'角色',card:AgentCardSchema.parse({uid:'a_known',name:'角色',goal:'写后事实'}),...f.execution});
  expect(f.store.get).toHaveBeenCalledWith('a_known');
  expect((await batch.readRegisteredProfiles!({bookId:'one',agentUids:['a_known'],...f.execution}))[0]?.goal).toBe('写后事实');
});

it('isolates books, observes external UID changes and retains book checks on cache hits',async()=>{
  const cache=new ProfileReadCache();const f=fixture(cache);
  try{
    f.store.read.mockImplementation(async(bookId)=>[{...f.record,origin:`book:${bookId}`,goal:bookId}]);
    const read=(bookId:string)=>f.service.readRegisteredProfiles!({bookId,agentUids:['a_known']});
    expect((await read('one'))[0]?.goal).toBe('one');
    expect((await read('two'))[0]?.goal).toBe('two');
    await read('one');expect(f.store.read).toHaveBeenCalledTimes(2);
    f.store.read.mockResolvedValue([{...f.record,goal:'外部已提交'}]);
    invalidateProfileReads({bookId:'one',uid:'a_known',projection:'pg'});
    expect((await read('one'))[0]?.goal).toBe('外部已提交');
    f.load.mockRejectedValue(new Error('book ownership changed'));
    await expect(read('one')).rejects.toThrow('ownership');
  }finally{cache.close();}
});

it('does not hide shared tracking changes behind a second task snapshot',async()=>{
  let rows:unknown;
  const cache=new ProfileReadCache({shared:{get:async()=>({value:rows}),set:async()=>undefined,invalidate:async()=>undefined}});
  const f=fixture(cache);rows=[f.record];
  try{
    const batch=await f.service.forBatch!({bookId:'one'});
    const read=()=>batch.readRegisteredProfiles!({bookId:'one',agentUids:['a_known']});
    expect((await read())[0]?.goal).toBe('');
    rows=[{...f.record,goal:'远端最新'}];
    expect((await read())[0]?.goal).toBe('远端最新');
  }finally{cache.close();}
});

it('does not retain a task snapshot after its invalidation listener disconnects',async()=>{
  const cache=new ProfileReadCache();const f=fixture(cache);
  try{
    f.store.read.mockResolvedValue([f.record]);const batch=await f.service.forBatch!({bookId:'one'});
    const read=()=>batch.readRegisteredProfiles!({bookId:'one',agentUids:['a_known']});
    await read();cache.setCoherent(false);
    f.store.read.mockResolvedValue([{...f.record,goal:'断线后事实一'}]);expect((await read())[0]?.goal).toBe('断线后事实一');
    f.store.read.mockResolvedValue([{...f.record,goal:'断线后事实二'}]);expect((await read())[0]?.goal).toBe('断线后事实二');
  }finally{cache.close();}
});

it('keeps PG reads fresh after a graph projection fails without pretending the graph was written',async()=>{
  const cache=new ProfileReadCache();const f=fixture(cache);
  try{
    f.store.read.mockResolvedValue([f.record]);
    await f.service.readRegisteredProfiles!({bookId:'one',agentUids:['a_known']});
    f.store.get.mockResolvedValue(f.record);
    f.store.save.mockImplementation(async()=>{const updated={...f.record,goal:'PG已提交'};f.store.read.mockResolvedValue([updated]);return updated;});
    f.graph.writeAgentProfileToGraph.mockRejectedValue(new Error('graph unavailable'));
    await expect(f.service.writeProfile!({bookId:'one',name:'角色',card:AgentCardSchema.parse({uid:'a_known',name:'角色',goal:'PG已提交'}),...f.execution})).rejects.toThrow('graph unavailable');
    expect((await f.service.readRegisteredProfiles!({bookId:'one',agentUids:['a_known']}))[0]?.goal).toBe('PG已提交');
    expect(f.events).toContainEqual({key:'profile-pg:a_known',value:expect.objectContaining({status:'applied'})});
    expect(f.events).toContainEqual({key:'profile-graph:a_known',value:expect.objectContaining({status:'unknown'})});
    expect(f.events.some(event=>event.key==='profile-graph:a_known'&&(event.value as {status:string}).status==='applied')).toBe(false);
  }finally{cache.close();}
});
