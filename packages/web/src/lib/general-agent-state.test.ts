import { expect, it } from "vitest";
import { PublicEventSchema, type GeneralSessionSnapshot, type PublicEvent, type PublicEventData } from "./general-agent-contracts";
import * as projection from "./general-agent-state";

const event = (seq: number, data: PublicEventData, runId = "run"): PublicEvent => ({ eventId: `event-${seq}`, sessionId: "session", runId, seq, createdAt: "2026-09-22T00:00:00Z", ...data } as PublicEvent);
const question = { questionId: "question", question: "是否继续？", options: ["继续", "停止"], revision: 1 };
const user = { messageId: "input", role: "user" as const, parts: [{ type: "text" as const, text: "补充要求" }] };
const tool = { callId: "call", name: "read_attachment", label: "读取材料", status: "executing" as const };
const receive = (events: PublicEvent[]) => events.reduce(projection.receiveGeneralEvent, projection.emptyGeneralAgentState("session"));

it("shares native activity and lets the observed business workflow report pause or review",() => {
  const stopped: string[]=[];
  const paused={ running: false,message: "已暂停" };
  const waiting=receive([event(1,{ type: "status",payload: { status: "waiting_external",summary: "等待专业任务" } })]);
  expect(projection.generalInteractionActivity(waiting,id => stopped.push(id),paused)).toBe(paused);
  const running=receive([event(1,{ type: "status",payload: { status: "running",summary: "正在读取资料" } })]);
  const activity=projection.generalInteractionActivity(running,id => stopped.push(id),paused)!;
  expect(activity.running).toBe(true);expect(activity.message).toBe("正在读取资料");activity.onStop!();expect(stopped).toEqual(["run"]);
  const review=receive([event(1,{ type: "status",payload: { status: "waiting_user",summary: "等你回答" } })]);
  expect(projection.generalInteractionActivity(review,() => {})).toBeUndefined();
});

it("projects the latest activity in event order without reordering the tool history", () => {
  const events = [event(1, { type: "status", payload: { status: "running", summary: "正在等待模型响应" } }),
    event(2, { type: "tool", payload: { ...tool, status: "succeeded", summary: "读取完成" } }),
    event(3, { type: "status", payload: { status: "waiting_external", summary: "正在拆书：入库师 3/1492" } })];
  const state = receive(events);
  expect(state).toMatchObject({ activities: { run: "正在拆书：入库师 3/1492" } });
  const value = snapshot(events);
  value.runs = [{ id: "run", status: "waiting_external", summary: "专业任务正在执行", revision: 1, cancelRequested: false }];
  expect(projection.hydrateGeneralSnapshot(projection.emptyGeneralAgentState("session"), value))
    .toMatchObject({ activities: { run: "正在拆书：入库师 3/1492" } });
  expect(state.tools["run:call"]?.order).toBe(2);
});

it("updates output activity from the actual streamed reply and keeps cancellation visible", () => {
  const state = receive([event(1, { type: "status", payload: { status: "running", summary: "正在等待模型响应" } }),
    event(2, { type: "message", payload: { messageId: "reply", role: "assistant", parts: [{ type: "text", text: "分析原文" }], final: false } })]);
  expect(state).toMatchObject({ activities: { run: "正在输出回复 · 已输出 4 字" } });
  const cancelled = projection.confirmGeneralCancellation(state, "run", "cancelling");
  const next = projection.receiveGeneralEvent(cancelled, event(3, { type: "tool", payload: tool }));
  expect(next).toMatchObject({ activities: { run: "正在停止" } });
});

it("shows parsing activity only for attachments referenced by the current run", () => {
  const state = receive([event(1, { type: "message", payload: { ...user, parts: [{ type: "resource", ref: { kind: "attachment", id: "book", revision: 1 } }] } }),
    event(2, { type: "status", payload: { status: "waiting_resources", summary: "等待附件处理" } })]);
  state.attachments = [{ id: "book", revision: 1, filename: "仙逆.txt", mimeType: "text/plain", byteLength: 13885376, status: "parsing", kind: "text", ocrPages: [] }];
  expect(projection.generalRunActivity(state, "run")).toBe("正在解析《仙逆.txt》");
  expect(projection.generalRunActivity(state, "other")).toBe("已接收，等待执行");
});

