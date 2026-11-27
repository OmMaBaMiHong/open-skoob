import { expect,it } from 'vitest';
import { requirePool } from '@skoob/core/db';
import { runAsUser } from './auth-context.js';
import { isStudioTaskAlive,loadStudioTaskSnapshot,requestStudioTaskCancel,saveStudioTaskSnapshot,deleteStudioTaskSnapshot } from './task-store.js';
it('shares owner-scoped task state across workspace paths and preserves cancellation across progress writes',async()=>{
 const sessionId=crypto.randomUUID();
 await runAsUser('task-owner-a',async()=>{
  const snapshot={version:1 as const,sessionId,requestedIntent:'short_run' as const,updatedAt:10,execution:{id:crypto.randomUUID(),tool:'fake',label:'fake',status:'running' as const,startedAt:1}};
  await saveStudioTaskSnapshot('/instance-a',snapshot);
  try{
   expect(await loadStudioTaskSnapshot('/instance-b',sessionId)).toEqual(snapshot);
   expect(await isStudioTaskAlive(sessionId)).toBe(true);
   expect(await runAsUser('task-owner-b',()=>loadStudioTaskSnapshot('/instance-b',sessionId))).toBeNull();
   expect(await requestStudioTaskCancel(sessionId)).toBe(true);
   await saveStudioTaskSnapshot('/instance-a',{...snapshot,updatedAt:11});
   expect((await requirePool().query('SELECT cancel_requested FROM studio_task_snapshots WHERE session_id=$1',[sessionId])).rows[0].cancel_requested).toBe(true);
  }finally{await deleteStudioTaskSnapshot('/instance-a',sessionId);}
 });
});
