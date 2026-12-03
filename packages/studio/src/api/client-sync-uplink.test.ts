import { afterEach,beforeEach,expect,it,vi } from "vitest";
const state=vi.hoisted(()=>({local:true,enabled:true,query:vi.fn()}));
vi.mock("./local-runtime.js",()=>({isLocalRuntime:()=>state.local}));
vi.mock("@skoob/core/db",()=>({requirePool:()=>({query:state.query}),readPreference:async()=>({cloudEnabled:state.enabled,uploadToken:"test-upload-token"})}));
vi.mock("./local-cloud-proxy.js",()=>({cloudOrigin:()=>"https://cloud.example"}));
import { reportLoopEventToCloud,startClientSyncRetries } from "./client-sync-uplink.js";
beforeEach(()=>{state.query.mockReset();state.local=true;state.enabled=true;state.query.mockResolvedValue({rows:[{owner_user_id:"u1",title:"书名",execution_transfer:{direction:"incoming",bookId:"original",id:"transfer"}}]});});
afterEach(()=>vi.unstubAllGlobals());
it("retries progress reports while leaving linked chapter content to workspace sync",async()=>{
 const fetch=vi.fn().mockResolvedValueOnce(new Response("",{status:503})).mockResolvedValue(new Response("{}"));vi.stubGlobal("fetch",fetch);
 const payload={bookId:"copy",loopId:"retry-loop",snapshot:{version:20,steps:[{id:"chapter_write-1",type:"chapter_write",attempt:1,status:"confirmed",output:{content:"确认正文"}}]}};
 await reportLoopEventToCloud(payload);await reportLoopEventToCloud(payload);await reportLoopEventToCloud(payload);
 expect(fetch).toHaveBeenCalledTimes(2);expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({localBookId:"copy",cloudBookId:"original",transferId:"transfer",chapters:[]});
 expect(fetch.mock.calls[1][1].headers).toMatchObject({Authorization:"Bearer test-upload-token","X-Skoob-User":"u1"});
 expect(state.query.mock.calls[0][0]).toContain("WHERE slug = $1");
});
it("does not upload when disabled or running on the platform",async()=>{
 const fetch=vi.fn();vi.stubGlobal("fetch",fetch);const p={bookId:"other",snapshot:{steps:[{id:"intent",type:"intent",attempt:1,status:"confirmed"}]}};
 state.enabled=false;await reportLoopEventToCloud(p);state.local=false;state.enabled=true;await reportLoopEventToCloud(p);expect(fetch).not.toHaveBeenCalled();
});

it("restores pending uploads after a process restart and clears the marker only after acknowledgement",async()=>{
 const fetch=vi.fn().mockResolvedValue(new Response("{}"));vi.stubGlobal("fetch",fetch);
 state.query.mockImplementation(async(sql:string)=>({rows:sql.includes("WHERE cloud_sync_pending IS NOT NULL")?[{slug:"restart-copy",cloud_sync_pending:{loopId:"restart-loop"}}]:[{owner_user_id:"u1",title:"重启续传",execution_transfer:null}]}));
 const read=vi.fn().mockResolvedValue({version:21,steps:[{id:"chapter_write-1",type:"chapter_write",attempt:1,status:"confirmed",output:{content:"  原样保留正文\n"}}]});
 const stop=startClientSyncRetries(read);
 try {
   await vi.waitFor(()=>expect(state.query.mock.calls.some(([sql])=>sql.includes("SET cloud_sync_pending=NULL"))).toBe(true));
   expect(read).toHaveBeenCalledWith("restart-loop");expect(JSON.parse(fetch.mock.calls[0][1].body).chapters[0].content).toBe("  原样保留正文\n");
 } finally {stop();}
});

it("loads the complete status directory for a partial event only with cloud sync enabled", async () => {
 const fetch=vi.fn().mockResolvedValue(new Response("{}"));vi.stubGlobal("fetch",fetch);
 const stateRow={id:"worldview",type:"worldview",attempt:1,status:"confirmed"};
 const read=vi.fn().mockResolvedValue({version:4,steps:[stateRow,{...stateRow,id:"outline",type:"outline"}]});
 const payload={bookId:"book",loopId:"progress-loop",snapshot:{version:4,steps:[stateRow]}};
 state.enabled=false;await reportLoopEventToCloud(payload,read);expect(read).not.toHaveBeenCalled();
 state.enabled=true;await reportLoopEventToCloud(payload,read);await reportLoopEventToCloud(payload,read);
 expect(read).toHaveBeenCalledTimes(1);expect(JSON.parse(fetch.mock.calls[0][1].body).stepSummary).toContain("已完成 2 步");
});
