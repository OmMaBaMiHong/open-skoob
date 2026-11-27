import { describe, expect, it, vi } from "vitest";
import { mergeCurrentAgentProfile, readCurrentAgentProfile } from "../agents/profile-read.js";
import type { AgentRecord } from "../db/agent-store.js";
import type { AgentMediaLibrary } from "../agent-media/read.js";
const current = { uid:"a-1",name:"新名",persona:"当前性格",bio:"",appearance:"当前外貌",goal:"",plotWeight:0,
  flowTags:[],profileExtra:{camp:"本人修改",missing:""},coverKey:"old-thumb.webp" } as unknown as AgentRecord;
describe("one current Agent profile across historical projections",()=>{
  it("keeps PG nonempty fields after rename, fills gaps and retains graph-only facts by UID",()=>{
    expect(mergeCurrentAgentProfile(current,{uid:"a-1",name:"旧名",persona:"图旧性格",bio:"图独有经历",goal:"图目标",plot_weight:88,
      appearance:"图旧外貌",profile_extra:JSON.stringify({camp:"旧阵营",missing:"图独有补充"}),events:["第一章相遇"]},
      {uid:"a-1",name:"更旧名",persona:"快照旧性格",abilities:"快照独有能力"})).toMatchObject({uid:"a-1",name:"新名",persona:"当前性格",bio:"图独有经历",
      appearance:"当前外貌",goal:"图目标",plotWeight:0,plot_weight:0,profileExtra:{camp:"本人修改",missing:"图独有补充"},events:["第一章相遇"],abilities:"快照独有能力",coverKey:"old-thumb.webp"});
  });
  it("never borrows another same-name UID's fields",()=>{expect(mergeCurrentAgentProfile(current,{uid:"a-2",name:"新名",goal:"别人的目标"}).goal).toBe("");});
  it("checks the original ACL before private fields or media",async()=>{
    const authorize=vi.fn(async()=>{throw new Error("denied");}),readAgent=vi.fn(),readMedia=vi.fn();
    await expect(readCurrentAgentProfile("a-1",{authorize,readAgent,readMedia})).rejects.toThrow("denied");
    expect(readAgent).not.toHaveBeenCalled();expect(readMedia).not.toHaveBeenCalled();
  });
  it("returns PG data and old cover plus original views without waiting for graph projection",async()=>{
    const media={agentUid:"a-1",name:"新名",primaryMediaId:1,media:[{id:1,agentUid:"a-1",source:"legacy-cover",isOriginal:false,isPrimary:true,url:"signed-old-thumb"},
      {id:2,agentUid:"a-1",source:"upload",view:"front",isOriginal:true,isPrimary:false,url:"signed-front"},
      {id:3,agentUid:"a-1",source:"upload",view:"side",isOriginal:true,isPrimary:false,url:"signed-side"}]} as AgentMediaLibrary;
    const order:string[]=[];const ports={authorize:async()=>{order.push("acl");},readAgent:async()=>{order.push("pg");return current;},readMedia:async()=>{order.push("media");return media;}};
    const result=await readCurrentAgentProfile("a-1",ports,{uid:"a-1",name:"投影未同步"});
    expect(result).toMatchObject({agentUid:"a-1",profile:{name:"新名"},mediaRef:{href:"/api/v1/agents/a-1/media"},media});
    expect(order).toEqual(["acl","pg","media"]);expect(result?.media?.media[0]?.isOriginal).toBe(false);
  });
});