it("keeps a pending question visible when an unrelated running update arrives", () => {
  const state = receive([event(1, { type: "question", payload: question }), event(2, { type: "status", payload: { status: "running", summary: "已收到补充，等待应用" } })]);
  expect(state.questions.run).toEqual(question);
});

it.each(["answered", "closed"] as const)("removes a question only after its durable %s event, including snapshot replay", state => {
  const resolved = PublicEventSchema.parse(event(2, { type: "question", payload: { ...question, state } }));
  const events = [event(1, { type: "question", payload: question }), resolved];
  expect(receive(events).questions).toEqual({});
  expect(projection.hydrateGeneralSnapshot(projection.emptyGeneralAgentState("session"), snapshot(events)).questions).toEqual({});
});

it("does not close a newer question when an older question is resolved", () => {
  const state = receive([event(1, { type: "question", payload: { ...question, questionId: "new-question", revision: 2 } }),
    event(2, { type: "question", payload: { ...question, state: "answered" } })]);
  expect(state.questions.run?.questionId).toBe("new-question");
});

it("does not close a newer revision of the same question", () => {
  const state = receive([event(1, { type: "question", payload: { ...question, revision: 2 } }),
    event(2, { type: "question", payload: { ...question, state: "answered" } })]);
  expect(state.questions.run?.revision).toBe(2);
});

it("closes the question when the run has actually stopped", () => {
  expect(receive([event(1, { type: "question", payload: question }), event(2, { type: "status", payload: { status: "cancelled", summary: "已停止" } })]).questions).toEqual({});
});

it("marks only unconsumed inputs cancelled when a run is stopped", () => {
  const state = receive([event(1, { type: "message", payload: user }),
    event(2, { type: "message", payload: { ...user, messageId: "consumed" } }),
    event(3, { type: "input_applied", payload: { messageId: "consumed", appliedTo: "current_turn" } }),
    event(4, { type: "status", payload: { status: "cancelled", summary: "已停止" } })]);
  expect(projection.generalInputStatus(state, "input")).toBe("cancelled");
  expect(projection.generalInputStatus(state, "consumed")).toBe("current_turn");
});

