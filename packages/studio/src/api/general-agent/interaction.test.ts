import { beforeEach, describe, expect, it, vi } from "vitest";
import { workflowInteraction, type AgentInteractionBinding, type AgentInteractionCommand } from "@skoob/core/general-agent";
import { GeneralAgentError, type GeneralAgentStore } from "@skoob/core/db";
import type { GeneralAttachmentService } from "@skoob/core";
import { ApiError } from "../errors.js";
import { createGeneralAgentRoutes } from "./routes.js";
import { requestThinkingOverride, withRequestThinkingOverride } from "@skoob/core";

const base = "/api/v1/general-agent/interactions/book/2";
const binding: AgentInteractionBinding = { kind: "book", id: "2" };
let workflow = { workflowId: "book-2", version: 8, status: "paused", currentStepId: "source_analysis-3" };
const read = vi.fn(async (_owner: string, value: AgentInteractionBinding) => workflowInteraction(value, workflow, "来源分析"));
const execute = vi.fn(async (_owner: string, command: AgentInteractionCommand) => {
  if ((command.kind === "confirm" || command.kind === "reject") && (command.target.version !== workflow.version || command.target.stepId !== workflow.currentStepId || workflow.status !== "awaiting_review")) {
    throw new GeneralAgentError("DOMAIN_REVIEW_CONFLICT", "原领域审阅版本已变化", 409);
  }
  workflow = { ...workflow, version: workflow.version + 1, status: command.kind === "pause" ? "paused" : "running" };
});

it("reads the original tool receipt on demand through the same account, session, run and call boundary", async () => {
  const readToolReceipt=vi.fn(async(ownerId:string,sessionId:string,runId:string,callId:string)=>{
    if(ownerId!=="owner" || sessionId!=="session-1" || runId!=="run-1" || callId!=="provider-call") throw new GeneralAgentError("NOT_FOUND","工具记录不存在",404);
    return {callId,name:"read_source",status:"succeeded",receipt:{content:[{type:"text",text:"真实原始工具回执"}]}};
  });
  const receipts=createGeneralAgentRoutes({store:{readToolReceipt} as unknown as GeneralAgentStore,attachments:{} as GeneralAttachmentService,notify,
    identify:async c=>({userId:c.req.header("X-Owner")??null})});
  const path="/api/v1/general-agent/sessions/session-1/runs/run-1/tools/provider-call";
  expect((await receipts.request(path)).status).toBe(401);
  const result=await receipts.request(path,{headers});expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({callId:"provider-call",receipt:{content:[{type:"text",text:"真实原始工具回执"}]}});
  expect(readToolReceipt).toHaveBeenLastCalledWith("owner","session-1","run-1","provider-call");
  expect((await receipts.request(path,{headers:{"X-Owner":"stranger"}})).status).toBe(404);
  expect((await receipts.request(path.replace("session-1","another-session"),{headers})).status).toBe(404);
  expect(notify).not.toHaveBeenCalled();
});

it("adopts the owner's original session through its existing migration adapter without dispatching or opening another session",async()=>{
  const prepareSession=vi.fn(async(ownerId:string,id:string)=>{if(ownerId!=="owner"||id!=="original-book-create")throw new GeneralAgentError("NOT_FOUND","会话不存在",404);});
  const adopt=createGeneralAgentRoutes({store:{openInteraction:open} as unknown as GeneralAgentStore,attachments:{} as GeneralAttachmentService,notify,prepareSession,
    identify:async c=>({userId:c.req.header("X-Owner")??null})});
  const path="/api/v1/general-agent/sessions/original-book-create/adopt";
  expect((await adopt.request(path,{method:"POST"})).status).toBe(401);
  const response=await adopt.request(path,{method:"POST",headers});expect(response.status).toBe(200);expect(await response.json()).toEqual({sessionId:"original-book-create"});
  expect(prepareSession).toHaveBeenCalledExactlyOnceWith("owner","original-book-create");
  expect((await adopt.request(path,{method:"POST",headers:{"X-Owner":"stranger"}})).status).toBe(404);
  expect((await app().request(path,{method:"POST",headers})).status).toBe(503);
  expect(open).not.toHaveBeenCalled();expect(notify).not.toHaveBeenCalled();
});
const open = vi.fn(async () => ({ sessionId: "original-session" }));
const notify = vi.fn();
const app = () => createGeneralAgentRoutes({ store: { openInteraction: open } as unknown as GeneralAgentStore,
  attachments: {} as GeneralAttachmentService, notify, identify: async context => ({ userId: context.req.header("X-Owner") ?? null }),
  interactions: { book: { read, execute } },
});
const headers = { "X-Owner": "owner", "Content-Type": "application/json" };
const command = (kind: AgentInteractionCommand["kind"] = "resume"): AgentInteractionCommand => ({ requestId: "command-1", binding, kind,
  target: { workflowId: workflow.workflowId, version: workflow.version, stepId: workflow.currentStepId } });
