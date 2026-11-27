import {expect, it, vi} from "vitest";
import {unwrapAgentProfile} from "../agents/agent-profile-record.js";
import {AgentSync} from "../agents/agent-sync.js";
const completion = vi.hoisted(() => vi.fn());
vi.mock("../llm/provider.js", async original => ({...await original<typeof import("../llm/provider.js")>(), chatCompletion: completion}));
it("cards 包装选择同名档案，不把包装对象作为空卡保存", async () => {
 completion.mockResolvedValue({content:JSON.stringify({cards:[{name:"旁人",persona:"不属于总部"},{name:"总部",persona:"管理中枢",bio:"机构",roles:[{name:"部长"}]}]}),usage:{promptTokens:10,completionTokens:20,totalTokens:30,cost:{status:"not_billed",reason:"test"}}});
 const svc=new AgentSync({projectRoot:"/tmp/agent-wrapper",client:{} as never,model:"stub",language:"zh",onQuality:()=>{}});
 const result=await svc.generateCardResult("bk",{name:"总部",entityType:"Organization",context:"机构"});
 expect(result).toMatchObject({ok:true,card:{name:"总部",persona:"管理中枢",roles:[{name:"部长"}]}});
 expect(completion).toHaveBeenCalledTimes(1);
});

it("内部 roles 是当前档案的内容，不能误取第一个子角色", () => {
 const profile={name:"总部",persona:"中枢",roles:[{name:"部长",persona:"下属"}]};
 expect(unwrapAgentProfile(profile,"总部")).toBe(profile);
});
it("包装里的无关或重名档案不能串到目标实体", () => {
 expect(unwrapAgentProfile({cards:[{name:"别处"}]},"总部")).toBeNull();
 expect(unwrapAgentProfile({cards:[{name:"总部"},{name:"总部"}]},"总部")).toBeNull();
 expect(unwrapAgentProfile({roles:[{persona:"中枢"}]},"总部")).toMatchObject({name:"总部",persona:"中枢"});
});
