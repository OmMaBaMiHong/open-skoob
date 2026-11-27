// @vitest-environment jsdom
import {beforeEach,expect,it,vi} from "vitest";
import {GeneralAgentDraft} from "./general-agent-draft";
import {createGeneralSession,sendGeneralMessage,uploadGeneralAttachment} from "./general-agent-api";
import {readAuth} from "./auth-storage";
import {emptyGeneralAgentState} from "./general-agent-state";
vi.mock("./auth-storage",()=>({readAuth:vi.fn(()=>({userId:"owner",token:"token"})),AUTH_CHANGED_EVENT:"auth"}));
vi.mock("./general-agent-api",()=>({createGeneralSession:vi.fn(),sendGeneralMessage:vi.fn(),answerGeneralQuestion:vi.fn(),uploadGeneralAttachment:vi.fn()}));
beforeEach(()=>{localStorage.clear();vi.clearAllMocks();vi.mocked(readAuth).mockReturnValue({userId:"owner",token:"token"});vi.mocked(createGeneralSession).mockResolvedValue({sessionId:"wrong-general-session"});vi.mocked(sendGeneralMessage).mockResolvedValue({messageId:"message",runId:"run",status:"queued"});});

it("carries completed upload receipts into production without sending or clearing the creative draft",async()=>{
 let complete!:(value:Awaited<ReturnType<typeof uploadGeneralAttachment>>)=>void;
 vi.mocked(uploadGeneralAttachment).mockImplementation(()=>new Promise(resolve=>{complete=resolve;}));
 const draft=new GeneralAgentDraft("attachment-session",localStorage,{key:"production"});
 draft.setText("沿用这份剧本附件");draft.addFiles([new File(["剧本正文"],"剧本.txt")]);
 await vi.waitFor(()=>expect(uploadGeneralAttachment).toHaveBeenCalledOnce());
 let settled=false;const prepared=draft.prepareReferences().then(value=>{settled=true;return value;});
 await Promise.resolve();expect(settled).toBe(false);
 complete({id:"uploaded-script",revision:3,status:"ready",filename:"剧本.txt",mimeType:"text/plain",byteLength:12} as Awaited<ReturnType<typeof uploadGeneralAttachment>>);
 expect(await prepared).toEqual([{kind:"attachment",id:"uploaded-script",revision:3}]);
 expect(draft.getSnapshot()).toMatchObject({text:"沿用这份剧本附件",phase:"idle",pending:null});
 expect(draft.getSnapshot().files).toHaveLength(1);expect(sendGeneralMessage).not.toHaveBeenCalled();
});