beforeEach(() => { vi.clearAllMocks();workflow = { workflowId: "book-2", version: 8, status: "paused", currentStepId: "source_analysis-3" }; });

describe("shared business interaction routes", () => {
  it("returns the committed interaction snapshot when a second state read would fail", async () => {
    const accepted = workflowInteraction(binding, { ...workflow, version: workflow.version + 1, status: "running" }, "来源分析");
    const readOnce = vi.fn<typeof read>().mockResolvedValueOnce(workflowInteraction(binding, workflow, "来源分析"))
      .mockRejectedValue(new Error("state read unavailable"));
    const executeOnce = vi.fn(async () => accepted);
    const routes = createGeneralAgentRoutes({
      store: {} as GeneralAgentStore, attachments: {} as GeneralAttachmentService, notify,
      identify: async () => ({ userId: "owner" }),
      interactions: { book: { read: readOnce, execute: executeOnce } },
    });
    const response = await routes.request(base + "/actions", { method: "POST", headers, body: JSON.stringify(command()) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(accepted);
    expect(executeOnce).toHaveBeenCalledTimes(1);
    expect(readOnce).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("passes explicit thinking=%s through the strict command contract and domain ALS", async thinking => {
    let observed: boolean | undefined;
    execute.mockImplementationOnce(async () => { observed = requestThinkingOverride(); });
    const response = await withRequestThinkingOverride(!thinking, () => app().request(base + "/actions", {
      method: "POST", headers, body: JSON.stringify({ ...command(), thinking }),
    }));
    expect(response.status).toBe(200);
    expect(execute).toHaveBeenCalledWith("owner", expect.objectContaining({ thinking }));
    expect(observed).toBe(thinking);
  });
  it("reads authoritative paused state and resume action without starting a conversation or notifying a model worker", async () => {
    const response = await app().request(base, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(workflowInteraction(binding, workflow, "来源分析"));
    expect(read).toHaveBeenCalledExactlyOnceWith("owner", binding);
    expect(open).not.toHaveBeenCalled();expect(execute).not.toHaveBeenCalled();expect(notify).not.toHaveBeenCalled();
  });

  it("authorizes the resource before opening its canonical existing conversation", async () => {
    const response = await app().request(base + "/conversation", { method: "POST", headers, body: JSON.stringify({ sessionId: "selected-session" }) });
    expect(response.status).toBe(200);expect(await response.json()).toEqual({ sessionId: "original-session" });
    expect(open).toHaveBeenCalledExactlyOnceWith("owner", binding, "selected-session");
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0]!);
    read.mockRejectedValueOnce(new GeneralAgentError("NOT_FOUND", "无权访问", 404));
    const denied = await app().request(base + "/conversation", { method: "POST", headers, body: "{}" });
    expect(denied.status).toBe(404);expect(open).toHaveBeenCalledTimes(1);
  });

  it("prepares authorized legacy history before binding the returned original session without starting execution", async () => {
    const prepareConversation=vi.fn(async()=>"preserved-book-session");
    const prepared=createGeneralAgentRoutes({store:{openInteraction:open} as unknown as GeneralAgentStore,attachments:{} as GeneralAttachmentService,
      identify:async()=>({userId:"owner"}),notify,interactions:{book:{read,execute}},prepareConversation});
    const response=await prepared.request(base+"/conversation",{method:"POST",headers,body:JSON.stringify({sessionId:"legacy-session"})});
    expect(response.status).toBe(200);expect(prepareConversation).toHaveBeenCalledExactlyOnceWith("owner",binding,"legacy-session");
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(prepareConversation.mock.invocationCallOrder[0]!);
    expect(prepareConversation.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0]!);
    expect(open).toHaveBeenCalledExactlyOnceWith("owner",binding,"preserved-book-session");expect(execute).not.toHaveBeenCalled();expect(notify).not.toHaveBeenCalled();
  });

  it("executes one original domain command against the exact current target and returns its new authoritative state", async () => {
    const input = command();
    const response = await app().request(base + "/actions", { method: "POST", headers, body: JSON.stringify(input) });
    expect(response.status).toBe(200);
    expect(execute).toHaveBeenCalledExactlyOnceWith("owner", input);
    expect(await response.json()).toMatchObject({ binding, status: "running", running: true, target: { version: 9 }, actions: [{ kind: "pause", label: "暂停" }] });
    expect(notify).not.toHaveBeenCalled();expect(open).not.toHaveBeenCalled();
  });

  it("rejects another resource or workflow without calling the domain command", async () => {
    const inputs = [
      { ...command(), binding: { kind: "book", id: "another" } },
      { ...command(), target: { ...command().target, workflowId: "another-workflow" } },
    ];
    for (const [index, input] of inputs.entries()) {
      const response = await app().request(base + "/actions", { method: "POST", headers, body: JSON.stringify(input) });
      expect(response.status).toBe(index === 0 ? 400 : 409);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps original pause/resume semantics when progress changed and does not turn UI actions into another gate", async () => {
    const input = command("pause");
    workflow.version += 1;workflow.currentStepId = "source_analysis-4";workflow.status = "running";
    const response = await app().request(base + "/actions", { method: "POST", headers, body: JSON.stringify(input) });
    expect(response.status).toBe(200);expect(execute).toHaveBeenCalledExactlyOnceWith("owner", input);
    expect(await response.json()).toMatchObject({ status: "paused" });
  });

  it("passes review decision, version, step and feedback intact; old target cannot confirm twice", async () => {
    workflow.status = "awaiting_review";workflow.currentStepId = "episode_plan";
    const input = { ...command("reject"), feedback: "保留人物动机，调整第二集" };
    const response = await app().request(base + "/actions", { method: "POST", headers, body: JSON.stringify(input) });
    expect(response.status).toBe(200);expect(execute).toHaveBeenCalledExactlyOnceWith("owner", input);
    const replay = await app().request(base + "/actions", { method: "POST", headers, body: JSON.stringify(input) });
    expect(replay.status).toBe(409);expect(execute).toHaveBeenCalledTimes(2);expect(workflow.version).toBe(9);
    expect(await replay.json()).toMatchObject({ error: { code: "DOMAIN_REVIEW_CONFLICT" } });
  });

  it("preserves login, domain 403/404 and unavailable-port errors without leaking or opening a conversation", async () => {
    expect((await app().request(base)).status).toBe(401);
    read.mockRejectedValueOnce(new ApiError(403, "NO_ACCESS", "原作品无权访问"));
    const forbidden = await app().request(base, { headers });expect(forbidden.status).toBe(403);expect(await forbidden.json()).toMatchObject({ error: { code: "NO_ACCESS" } });
    read.mockRejectedValueOnce(new GeneralAgentError("NOT_FOUND", "不存在", 404));
    expect((await app().request(base, { headers })).status).toBe(404);
    expect((await app().request(base.replace("book/2", "source/unregistered"), { headers })).status).toBe(503);
    expect(open).not.toHaveBeenCalled();expect(execute).not.toHaveBeenCalled();
  });
});


it("retains original domain discussion access and does not let malformed domain fields bypass the General simulation gate", async () => {
  const submitMessage = vi.fn(async () => ({ messageId: "m", runId: "r", status: "queued" }));
  const authorizeDomainInput = vi.fn(async (owner: string, input: import("@skoob/core").AgentMessageInput) => {
    if (input.theater?.bookId === "foreign") throw new GeneralAgentError("NOT_YOUR_BOOK", "这不是你的书。", 403);
    return owner === "owner" && (input.theater?.bookId === "owned" || input.binding?.kind === "book");
  });
  const gate = createGeneralAgentRoutes({ store: { submitMessage } as unknown as GeneralAgentStore, attachments: {} as GeneralAttachmentService,
    identify: async () => ({ userId: "owner" }), notify, authorizeDomainInput });
  const body = { messageId: "m", sessionId: "s", parts: [{ type: "text", text: "讨论下一段剧情" }], model: { service: "selected", model: "selected" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "simulate" };
  const send = (extra: object) => gate.request("/api/v1/general-agent/sessions/s/messages", { method: "POST", headers, body: JSON.stringify({ ...body, ...extra }) });
  expect((await send({})).status).toBe(401); expect(submitMessage).not.toHaveBeenCalled();
  expect((await send({ theater: { bookId: "owned", sessionUid: "original-group", action: "reply" } })).status).toBe(202);
  expect((await send({ binding: { kind: "book", id: "owned" } })).status).toBe(202);
  expect((await send({ theater: { bookId: "foreign", sessionUid: "original-group", action: "reply" } })).status).toBe(403);
  expect((await send({ theater: { bookId: "owned", sessionUid: "original-group", action: "invented" } })).status).toBe(400);
  expect(submitMessage).toHaveBeenCalledTimes(2);
});

it("returns canonical business bindings in the existing session snapshot for workbench recovery",async()=>{
  const readSnapshot=vi.fn(async()=>({sessionKind:"general",cursor:4,messages:[],events:[],runs:[],artifacts:[],bindings:[{kind:"book",id:"41"}]}));
  const sessions=createGeneralAgentRoutes({store:{readSnapshot} as unknown as GeneralAgentStore,attachments:{list:async()=>[]} as unknown as GeneralAttachmentService,notify,
    identify:async()=>({userId:"owner"})});
  const response=await sessions.request("/api/v1/general-agent/sessions/s",{headers});
  expect(response.status).toBe(200);expect(await response.json()).toMatchObject({sessionId:"s",bindings:[{kind:"book",id:"41"}]});
  expect(readSnapshot).toHaveBeenCalledWith("owner","s",true,undefined);
});
