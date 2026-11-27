import { describe,it,expect,beforeAll,afterAll,vi } from 'vitest';
import { createPgCatalogSchema,hasCatalogDatabase,type PgCatalogSchema } from './helpers/pg-catalog-schema.js';
import { ModelAdmission } from '../llm/model-admission.js';
let pg:PgCatalogSchema;
beforeAll(async()=>{if(hasCatalogDatabase) pg=await createPgCatalogSchema('model_admission');},60000);
afterAll(async()=>{if(pg) await pg.cleanup();});
(hasCatalogDatabase?describe:describe.skip)('cross-instance model admission',()=>{
 it('shares a global permit and releases database connections while the model runs',async()=>{
  const a=new ModelAdmission({global:1,user:1,provider:1,maxQueued:4},pg.pool);
  const b=new ModelAdmission({global:1,user:1,provider:1,maxQueued:4},pg.pool);
  const controller=new AbortController();
  let release:(()=>void)|undefined;
  let second:Promise<void>|undefined;
  const first=a.run({user:'a',provider:'fake'},controller.signal,()=>new Promise<void>(r=>{release=r;}));
  let started=false;
  try {
   await vi.waitFor(()=>expect(release).toBeDefined());
   second=b.run({user:'b',provider:'fake'},controller.signal,async()=>{started=true;});
   await new Promise(r=>setTimeout(r,550));
   expect(started).toBe(false);
   expect((await pg.pool.query('SELECT count(*)::int AS n FROM model_call_leases')).rows[0].n).toBe(1);
   // The waiting admission polls the lease through short DB transactions. Wait for
   // one poll to finish, then assert no connection remains held during model work.
   await vi.waitFor(()=>expect(pg.pool.idleCount).toBe(pg.pool.totalCount),{timeout:1000,interval:20});
   release(); await Promise.all([first,second]);
   expect(started).toBe(true);
   expect((await pg.pool.query('SELECT count(*)::int AS n FROM model_call_leases')).rows[0].n).toBe(0);
  } finally {
   release?.();
   controller.abort();
   await Promise.allSettled([first,...(second?[second]:[])]);
  }
 });
});
