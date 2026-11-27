import {afterEach,expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {ProfileReadCache,invalidateProfileReads,type SharedProfileCache} from '../agents/profile-read-cache.js';
import {ProfileCacheInvalidation,PROFILE_CACHE_CHANNEL} from '../db/profile-cache-invalidation.js';

const scope={namespace:'deployment/database-one',bookId:'book-one',graphId:'graph-one',projection:'pg' as const};
const caches:ProfileReadCache[]=[];
const cache=(options:ConstructorParameters<typeof ProfileReadCache>[0]={})=>{const value=new ProfileReadCache(options);caches.push(value);return value;};
afterEach(()=>{for(const value of caches.splice(0))value.close();});

it('shares same-UID promises and batches overlapping targets without crossing book, graph or datasource',async()=>{
  const c=cache(),load=vi.fn(async(keys:string[])=>new Map(keys.map(key=>[key,{uid:key,goal:'事实'}])));
  await Promise.all([c.readMany(scope,['a','b'],load),c.readMany(scope,['a'],load)]);
  await c.readMany(scope,['a'],load);
  expect(load).toHaveBeenCalledOnce();expect(load.mock.calls[0]?.[0]).toEqual(['a','b']);
  await c.readMany({...scope,bookId:'other'},['a'],load);
  await c.readMany({...scope,graphId:'other'},['a'],load);
  await c.readMany({...scope,namespace:'other-source'},['a'],load);
  expect(load).toHaveBeenCalledTimes(4);
});

it('keeps caller mutation out of retained values and fresh conflict reads out of the cache',async()=>{
  const c=cache();let goal='旧';const load=vi.fn(async()=>({goal}));
  (await c.read(scope,'a',load)).goal='调用者改动';
  expect((await c.read(scope,'a',load)).goal).toBe('旧');
  goal='外部事实';expect((await c.read(scope,'a',load,{fresh:true})).goal).toBe('外部事实');
  invalidateProfileReads({bookId:scope.bookId,projection:'pg'});
  expect((await c.read(scope,'a',load)).goal).toBe('外部事实');
});

it('does not let an invalidated in-flight read seed a later read',async()=>{
  const c=cache();let resolve!:(value:string)=>void;
  const pending=c.read(scope,'a',()=>new Promise<string>(done=>{resolve=done;}));
  invalidateProfileReads({bookId:scope.bookId,projection:'pg'});resolve('写前');
  expect(await pending).toBe('写前');
  expect(await c.read(scope,'a',async()=>'写后')).toBe('写后');
});

it('waits for shared invalidation before a post-write hit can be reused',async()=>{
  let value:unknown={goal:'旧'},release!:()=>void;
  const gate=new Promise<void>(done=>{release=done;});
  const shared:SharedProfileCache={get:async()=>({value,version:'generation'}),set:async(_scope,_key,next)=>{value=next;},invalidate:async()=>{await gate;value=undefined;}};
  const c=cache({shared});
  c.invalidate({bookId:scope.bookId,projection:'pg'});
  const read=c.read(scope,'a',async()=>({goal:'写后'}));
  await Promise.resolve();await Promise.resolve();release();
  expect(await read).toEqual({goal:'写后'});
});

it('falls back to authoritative data on Redis loss and never returns a fabricated empty record',async()=>{
  const shared:SharedProfileCache={get:async()=>{throw new Error('Redis offline');},set:async()=>{throw new Error('Redis offline');},invalidate:async()=>undefined};
  const c=cache({shared});expect(await c.read(scope,'a',async()=>({uid:'a',goal:'已保存'}))).toEqual({uid:'a',goal:'已保存'});
});

it('invalidates only the completed projection and the combined view',async()=>{
  const c=cache(),pg=vi.fn(async()=>1),graph=vi.fn(async()=>2),snapshot=vi.fn(async()=>3),combined=vi.fn(async()=>4);
  await c.read(scope,'a',pg);await c.read({...scope,projection:'graph'},'a',graph);await c.read({...scope,projection:'snapshot'},'a',snapshot);await c.read({...scope,projection:'combined'},'a',combined);
  invalidateProfileReads({bookId:scope.bookId,projection:'pg'});
  await c.read(scope,'a',pg);await c.read({...scope,projection:'graph'},'a',graph);await c.read({...scope,projection:'snapshot'},'a',snapshot);await c.read({...scope,projection:'combined'},'a',combined);
  expect(pg).toHaveBeenCalledTimes(2);expect(combined).toHaveBeenCalledTimes(2);expect(graph).toHaveBeenCalledOnce();expect(snapshot).toHaveBeenCalledOnce();
});

it('clears retained values on remote notifications and disables reuse across listener disconnects',async()=>{
  const client=()=>Object.assign(new EventEmitter(),{query:vi.fn(async(sql:string)=>({rows:sql.startsWith('SELECT')?[{schema:'skoob_test',ready:true}]:[]})),release:vi.fn()});
  const first=client(),second=client(),connect=vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const c=cache({coherent:false});const monitor=new ProfileCacheInvalidation({pool:{connect} as never,cache:c});
  try{
    expect(await monitor.start()).toBe(true);
    let goal='旧';const load=vi.fn(async()=>goal);
    await c.read(scope,'a',load);await c.read(scope,'a',load);expect(load).toHaveBeenCalledOnce();
    goal='外部更新';first.emit('notification',{channel:PROFILE_CACHE_CHANNEL,payload:JSON.stringify({schema:'skoob_test',bookId:scope.bookId,uid:'a'})});
    expect(await c.read(scope,'a',load)).toBe('外部更新');
    first.emit('error',new Error('listen connection lost'));goal='断线后的新事实';
    await c.read(scope,'a',load);await c.read(scope,'a',load);expect(load).toHaveBeenCalledTimes(4);
    expect(await monitor.start()).toBe(true);await c.read(scope,'a',load);await c.read(scope,'a',load);expect(load).toHaveBeenCalledTimes(5);
  }finally{monitor.close();}
});