it("uses the durable cancelled input state after reload", () => {
  const value = snapshot([event(1, { type: "message", payload: user })]);
  value.messages.push({ messageId: "input", sessionId: "session", parts: user.parts, model: { service: "chosen", model: "chosen" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast", state: "cancelled" });
  const restored = projection.hydrateGeneralSnapshot(projection.emptyGeneralAgentState("session"), value);
  expect(projection.generalInputStatus(restored, "input")).toBe("cancelled");
});

it("preserves pending and next-task acknowledgements", () => {
  const pending = receive([event(1, { type: "message", payload: user })]);
  expect(projection.generalInputStatus(pending, "input")).toBe("pending");
  const queued = projection.receiveGeneralEvent(pending, event(2, { type: "input_applied", payload: { messageId: "input", appliedTo: "next_task" } }));
  expect(projection.generalInputStatus(queued, "input")).toBe("next_task");
});

function snapshot(events: PublicEvent[]): GeneralSessionSnapshot {
  return { sessionId: "session", sessionKind: "general", cursor: events.length, events, messages: [], runs: [], artifacts: [], attachments: [] };
}

it.each(["cancelled", "unknown", "succeeded", "failed"] as const)("does not keep running text after a %s tool event without a summary", status => {
  const events = [event(1, { type: "tool", payload: { ...tool, callId: "saved", status: "succeeded", summary: "返回 5 条来源记录" } }),
    event(2, { type: "tool", payload: { ...tool, summary: "正在搜索网页" } }),
    event(3, { type: "tool", payload: { ...tool, status } })];
  for (const state of [receive(events), projection.hydrateGeneralSnapshot(projection.emptyGeneralAgentState("session"), snapshot(events))]) {
    expect(state.tools["run:call"]).toMatchObject({ status, order: 2 });
    expect(state.tools["run:call"]?.summary).toBeUndefined();
    expect(state.tools["run:saved"]?.summary).toBe("返回 5 条来源记录");
  }
});

it("keeps messages and tools in their first-event order while replacing streamed content and tool progress", () => {
  const events = [event(1, { type: "message", payload: user }),
    event(2, { type: "message", payload: { messageId: "explanation", role: "assistant", parts: [{ type: "text", text: "正在读取" }], final: false } }),
    event(3, { type: "tool", payload: tool }),
    event(4, { type: "tool", payload: { ...tool, status: "failed", summary: "读取失败" } }),
    event(5, { type: "message", payload: { messageId: "explanation", role: "assistant", parts: [{ type: "text", text: "材料读取未完成" }], final: false } }),
    event(6, { type: "message", payload: { messageId: "answer", role: "assistant", parts: [{ type: "text", text: "已保留其他分析" }], final: true } })];
  const state = receive(events);
  const timeline = projection.generalAgentTimeline(state);
  expect(timeline.map(item => [item.kind, item.order])).toEqual([["message", 1], ["message", 2], ["tool", 3], ["message", 6]]);
  expect(timeline[1]).toMatchObject({ parts: [{ type: "text", text: "材料读取未完成" }] });
  expect(timeline[2]).toMatchObject({ status: "failed", summary: "读取失败" });
  expect(projection.generalAgentTimeline(projection.hydrateGeneralSnapshot(projection.emptyGeneralAgentState("session"), snapshot(events)))).toEqual(timeline);
});

it("hydrates projected pages with gaps and preserves loaded history across a reconnect snapshot",()=>{
  const current={...snapshot([event(31,{type:"message",payload:{...user,messageId:"new",parts:[{type:"text",text:"新内容"}]}},"new-run")]),cursor:40,projected:true,historyCursor:20};
  let state=projection.hydrateGeneralSnapshot(projection.emptyGeneralAgentState("session"),current);
  expect(state.cursor).toBe(40);
  const older={...snapshot([event(1,{type:"message",payload:{...user,messageId:"old",parts:[{type:"text",text:"旧内容"}]}},"old-run")]),cursor:40,projected:true,historyCursor:null};
  state=projection.prependGeneralHistory(state,older);
  expect(state.messages.map(m=>m.messageId)).toEqual(["old","new"]);
  state=projection.hydrateGeneralSnapshot(state,{...current,cursor:45});
  expect(state.messages.map(m=>m.messageId)).toEqual(["old","new"]);
  expect(state.historyCursor).toBeNull();expect(state.cursor).toBe(45);
});

it("retains the first event timestamp for timeline insertion while streamed revisions keep their original order", () => {
  const events = [
    { ...event(1, { type: "message", payload: user }), createdAt: "2026-10-21T00:00:01Z" },
    { ...event(2, { type: "tool", payload: tool }), createdAt: "2026-10-21T00:00:02Z" },
    { ...event(3, { type: "tool", payload: { ...tool, summary: "后来更新" } }), createdAt: "2026-10-21T00:00:10Z" },
    { ...event(4, { type: "message", payload: { ...user, parts: [{ type: "text" as const, text: "修订原消息" }] } }), createdAt: "2026-10-21T00:00:11Z" },
  ];
  const state = receive(events);
  const expected = [{ kind: "message", order: 1, createdAt: events[0]!.createdAt }, { kind: "tool", order: 2, createdAt: events[1]!.createdAt }];
  expect(projection.generalAgentTimeline(state)).toMatchObject(expected);
  expect(projection.generalAgentTimeline(projection.hydrateGeneralSnapshot(projection.emptyGeneralAgentState("session"), { ...snapshot(events), projected: true }))).toMatchObject(expected);
});
