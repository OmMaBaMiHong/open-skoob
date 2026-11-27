import { AsyncLocalStorage } from "node:async_hooks";
import { expect,it,vi } from 'vitest';
import { BackgroundQueue } from './background-queue.js';
it('caps work and waiting while allowing another task to finish independently',async()=>{
 const queue=new BackgroundQueue(2,1);const starts:number[]=[];const release:Array<()=>void>=[];
 const run=(id:number)=>queue.run(async()=>{starts.push(id);await new Promise<void>(r=>{release[id]=r;});});
 const a=run(0),b=run(1),c=run(2);
 await vi.waitFor(()=>expect(starts).toEqual([0,1]));
 await expect(run(3)).rejects.toThrow('队列已满');
 release[0]();await vi.waitFor(()=>expect(starts).toEqual([0,1,2]));
 release[1]();release[2]();await Promise.all([a,b,c]);
});

it('retains each queued user context instead of inheriting the previous worker', async () => {
 const identity=new AsyncLocalStorage<string>(); const queue=new BackgroundQueue(1,2);
 let release!:()=>void;
 const first=identity.run('alice',()=>queue.run(async()=>{await new Promise<void>(resolve=>{release=resolve;});return identity.getStore();}));
 const second=identity.run('bob',()=>queue.run(async()=>identity.getStore()));
 await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 release();
 expect(await first).toBe('alice'); expect(await second).toBe('bob');
});

it('removes cancelled waiting work without starting it or blocking the next user', async () => {
 const queue = new BackgroundQueue(1, 2); const cancelled = new AbortController();
 let release!: () => void; const execute = vi.fn(async () => undefined);
 const first = queue.run(async () => { await new Promise<void>(resolve => { release = resolve; }); });
 const second = queue.run(execute, cancelled.signal);
 const rejected = expect(second).rejects.toThrow('cancelled');
 const third = queue.run(async () => 'next');
 cancelled.abort(new Error('cancelled')); await rejected;
 await vi.waitFor(() => expect(release).toBeTypeOf('function')); release();
 await first; expect(await third).toBe('next'); expect(execute).not.toHaveBeenCalled();
});