it("isolates two users of the same mother template in the same browser entry, including uncertain retries",async()=>{
 const transport={key:"book-create:same-entry",createSession:vi.fn(async()=>({sessionId:"user-a-session"})),
  submit:vi.fn(async()=>{throw new TypeError("回执丢失");})};
 const selection={model:{service:"chosen",model:"model"},selectedSkillAssetIds:["77885"],selectedAgentAssetIds:[],
  capabilityRefs:[{kind:"book-team",id:"shared-mother"}],creationStrategy:"fast" as const};
 const first=new GeneralAgentDraft(null,localStorage,transport);
 first.setText("林甲的青盐账册");first.addReference({kind:"attachment",id:"private-a",revision:1});
 await expect(first.send(selection)).rejects.toThrow("回执丢失");
 const pending=first.getSnapshot().pending;
 vi.mocked(readAuth).mockReturnValue({userId:"other",token:"other-token"});
 const second=new GeneralAgentDraft(null,localStorage,transport);
 expect(second.getSnapshot()).toMatchObject({sessionId:null,text:"",references:[],files:[],pending:null,phase:"idle"});
 second.setText("周乙的赤铜驿印");
 expect(()=>first.send(selection)).toThrow("请使用原账号登录后再发送");
 expect(transport.submit).toHaveBeenCalledTimes(1);
 vi.mocked(readAuth).mockReturnValue({userId:"owner",token:"token"});
 const restored=new GeneralAgentDraft(null,localStorage,transport);
 expect(restored.getSnapshot()).toMatchObject({text:"林甲的青盐账册",sessionId:"user-a-session",pending,phase:"uncertain"});
 expect(restored.getSnapshot().pending?.capabilityRefs).toEqual(selection.capabilityRefs);
});
it("publishes a new domain session only after conversation adoption completes",async()=>{
 let complete!:()=>void;
 const adopted=new Promise<void>(resolve=>{complete=resolve;});
 const prepareSession=vi.fn(()=>adopted);
 const draft=new GeneralAgentDraft(null,localStorage,{key:"new-entry",createSession:async()=>({sessionId:"new-session"}),prepareSession});
 const ready=draft.ensureSession();
 await vi.waitFor(()=>expect(prepareSession).toHaveBeenCalledOnce());
 expect(draft.getSnapshot().sessionId).toBeNull();
 complete();await expect(ready).resolves.toBe("new-session");
 expect(draft.getSnapshot().sessionId).toBe("new-session");
});
it("reports the failed filename and cause, then retries only that upload with its original identity", async () => {
 const upload=vi.mocked(uploadGeneralAttachment);
 upload.mockReset();
 upload.mockImplementation(async (_session,_id,file,filename) => {
  if(filename==="失败原稿.txt") throw new Error("本地数据库连接失败");
  return {id:"kept-file",revision:1,filename,mimeType:"text/plain",byteLength:file.size,status:"stored"};
 });
 const draft=new GeneralAgentDraft("existing-session",localStorage);
 draft.setText("拆解这两份资料");
 draft.addFiles([new File(["first"],"失败原稿.txt"),new File(["second"],"成功原稿.txt")]);
 const selection={model:{service:"chosen",model:"model"},selectedSkillAssetIds:[],selectedAgentAssetIds:[],capabilityRefs:[],creationStrategy:"fast" as const};
 await expect(draft.send(selection)).rejects.toThrow("失败原稿.txt：本地数据库连接失败");
 expect(draft.getSnapshot()).toMatchObject({text:"拆解这两份资料",phase:"idle",pending:null});
 expect(sendGeneralMessage).not.toHaveBeenCalled();
 const original=upload.mock.calls.find(call=>call[3]==="失败原稿.txt")!;
 upload.mockImplementation(async (_session,_id,file,filename)=>({id:"recovered-file",revision:1,filename,mimeType:"text/plain",byteLength:file.size,status:"stored"}));
 await draft.send(selection);
 const retry=upload.mock.calls.at(-1)!;
 expect(retry.slice(0,4)).toEqual(original.slice(0,4));
 expect(upload.mock.calls.filter(call=>call[3]==="成功原稿.txt")).toHaveLength(1);
 expect(sendGeneralMessage).toHaveBeenCalledWith(expect.objectContaining({parts:[{type:"text",text:"拆解这两份资料"},{type:"resource",ref:{kind:"attachment",id:"recovered-file",revision:1}},{type:"resource",ref:{kind:"attachment",id:"kept-file",revision:1}}]}),expect.any(AbortSignal));
});
it("accepts a replacement file on upload retry without forcing the old name and size",async()=>{
 vi.mocked(uploadGeneralAttachment).mockRejectedValueOnce(new Error("上传中断")).mockResolvedValueOnce({id:"replacement",revision:1,filename:"新版.txt",mimeType:"text/plain",byteLength:12,status:"stored"});
 const draft=new GeneralAgentDraft("existing-session",localStorage);draft.addFiles([new File(["old"],"旧稿.txt")]);
 await vi.waitFor(()=>expect(draft.getSnapshot().files[0]?.status).toBe("failed"));
 const uploadId=draft.getSnapshot().files[0]!.uploadId;
 draft.retryFile(uploadId,new File(["changed file"],"新版.txt"));
 await vi.waitFor(()=>expect(draft.getSnapshot().files[0]?.status).toBe("stored"));
 expect(draft.getSnapshot().files[0]).toMatchObject({filename:"新版.txt",size:12,attachment:{id:"replacement"}});
 expect(vi.mocked(uploadGeneralAttachment).mock.calls[1]![3]).toBe("新版.txt");
});
it("prepares the original domain session before uploading and retries its exact pending message after reload through the same submit port",async()=>{
 const order:string[]=[];
 const transport={key:"book-create:guided",createSession:vi.fn(async()=>{order.push("create");return {sessionId:"original-intent"};}),
 prepareSession:vi.fn(async()=>{order.push("prepare");}),submit:vi.fn(async()=>{throw new TypeError("回执丢失");})};
 vi.mocked(uploadGeneralAttachment).mockImplementation(async()=>{order.push("upload");return {id:"source-file",revision:4,status:"ready",filename:"原稿.txt",mimeType:"text/plain",byteLength:6} as Awaited<ReturnType<typeof uploadGeneralAttachment>>;});
 const draft=new GeneralAgentDraft(null,localStorage,transport);draft.setText("原意图与补充");draft.addFiles([new File(["原稿"],"原稿.txt")]);
 const selection={model:{service:"explicit",model:"original-model"},selectedSkillAssetIds:["42"],selectedSkillVersions:{"42":3},selectedAgentAssetIds:[],
 capabilityRefs:[{kind:"book-team",id:"mother"}],creationStrategy:"simulate" as const,thinking:false,
 bookContext:{sessionKind:"book-create" as const,brainstormCardId:"original-brainstorm",promptRefs:[{kind:"prompt-template-once" as const,id:"original-prompt"}],approvalPolicy:"review" as const,creationMode:"guided" as const}};
 await expect(draft.send(selection)).rejects.toThrow("回执丢失");expect(order).toEqual(["create","prepare","upload"]);expect(createGeneralSession).not.toHaveBeenCalled();expect(sendGeneralMessage).not.toHaveBeenCalled();
 const original=draft.getSnapshot().pending;expect(original).toMatchObject({...selection,sessionId:"original-intent",parts:[{type:"text",text:"原意图与补充"},{type:"resource",ref:{kind:"attachment",id:"source-file",revision:4}}]});
 const accepted={...transport,submit:vi.fn(async()=>({messageId:original!.messageId,runId:"real-general-run",status:"succeeded" as const}))};
 const restored=new GeneralAgentDraft(null,localStorage,accepted);await restored.send({...selection,thinking:true,model:{service:"other",model:"changed"},bookContext:{sessionKind:"book-create",brainstormCardId:"changed"}});
 expect(accepted.submit).toHaveBeenCalledWith(original,expect.any(AbortSignal));expect(transport.createSession).toHaveBeenCalledTimes(1);expect(uploadGeneralAttachment).toHaveBeenCalledTimes(1);expect(restored.getSnapshot().phase).toBe("idle");
});
it("acknowledges a known run with a domain error while retaining the editable draft and allowing an explicit new request",async()=>{
 const submit=vi.fn().mockResolvedValueOnce({runId:"finished-run",domainError:"尚未生成意图卡，请补充要求"}).mockResolvedValueOnce({runId:"new-run"});
 const draft=new GeneralAgentDraft("original-intent",localStorage,{submit});draft.setText("原补充要求");
 const selection={model:{service:"old",model:"model"},selectedSkillAssetIds:[],selectedAgentAssetIds:[],capabilityRefs:[],creationStrategy:"fast" as const};
 const first=await draft.send(selection);expect(first.domainError).toContain("尚未生成");expect(draft.getSnapshot()).toMatchObject({phase:"idle",pending:null,text:"原补充要求"});
 draft.setText("用户明确修改后的要求");await draft.send({...selection,model:{service:"new",model:"changed"}});
 expect(submit.mock.calls[1]![0].messageId).not.toBe(submit.mock.calls[0]![0].messageId);expect(submit.mock.calls[1]![0].model.model).toBe("changed");
});

