import {expect,it} from 'vitest';
import {randomUUID,createHash} from 'node:crypto';
import {createClient} from 'redis';
import {requirePool} from '../db/pool.js';
import {ProfileCacheInvalidation} from '../db/profile-cache-invalidation.js';
import {ProfileReadCache,onProfileReadInvalidation,type ProfileCacheScope} from '../agents/profile-read-cache.js';
import {createProfileRedisCache} from '../agents/profile-redis-cache.js';

function nextChange(bookId:string,uid:string){
  let unsubscribe=()=>undefined;
  let timer:ReturnType<typeof setTimeout>;
  const promise=new Promise<void>((resolve,reject)=>{
    timer=setTimeout(()=>{unsubscribe();reject(new Error('Expected transactional profile invalidation'));},5_000);
    unsubscribe=onProfileReadInvalidation(change=>{if(change.bookId===bookId&&change.uid===uid){clearTimeout(timer);unsubscribe();resolve();}});
  });
  // Observe rejection immediately while the external SQL operation is still in flight.
  void promise.catch(()=>undefined);
  return {promise,cancel:()=>{clearTimeout(timer);unsubscribe();}};
}

it('uses real transactional PG notifications for external UID and binding writes in the existing test schema',async()=>{
  const pool=requirePool();expect((await pool.query('SELECT current_schema() AS schema')).rows[0].schema).toBe('skoob_test');
  const bookId=`cache-integration-${randomUUID()}`,uid=`a_${randomUUID()}`;
  const cache=new ProfileReadCache({coherent:false}),monitor=new ProfileCacheInvalidation({pool,cache});
  const scope:ProfileCacheScope={namespace:'pg-integration',bookId,projection:'pg'};
  let loads=0;
  const read=()=>cache.read(scope,uid,async()=>{loads++;return (await pool.query('SELECT goal FROM agent WHERE uid=$1',[uid])).rows[0]?.goal as string;});
  try{
    expect(await monitor.start()).toBe(true);
    let notice=nextChange(bookId,uid);
    await pool.query('INSERT INTO agent(uid,name,origin,goal) VALUES($1,$2,$3,$4)',[uid,'cache integration',`book:${bookId}`,'before']);await notice.promise;
    expect(await read()).toBe('before');expect(await read()).toBe('before');expect(loads).toBe(1);
    notice=nextChange(bookId,uid);
    const external=await pool.connect();
    try{await external.query('UPDATE agent SET goal=$2 WHERE uid=$1',[uid,'external commit']);}finally{external.release();}
    await notice.promise;expect(await read()).toBe('external commit');expect(loads).toBe(2);
    notice=nextChange(bookId,uid);
    await pool.query('INSERT INTO agent_book(agent_id,book_id) SELECT id,$2 FROM agent WHERE uid=$1',[uid,bookId]);await notice.promise;
    await read();expect(loads).toBe(3);
    // A rolled-back write emits no committed notification and cannot alter the cached fact.
    const rollback=await pool.connect();
    try{await rollback.query('BEGIN');await rollback.query('UPDATE agent SET goal=$2 WHERE uid=$1',[uid,'rolled back']);await rollback.query('ROLLBACK');}finally{rollback.release();}
    expect(await read()).toBe('external commit');expect(loads).toBe(3);
  }finally{
    await pool.query('DELETE FROM agent_book WHERE book_id=$1',[bookId]);
    await pool.query('DELETE FROM agent WHERE uid=$1',[uid]);monitor.close();cache.close();
  }
});

it.skipIf(!process.env.SKOOB_PROFILE_REDIS_TEST_URL)('uses existing Redis tracking across instances and serves warm hits without command cache misses',async()=>{
  const url=process.env.SKOOB_PROFILE_REDIS_TEST_URL!;
  const namespace=`profile-cache-integration-${randomUUID()}`;
  const prefix=`skoob:profile-cache:${createHash('sha256').update(namespace).digest('hex')}`;
  const scope:ProfileCacheScope={namespace,bookId:'book',graphId:'graph',projection:'pg'};
  const a=new ProfileReadCache(),b=new ProfileReadCache();
  const first=createProfileRedisCache({url,namespace,cache:a}),second=createProfileRedisCache({url,namespace,cache:b});
  const cleanup=createClient({url});cleanup.on('error',()=>undefined);
  try{
    expect(await first.connect()).toBe(true);expect(await second.connect()).toBe(true);
    let source='before',loads=0;
    const load=async()=>{loads++;return {uid:'a_one',goal:source};};
    expect((await a.read(scope,'a_one',load)).goal).toBe('before');
    expect((await b.read(scope,'a_one',load)).goal).toBe('before');expect(loads).toBe(1);
    // Prime after write-triggered tracking invalidation, then check the official CSC counters.
    await b.read(scope,'a_one',load);const before=second.stats();
    await b.read(scope,'a_one',load);await b.read(scope,'a_one',load);const after=second.stats();
    expect(after.missCount-before.missCount).toBe(0);expect(after.hitCount-before.hitCount).toBe(4);
    // Tracking pushes are asynchronous between connections: observe delivery, not an assumed synchronous guarantee.
    let observed!:()=>void;const delivered=new Promise<void>(resolve=>{observed=resolve;});const unsubscribe=second.onInvalidation(observed);
    source='after';await first.shared.invalidate({bookId:scope.bookId,projection:'pg'});await delivered;unsubscribe();
    expect((await b.read(scope,'a_one',load)).goal).toBe('after');expect(loads).toBe(2);
    let release!:(value:{uid:string;goal:string})=>void;
    const pending=a.read(scope,'a_slow',()=>new Promise<{uid:string;goal:string}>(done=>{release=done;}));
    // Wait for the loader to start; no model request or new service is involved.
    while(!release)await new Promise<void>(resolve=>setImmediate(resolve));
    await second.shared.invalidate({bookId:scope.bookId});release({uid:'a_slow',goal:'old in flight'});await pending;
    expect((await b.read(scope,'a_slow',async()=>({uid:'a_slow',goal:'current'}))).goal).toBe('current');
    await cleanup.connect();
    for(let index=0;index<70;index++)await a.read(scope,`capacity-${index}`,async()=>({uid:`capacity-${index}`}));
    expect(await cleanup.hLen(`${prefix}:values`)).toBeLessThanOrEqual(64);
    for(let index=0;index<6;index++)await a.read(scope,`bytes-${index}`,async()=>({body:'x'.repeat(1_500_000)}));
    expect(Number(await cleanup.hGet(`${prefix}:metadata`,'bytes'))).toBeLessThanOrEqual(8_000_000);
    expect(await cleanup.zCard(`${prefix}:lru`)).toBe(await cleanup.hLen(`${prefix}:sizes`));
    console.info('[profile redis tracking]',{warmReads:2,cacheHits:after.hitCount-before.hitCount,cacheMisses:after.missCount-before.missCount,authoritativeLoads:loads});
  }finally{
    await first.close();await second.close();a.close();b.close();
    if(!cleanup.isOpen)await cleanup.connect();
    // Delete only the four exact keys created by this unique test namespace.
    await cleanup.del(['values','metadata','lru','sizes'].map(suffix=>`${prefix}:${suffix}`));
    cleanup.destroy();
  }
});
