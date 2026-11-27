import { BasicClientSideCache, createClient } from 'redis';
import { createHash, randomUUID } from 'node:crypto';
import { profileCacheScopeKey, profileReadCache, type ProfileReadCache, type SharedProfileCache } from './profile-read-cache.js';

/** Atomically enforces the existing local cache's resource budget; eviction never refuses an author operation. */
const saveScript=`
if redis.call('HGET',KEYS[2],'generation')~=ARGV[1] then return 0 end
local field,body,size=ARGV[2],ARGV[3],tonumber(ARGV[4])
local previous=tonumber(redis.call('HGET',KEYS[4],field) or '0')
redis.call('HSET',KEYS[1],field,body);redis.call('HSET',KEYS[4],field,size)
redis.call('HINCRBY',KEYS[2],'bytes',size-previous)
local time=redis.call('TIME');redis.call('ZADD',KEYS[3],time[1]*1000000+time[2],field)
while redis.call('ZCARD',KEYS[3])>64 or tonumber(redis.call('HGET',KEYS[2],'bytes') or '0')>8000000 do
  local oldest=redis.call('ZPOPMIN',KEYS[3],1)[1]
  if not oldest then break end
  local bytes=tonumber(redis.call('HGET',KEYS[4],oldest) or '0')
  redis.call('HDEL',KEYS[1],oldest);redis.call('HDEL',KEYS[4],oldest);redis.call('HINCRBY',KEYS[2],'bytes',-bytes)
end
return 1`;
const invalidateScript=`
-- Only this namespace's bounded cache metadata, never business records or the Redis keyspace.
for _,field in ipairs(redis.call('ZRANGE',KEYS[3],0,-1)) do
  local scope=cjson.decode(field)
  if (ARGV[1]=='' or scope[2]==ARGV[1]) and (ARGV[2]=='' or scope[3]==ARGV[2] or scope[3]=='combined') then
    local size=tonumber(redis.call('HGET',KEYS[4],field) or '0')
    redis.call('HDEL',KEYS[1],field);redis.call('HDEL',KEYS[4],field);redis.call('ZREM',KEYS[3],field)
    redis.call('HINCRBY',KEYS[2],'bytes',-size)
  end
end
redis.call('HSET',KEYS[2],'generation',ARGV[3]);return 1`;
const touchScript=`
if redis.call('HEXISTS',KEYS[1],ARGV[1])==1 then
  local time=redis.call('TIME');redis.call('ZADD',KEYS[2],time[1]*1000000+time[2],ARGV[1])
end
return 1`;

/** Optional existing Redis. RESP3 tracking owns the local tier; another Map must not shadow its invalidations. */
export function createProfileRedisCache(options:{url:string;namespace:string;cache?:ProfileReadCache}){
  const cache=options.cache??profileReadCache;
  const tracking=new BasicClientSideCache({ttl:0,maxEntries:64,evictPolicy:'LRU'});
  const client=createClient({url:options.url,RESP:3,disableOfflineQueue:true,socket:{connectTimeout:5_000},clientSideCache:tracking});
  const prefix=`skoob:profile-cache:${createHash('sha256').update(options.namespace).digest('hex')}`;
  const keys=[`${prefix}:values`,`${prefix}:metadata`,`${prefix}:lru`,`${prefix}:sizes`];
  let usable=false,initializing=false;
  const command=()=>client.withAbortSignal(AbortSignal.timeout(5_000));
  const fail=()=>{usable=false;initializing=false;cache.invalidate();};
  client.on('error',fail);client.on('reconnecting',fail);
  const shared:SharedProfileCache={
    async get(scope,target){
      if(!client.isReady||!usable)return {};
      const field=JSON.stringify([...JSON.parse(profileCacheScopeKey(scope)) as string[],target]);
      const misses=tracking.stats().missCount;
      const version=await command().hGet(keys[1]!,'generation');
      const raw=await command().hGet(keys[0]!,field);
      // Local tracking hits do not send bookkeeping writes. Shared LRU sees actual Redis reads and fills.
      if(raw&&tracking.stats().missCount>misses)await command().eval(touchScript,{keys:[keys[0]!,keys[2]!],arguments:[field]});
      return {version:version??undefined,value:raw?JSON.parse(raw):undefined};
    },
    async set(scope,target,value,version){
      if(!client.isReady||!usable||!version)return;
      const body=JSON.stringify(value),bytes=Buffer.byteLength(body);if(bytes>2_000_000)return;
      const field=JSON.stringify([...JSON.parse(profileCacheScopeKey(scope)) as string[],target]);
      await command().eval(saveScript,{keys,arguments:[version,field,body,String(bytes)]});
    },
    async invalidate(change){
      if(!client.isReady||(!usable&&!initializing))return;
      await command().eval(invalidateScript,{keys,arguments:[change.bookId??'',change.projection??'',randomUUID()]});
    },
  };
  for(const method of ['get','set','invalidate'] as const){
    const original=shared[method].bind(shared) as (...args:unknown[])=>Promise<unknown>;
    Object.assign(shared,{[method]:async(...args:unknown[])=>{try{return await original(...args);}catch(error){usable=false;initializing=false;throw error;}}});
  }
  client.on('ready',()=>{usable=false;initializing=true;void shared.invalidate({}).then(()=>{usable=client.isReady;initializing=false;},()=>{initializing=false;});});
  return {
    shared,
    stats:()=>{const stats=tracking.stats();return {hitCount:stats.hitCount,missCount:stats.missCount,loadCount:stats.loadCount()};},
    onInvalidation(listener:()=>void){tracking.on('invalidate',listener);return()=>{tracking.off('invalidate',listener);};},
    async connect(){
      cache.setShared(shared);
      // Callers start this without awaiting: Redis reconnect never holds service startup or creative work.
      try{await client.connect();initializing=true;await shared.invalidate({});usable=client.isReady;initializing=false;return true;}catch{initializing=false;return false;}
    },
    async close(){cache.setShared(undefined);if(client.isOpen)client.destroy();},
  };
}
