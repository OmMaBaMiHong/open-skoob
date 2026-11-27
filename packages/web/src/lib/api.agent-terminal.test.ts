import {afterEach,expect,it,vi} from "vitest";
import {callAgent} from "./api";
afterEach(()=>vi.unstubAllGlobals());
it("preserves an authoritative failed General run receipt from the compatibility job rather than turning it into an unknown send",async()=>{
 const response={error:{code:"AGENT_ACTION_FAILED",message:"模型已失败，已有内容保留"},details:{generalRunId:"actual-failed-run",toolExecutions:[]}};
 const fetcher=vi.fn().mockResolvedValueOnce({ok:true,json:async()=>({jobId:"original-job"})}).mockResolvedValueOnce({ok:true,json:async()=>({status:"completed",response,httpStatus:502})});vi.stubGlobal("fetch",fetcher);
 await expect(callAgent({background:true,instruction:"原任务",sessionId:"same",messageId:"same-message"})).resolves.toEqual(response);
 expect(JSON.parse(fetcher.mock.calls[0]![1].body).messageId).toBe("same-message");expect(fetcher).toHaveBeenCalledTimes(2);
});
it("keeps an unconfirmed gateway failure throwable when there is no authoritative run receipt",async()=>{
 vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce({ok:true,json:async()=>({jobId:"job"})}).mockResolvedValueOnce({ok:true,json:async()=>({status:"completed",response:{error:{message:"网关未确认"}},httpStatus:502})}));
 await expect(callAgent({background:true,instruction:"原任务",sessionId:"same"})).rejects.toMatchObject({status:502,message:"网关未确认"});
});
