import { expect,it,vi } from 'vitest';
import { requirePool,appendWorkbenchEvent } from '@skoob/core/db';
import { WorkbenchEventHub } from './workbench-event-hub.js';
it('shares a listener per instance, publishes only after commit, and replays on another instance',async()=>{
 const pool=requirePool(),a=new WorkbenchEventHub(pool),b=new WorkbenchEventHub(pool);
 const book=crypto.randomUUID();const wakeA=vi.fn(),wakeB=vi.fn();
 const stopA=await a.watch(book,wakeA),stopA2=await a.watch(book,vi.fn()),stopB=await b.watch(book,wakeB);
 const client=await pool.connect();
 try{
  await client.query('BEGIN');await appendWorkbenchEvent(client,book,'chat:round',{bookId:book});
  await new Promise(r=>setTimeout(r,30));expect(wakeA).not.toHaveBeenCalled();expect(wakeB).not.toHaveBeenCalled();
  await client.query('COMMIT');await vi.waitFor(()=>expect(wakeB).toHaveBeenCalled());
  expect(await b.read(book,0)).toMatchObject([{sequence:1,event:'chat:round'}]);
  expect(await b.read(book,1)).toEqual([]);
 }finally{client.release();stopA();stopA2();stopB();a.close();b.close();await pool.query('DELETE FROM workbench_events WHERE book_id=$1',[book]);await pool.query('DELETE FROM workbench_streams WHERE book_id=$1',[book]);}
});
