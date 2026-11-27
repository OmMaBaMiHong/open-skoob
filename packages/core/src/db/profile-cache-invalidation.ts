import type { Pool, PoolClient } from 'pg';
import { invalidateProfileReads, profileReadCache, type ProfileReadCache } from '../agents/profile-read-cache.js';

export const PROFILE_CACHE_CHANNEL='skoob_agent_profile_changes';
/** LISTEN is an invalidation hint, not a transaction/authorization boundary. */
export class ProfileCacheInvalidation {
  private client?:PoolClient;
  private release?:()=>void;
  private connecting?:Promise<boolean>;
  private retry?:ReturnType<typeof setInterval>;
  private stopped=false;
  constructor(private readonly options:{pool:Pick<Pool,'connect'>;cache?:ProfileReadCache}){}
  private get cache(){return this.options.cache??profileReadCache;}
  async start():Promise<boolean>{
    this.stopped=false;
    if(!this.retry){this.retry=setInterval(()=>{void this.connect();},30_000);this.retry.unref();}
    return this.connect();
  }
  private connect():Promise<boolean>{
    if(this.stopped)return Promise.resolve(false);
    if(this.client)return Promise.resolve(true);
    if(this.connecting)return this.connecting;
    this.connecting=(async()=>{
      this.cache.setCoherent(false);
      let client:PoolClient;
      try{client=await this.options.pool.connect();}catch{return false;}
      let released=false,schema='';
      const release=()=>{
        if(released)return;released=true;
        if(this.client===client){this.client=undefined;this.release=undefined;}
        this.cache.setCoherent(false);client.release(true);
      };
      client.on('error',release);client.on('end',release);
      client.on('notification',message=>{
        if(message.channel!==PROFILE_CACHE_CHANNEL||!message.payload)return;
        try{
          const data=JSON.parse(message.payload) as Record<string,unknown>;
          if(data.schema!==schema)return;
          invalidateProfileReads({bookId:typeof data.bookId==='string'?data.bookId:undefined,uid:typeof data.uid==='string'?data.uid:undefined,projection:'pg'});
        }catch{/* A malformed hint cannot authorize or change a profile. */}
      });
      try{
        await client.query(`LISTEN ${PROFILE_CACHE_CHANNEL}`);
        const {rows}=await client.query<{schema:string;ready:boolean}>(`SELECT current_schema() AS schema,
          (SELECT count(*)=2 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname=current_schema() AND t.tgname IN ('agent_profile_cache_change','agent_binding_cache_change') AND t.tgenabled<>'D') AS ready`);
        schema=rows[0]?.schema??'';
        if(this.stopped||released||!rows[0]?.ready){release();return false;}
        // Reconnect/startup can have missed notifications. Retained shared snapshots must be discarded too.
        await this.cache.resetShared().catch(()=>undefined);
        if(this.stopped||released){release();return false;}
        this.client=client;this.release=release;this.cache.setCoherent(true);return true;
      }catch{release();return false;}
    })().finally(()=>{this.connecting=undefined;});
    return this.connecting;
  }
  close():void{
    this.stopped=true;if(this.retry)clearInterval(this.retry);this.retry=undefined;
    this.release?.();this.cache.setCoherent(false);
  }
}
export function startProfileCacheInvalidation(options:{pool:Pick<Pool,'connect'>;cache?:ProfileReadCache}):ProfileCacheInvalidation{
  const monitor=new ProfileCacheInvalidation(options);void monitor.start();return monitor;
}