it("unlocks a restored intent after a matching rate-limited run and sends only when the author chooses to retry", async () => {
  const submit = vi.fn().mockRejectedValueOnce(new TypeError("回执丢失")).mockResolvedValueOnce({ runId: "new-run" });
  const transport = { key: "workbench-recovery", retainSession: true, submit };
  const draft = new GeneralAgentDraft("original-intent", localStorage, transport);
  draft.setText("保留原创作要求");
  draft.addReference({ kind: "attachment", id: "original-file", revision: 2 });
  const selection = { model: { service: "original", model: "rate-limited" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [],
    capabilityRefs: [], creationStrategy: "fast" as const, bookContext: { sessionKind: "book-create" as const } };
  await expect(draft.send(selection)).rejects.toThrow("回执丢失");
  const original = draft.getSnapshot().pending!;
  const restored = new GeneralAgentDraft("original-intent", localStorage, transport);
  const state = { ...emptyGeneralAgentState("original-intent"), messages: [{ messageId: original.messageId, role: "user" as const,
    parts: original.parts, runId: "old-run", order: 1 }], runs: { "old-run": { id: "old-run", status: "failed" as const,
    summary: "429: Upstream rate limit exceeded, please retry later", cancelRequested: false } } };
  expect(restored.reconcileFailedIntent({ ...state, sessionId: "other-session" })).toBe(false);
  expect(restored.reconcileFailedIntent({ ...state, messages: [] })).toBe(false);
  expect(restored.reconcileFailedIntent({ ...state, runs: { "old-run": { ...state.runs["old-run"], status: "running" } } })).toBe(false);
  expect(restored.reconcileFailedIntent(state)).toBe(true);
  expect(restored.getSnapshot()).toMatchObject({ pending: null, phase: "idle", text: "保留原创作要求",
    references: [{ kind: "attachment", id: "original-file", revision: 2 }], error: state.runs["old-run"].summary });
  expect(submit).toHaveBeenCalledTimes(1);
  await restored.send({ ...selection, model: { service: "other", model: "glm-5.3-flash" } });
  expect(submit.mock.calls[1]![0]).toMatchObject({ sessionId: original.sessionId, parts: original.parts,
    model: { service: "other", model: "glm-5.3-flash" } });
  expect(submit.mock.calls[1]![0].messageId).not.toBe(original.messageId);
});
