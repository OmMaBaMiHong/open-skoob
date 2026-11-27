import { beforeEach, expect, it, vi } from "vitest";
import type { AgentMessageInput, GeneralCapability, WorkTeam, WorkTeamTask, WorkTeamMessage } from "@skoob/core";
import { GeneralAgentError, type DatabasePool, type GeneralRun, type GeneralRunLease, type GeneralExternalTask } from "@skoob/core/db";
import type { GeneralAgentService } from "./service.js";

const mock = vi.hoisted(() => ({ getAgent: vi.fn(), upsertAgent: vi.fn(), access: vi.fn(), setExtra: vi.fn(), store: {} as Record<string, unknown> }));
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(),
  WorkTeamStore: class { constructor() { Object.assign(this, mock.store); } }, getAgent: mock.getAgent, upsertAgent: mock.upsertAgent,setAgentProfileExtraKey:mock.setExtra }));
vi.mock("../resource-access.js", () => ({ assertAgentAccessForUser: mock.access }));
import { CREATION_EXPERT_SKILL_LIBRARY, DECONSTRUCTION_EXPERT_ROLES, NOVEL_EXPERT_ROLES } from "@skoob/core";
import { GeneralWorkTeams } from "./work-teams.js";

const ownerId = "author", parentId = "parent-run", sessionId = "parent-session";
const lease = { id: parentId, ownerId, sessionId, epoch: 1, workerId: "worker" } as unknown as GeneralRunLease;
const input: AgentMessageInput = { sessionId, messageId: "parent-message", parts: [{ type: "text", text: "只拆第1集，不提交视频生成" }],
  model: { service: "original-service", model: "original-model" }, binding: { kind: "book", id: "book-1" },
  selectedSkillAssetIds: ["42"], selectedSkillVersions: { "42": 3 }, selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
let teams: WorkTeam[], tasks: WorkTeamTask[], messages: WorkTeamMessage[], submitted: Map<string, string>;
let snapshot: { runs: unknown[]; events: unknown[]; artifacts: unknown[] }, query: ReturnType<typeof vi.fn>;
let general: GeneralAgentService, service: GeneralWorkTeams;
function taskInput(id = "old", status: WorkTeamTask["status"] = "completed"): WorkTeamTask {
  return { id, ownerId, teamId: "team", agentUid: "original-agent", instruction: "核对本集", requestKey: id, status,
    childSessionId: "child-session", childRunId: "child-run", summary: "原交稿", result: null, artifacts: [],
    context: { parentInput: input, parentRunId: parentId, attempt: 1 }, createdAt: "now", updatedAt: "now" };
}
async function invoke(name: string, args: unknown, callId = "assign-1", value = input) {
  const capability = service.capabilities(lease, value).find(item => item.tool.name === name)!;
  return (await capability.tool.execute(callId, args) as { details: Record<string, unknown> }).details;
}
beforeEach(() => {
  vi.clearAllMocks();
  teams = [{ id: "team", ownerId, sessionId, title: "本集制作", objective: "拆分已有剧本", binding: input.binding!,
    members: [{ agentUid: "original-agent", role: "分镜导演" }], createdAt: "now", updatedAt: "now" }];
  tasks = []; messages = []; submitted = new Map(); snapshot = { runs: [], events: [], artifacts: [] };
  mock.getAgent.mockImplementation(async (uid: string) => ({ uid, ownerUserId: ownerId, name: "我的分镜师", kind: "advisor", persona: "我编辑过的性格", goal: "镜头连续",
    profileExtra: { productionMethods: ["production-storyboard-visual"], skillAssetIds: ["99"], memory: "记得原角色形象" } }));
  mock.upsertAgent.mockImplementation(async value => value);
  Object.assign(mock.store, {
    withTaskDispatch: vi.fn(async (_owner: string, _id: string, execute: () => Promise<unknown>) => execute()),
    listTeams: vi.fn(async () => teams), readTeam: vi.fn(async (_owner: string, id: string) => teams.find(team => team.id === id) ?? null),
    ensureTeam: vi.fn(async (_owner: string, value: object) => ({ ...teams[0], ...value })),
    readTask: vi.fn(async (owner: string, id: string) => tasks.find(task => task.ownerId === owner && task.id === id) ?? null),
    listTasks: vi.fn(async () => tasks), listMessages: vi.fn(async () => messages), pendingTasks: vi.fn(async () => tasks.filter(task => ["queued", "running"].includes(task.status))),
    createTask: vi.fn(async (_owner: string, value: Omit<WorkTeamTask, "id">) => {
      const prior = tasks.find(task => task.requestKey === value.requestKey); if (prior) return prior;
      const task = { ...taskInput(`task-${tasks.length + 1}`, "queued"), ...value, childSessionId: null, childRunId: null }; tasks.push(task); return task;
    }),
    prepareTaskSession: vi.fn(async (_owner: string, id: string, childSessionId: string) => {
      const task = tasks.find(task => task.id === id)!; task.childSessionId = childSessionId; return task;
    }),
    startTask: vi.fn(async (_owner: string, id: string, value: Partial<WorkTeamTask>) => { const task = tasks.find(task => task.id === id)!; Object.assign(task, value, { status: "running" }); return task; }),
    finishTask: vi.fn(async (_owner: string, id: string, value: Partial<WorkTeamTask>) => { const task = tasks.find(task => task.id === id)!; Object.assign(task, value); return task; }),
    appendMessage: vi.fn(async (_owner: string, value: WorkTeamMessage) => { messages.push(value); return value; }),
  });
  query = vi.fn(async (sql: string, values: unknown[]) => {
    if (sql.includes("FROM workflow_streams")) return { rows: [{status:"running",step:"episode_plan"}] };
    if (sql.includes("SELECT status,cancel_requested")) return { rows: [{ status: "waiting_external", cancel_requested: false }] };
    if (sql.includes("FROM asset")) return { rows: [{ id: "99", version: 2, slug: "production-storyboard-visual" }] };
    if (sql.includes("FROM agent_input")) return { rows: submitted.has(String(values[2])) ? [{ run_id: submitted.get(String(values[2])) }] : [] };
    if (sql.includes("FROM agent_tool_call")) return { rows: [{ callId: "save-shot", name: "update_production", status: "succeeded", receipt: { details: { projectId: "4", documentVersion: 14 } } }] };
    return { rows: [], rowCount: 1 };
  });
  general = { store: {
    openInteraction: vi.fn(async ()=>({sessionId})),
    createSession: vi.fn(async (_owner: string, id: string) => ({ sessionId: `child:${id}` })),
    submitMessage: vi.fn(async (_owner: string, value: AgentMessageInput) => { submitted.set(value.messageId, "new-child-run"); return { runId: "new-child-run", status: "queued" }; }),
    submitRunMessage: vi.fn(async (_owner: string, runId: string, value: AgentMessageInput) => { submitted.set(value.messageId, runId); return { runId, messageId: value.messageId, status: "running", accepted: true }; }),
    answerQuestion: vi.fn(async (_owner: string, runId: string, _question: string, _rev: number, value: AgentMessageInput) => { submitted.set(value.messageId, runId); return { runId, status: "queued" }; }),
    recordExternalTask: vi.fn(async () => undefined), readSnapshot: vi.fn(async () => snapshot), requestCancel: vi.fn(async () => "cancelling"),
  }, attachments: { original: vi.fn(async () => ({ attachment: { filename: "selected.txt", encoding: "utf-8" }, bytes: Buffer.from("原稿") })),
    upload: vi.fn(async () => ({ id: "copied-resource", revision: 1 })), parse: vi.fn(async () => ({ id: "copied-resource", revision: 1 })) },
    artifacts: { read: vi.fn(async () => ({ filename: "selected.json", bytes: Buffer.from("{}") })) },
    skills: { setAgentSkillAssetIds: vi.fn(async () => undefined), describe: vi.fn(async () => ({ version: 2 })) }, notify: vi.fn() } as unknown as GeneralAgentService;
  service = new GeneralWorkTeams({ query } as unknown as DatabasePool, general);
});

it("keeps existing Agent identities/personality and creates each missing built-in member only once", async () => {
  teams = []; mock.getAgent.mockResolvedValue(null);
  query.mockImplementationOnce(async (_sql, [slugs]:string[][])=>({
    rows:slugs!.map((slug,index)=>({id:String(index+1),version:1,slug})),
  }));
  const rosterSize = NOVEL_EXPERT_ROLES.length;
  const result = await invoke("ensure_expert_team", { title: "第一本书专家团", objective: "完成选中来源" });
  expect(result.members).toHaveLength(rosterSize); expect(mock.upsertAgent).toHaveBeenCalledTimes(rosterSize);
  expect(general.skills.setAgentSkillAssetIds).toHaveBeenCalledTimes(rosterSize);
  expect((result.members as WorkTeam["members"])[0]?.role).toBe(NOVEL_EXPERT_ROLES[0]!.name);
  const ids = mock.upsertAgent.mock.calls.map(call => call[0].uid);
  mock.getAgent.mockImplementation(async uid => ({ uid, name: "修改过的原Agent" }));
  await invoke("ensure_expert_team", { title: "继续", objective: "保留原成员" });
  expect(mock.upsertAgent).toHaveBeenCalledTimes(rosterSize);
  expect(general.skills.setAgentSkillAssetIds).toHaveBeenCalledTimes(rosterSize);
  expect(mock.getAgent.mock.calls.slice(-rosterSize).map(call => call[0])).toEqual(ids);
});

it("dispatches through a reserved General member session with original model, book binding and fixed skills", async () => {
  const result = await invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "只拆本集镜头，不生成视频" });
  expect(result.status).toBe("waiting_external");
  const submittedInput = vi.mocked(general.store.submitMessage).mock.calls[0]![1] as AgentMessageInput;
  expect(submittedInput).toMatchObject({ model: input.model, binding: input.binding, selectedSkillAssetIds: ["42", "99"],
    selectedSkillVersions: { "42": 3, "99": 2 }, workTeam: { teamId: "team", taskId: "task-1", agentUid: "original-agent" } });
  expect(submittedInput.sessionId).not.toBe(sessionId);
  expect(mock.store.prepareTaskSession).toHaveBeenCalledWith(ownerId, "task-1", submittedInput.sessionId);
  expect(vi.mocked(mock.store.prepareTaskSession as GeneralCapability["tool"]["execute"]).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(general.store.submitMessage).mock.invocationCallOrder[0]!);
  expect(general.store.recordExternalTask).toHaveBeenCalledWith(lease, expect.objectContaining({ kind: "expert_team", externalId: "task-1", resourceId: "task-1" }));
  await invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "同一调用恢复" });
  expect(general.store.submitMessage).toHaveBeenCalledOnce();
});

it("honors the original Agent's edited or removed skill bindings instead of restoring role defaults on dispatch", async () => {
  mock.getAgent.mockResolvedValue({ uid: "original-agent", profileExtra: { productionMethods: ["production-storyboard-visual"], skillAssetIds: [] } });
  await invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "已移除方法" });
  expect((vi.mocked(general.store.submitMessage).mock.calls[0]![1] as AgentMessageInput).selectedSkillAssetIds).toEqual(["42"]);
  expect(general.skills.setAgentSkillAssetIds).not.toHaveBeenCalled(); expect(general.skills.describe).not.toHaveBeenCalled();
});

it("does not revive a disabled bound skill", async () => {
  vi.mocked(general.skills.describe).mockRejectedValue(new GeneralAgentError("SKILL_DISABLED", "已停用"));
  await invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "继续已授权范围" });
  expect((vi.mocked(general.store.submitMessage).mock.calls[0]![1] as AgentMessageInput).selectedSkillAssetIds).toEqual(["42"]);
  expect(general.skills.setAgentSkillAssetIds).not.toHaveBeenCalled();
});

it("recovers the exact submitted run even if it finished before task publication, without paying for a second submission", async () => {
  submitted.set("expert-task:task-1", "already-finished-run");
  await invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "恢复" });
  expect(general.store.submitMessage).not.toHaveBeenCalled();
  expect(tasks[0]?.childRunId).toBe("already-finished-run");
});

it("copies only explicitly selected parent resources and keeps their original identity in the handoff", async () => {
  const selected = { ...input, parts: [...input.parts, { type: "resource" as const, ref: { kind: "attachment" as const, id: "chosen", revision: 3 } }] };
  await invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "阅读选中原稿" }, "resources", selected);
  expect(general.attachments.original).toHaveBeenCalledWith(ownerId, sessionId, "chosen", 3);
  expect((vi.mocked(general.store.submitMessage).mock.calls[0]![1] as AgentMessageInput).parts).toContainEqual({ type: "resource", ref: { kind: "attachment", id: "copied-resource", revision: 1 } });
  expect(messages[0]?.metadata).toMatchObject({ sourceSessionId: sessionId, sourceResources: [{ kind: "attachment", id: "chosen", revision: 3 }] });
  expect(tasks[0]?.context).toMatchObject({ parentInput: { parts: selected.parts } });
});

it("returns a resource read failure to the calling Agent and does not submit a partial task", async () => {
  vi.mocked(general.attachments.original).mockRejectedValue(new Error("原附件暂时不可读"));
  const selected = { ...input, parts: [{ type: "resource" as const, ref: { kind: "attachment" as const, id: "chosen", revision: 3 } }] };
  await expect(invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "阅读" }, "resources", selected)).rejects.toThrow("原附件暂时不可读");
  expect(general.store.submitMessage).not.toHaveBeenCalled(); expect(tasks[0]?.status).toBe("queued");
});

it("hands explicitly selected team artifacts to the next member as readable resources with their original receipts", async () => {
  tasks.push({ ...taskInput("source-task"), artifacts: [{ id: "source-file", revision: 2, title: "已确认镜头表" }], result: { projectId: "4", documentVersion: 14 } });
  const result = await invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "按选中的镜头表工作", inputTaskIds: ["source-task"] });
  expect(general.artifacts.read).toHaveBeenCalledWith(ownerId, "child-session", "source-file", 2);
  const child = vi.mocked(general.store.submitMessage).mock.calls[0]![1] as AgentMessageInput;
  expect(child.parts).toContainEqual({ type: "resource", ref: { kind: "attachment", id: "copied-resource", revision: 1 } });
  expect(result.inputTaskIds).toEqual(["source-task"]);
  const persona = await service.persona({ ...lease, sessionId: child.sessionId }, child);
  expect(persona?.systemPrompt).toContain("source-file"); expect(persona?.systemPrompt).toContain("documentVersion");
  await invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "恢复同一调用", inputTaskIds: ["source-task"] });
  expect(general.store.submitMessage).toHaveBeenCalledOnce(); expect(general.artifacts.read).toHaveBeenCalledOnce();
});

it.each(["foreign-owner", "other-team"])("does not read %s artifacts into an expert task", async scope => {
  tasks.push({ ...taskInput("source-task"), ...(scope === "foreign-owner" ? { ownerId: "another-author" } : { teamId: "different-team" }), artifacts: [{ id: "private-file", revision: 1 }] });
  await expect(invoke("assign_expert_task", { teamId: "team", agentUid: "original-agent", instruction: "读取", inputTaskIds: ["source-task"] })).rejects.toMatchObject({ code: scope === "foreign-owner" ? "EXPERT_TASK_NOT_FOUND" : "EXPERT_INPUT_SCOPE_MISMATCH" });
  expect(general.artifacts.read).not.toHaveBeenCalled(); expect(general.store.submitMessage).not.toHaveBeenCalled();
});

it("continues a finished member in its existing session while preserving the previous delivery as a separate attempt", async () => {
  tasks.push(taskInput()); snapshot.runs = [{ id: "child-run", status: "succeeded", checkpoint: {} }];
  await invoke("continue_expert_task", { taskId: "old", instruction: "根据质检修第2镜" });
  expect(tasks[0]?.status).toBe("completed"); expect(tasks[1]?.context).toMatchObject({ attempt: 2, continuationOf: "old" });
  expect(tasks[1]?.childSessionId).toBe("child-session"); expect(general.store.createSession).not.toHaveBeenCalled();
  expect(general.store.submitMessage).toHaveBeenCalledOnce();
});

it("answers an existing member question through the original durable question contract", async () => {
  tasks.push(taskInput("old", "needs_input")); snapshot.runs = [{ id: "child-run", status: "waiting_user", checkpoint: { question: { questionId: "q1", revision: 2, state: "pending" } } }];
  await invoke("continue_expert_task", { taskId: "old", instruction: "使用角色库中选中的林青" });
  expect(general.store.answerQuestion).toHaveBeenCalledWith(ownerId, "child-run", "q1", 2, expect.objectContaining({ workTeam: { teamId: "team", taskId: "task-2", agentUid: "original-agent" } }), undefined);
  expect(general.store.submitMessage).not.toHaveBeenCalled(); expect(tasks[1]?.childRunId).toBe("child-run");
});

it("isolates a new continuation when another attempt already occupies that member session", async () => {
  tasks.push(taskInput()); snapshot.runs = [{ id: "child-run", status: "succeeded", checkpoint: {} }, { id: "other-attempt", status: "running", checkpoint: {} }];
  await invoke("continue_expert_task", { taskId: "old", instruction: "独立修订" });
  expect(tasks[1]?.childSessionId).not.toBe("child-session"); expect(general.store.createSession).toHaveBeenCalledOnce();
});

it("delivers a running task's supplement to the original durable run once and records its real group message", async () => {
  tasks.push(taskInput("active", "running"));
  const result = await invoke("continue_expert_task", { taskId: "active", instruction: "第2镜改为近景" }, "steer-once", { ...input, model: { service: "new", model: "new-model" } });
  expect(general.store.submitRunMessage).toHaveBeenCalledWith(ownerId, "child-run", expect.objectContaining({ sessionId: "child-session", model: input.model,
    workTeam: { teamId: "team", taskId: "active", agentUid: "original-agent" }, parts: [{ type: "text", text: "第2镜改为近景" }] }));
  expect(result).toMatchObject({ steerDelivered: true, childRunId: "child-run", status: "waiting_external" });
  expect(general.store.submitMessage).not.toHaveBeenCalled(); expect(messages.filter(message => message.kind === "user")).toHaveLength(1);
  await invoke("continue_expert_task", { taskId: "active", instruction: "第2镜改为近景" }, "steer-once");
  expect(general.store.submitRunMessage).toHaveBeenCalledOnce(); expect(messages.filter(message => message.kind === "user")).toHaveLength(1);
});

it.each(["running", "cancelling", "cancelled"] as const)("does not claim or record a supplement rejected by a cancellation race in %s", async status => {
  tasks.push(taskInput("active", "running"));
  vi.mocked(general.store.submitRunMessage).mockImplementation(async (_owner, runId, value) => ({ runId, messageId: (value as AgentMessageInput).messageId, status, accepted: false }));
  const result = await invoke("continue_expert_task", { taskId: "active", instruction: "竞态补充" }, "cancel-steer");
  expect(result).toMatchObject({ status, steerDelivered: false });
  expect(messages.filter(message => message.kind === "user")).toHaveLength(0);
  expect(general.notify).not.toHaveBeenCalled();
  expect(submitted.size).toBe(0); expect(general.store.submitMessage).not.toHaveBeenCalled();
});

it("keeps the accepted input receipt for an interrupted run with unresolved external work and replays it once", async () => {
  tasks.push(taskInput("active", "running"));
  snapshot.runs = [{ id: "child-run", status: "interrupted", checkpoint: { externalTasks: [{ state: "pending" }] } }];
  vi.mocked(general.store.submitRunMessage).mockImplementation(async (_owner, runId, value) => {
    const child = value as AgentMessageInput; submitted.set(child.messageId, runId);
    return { runId, messageId: child.messageId, status: "interrupted", accepted: true };
  });
  const args = { taskId: "active", instruction: "外部回执后按此补充继续" };
  expect(await invoke("continue_expert_task", args, "interrupted-steer")).toMatchObject({ status: "waiting_external", steerDelivered: true, childRunId: "child-run" });
  expect(await invoke("continue_expert_task", args, "interrupted-steer")).toMatchObject({ steerDelivered: true });
  expect(general.store.submitRunMessage).toHaveBeenCalledOnce();
  expect(messages.filter(message => message.kind === "user")).toHaveLength(1);
  expect(tasks[0]?.status).toBe("running"); expect(general.store.submitMessage).not.toHaveBeenCalled();
});

it("collects only this attempt's real artifacts and domain tool receipts, without claiming video completion", async () => {
  tasks.push(taskInput("active", "running")); snapshot.runs = [{ id: "child-run", status: "succeeded", checkpoint: {}, summary: "已修改镜头" }];
  snapshot.events = [{ type: "message", runId: "child-run", payload: { role: "assistant", parts: [{ type: "text", text: "第2镜已保存，视频未提交" }] } },
    { type: "artifact", runId: "child-run", payload: { artifact: { id: "current" } } }, { type: "artifact", runId: "old-run", payload: { artifact: { id: "old" } } }];
  snapshot.artifacts = [{ id: "current", revision: 1 }, { id: "old", revision: 1 }];
  const observed = await service.observe({ id: parentId, ownerId, sessionId, status: "waiting_external", cancelRequested: false } as GeneralRun, { kind: "expert_team", externalId: "active" } as GeneralExternalTask);
  expect(observed?.state).toBe("succeeded"); expect(tasks[0]?.artifacts).toEqual([{ id: "current", revision: 1 }]);
  expect(tasks[0]?.result).toMatchObject({ tools: [{ name: "update_production", receipt: { details: { projectId: "4", documentVersion: 14 } } }] });
  expect(observed?.summary).toBe("第2镜已保存，视频未提交"); expect(observed?.artifacts).toBeUndefined();
});

it("builds the task persona from the current original Agent, Soul memory and real group handoffs", async () => {
  const task = taskInput("active", "running"); tasks.push(task);
  messages.push({ kind: "report", content: "真实已保存镜头", taskId: "previous" } as WorkTeamMessage);
  (general as unknown as Record<string, unknown>).soul = {
    engine: {
      assembleContext: vi.fn(async () => ({ variableText: "[summary] 历史转场复盘：雨夜切私厨用 Match Cut" })),
      readBlocks: vi.fn(async () => ({ blocks: [{ id: "working-notes", content: "首镜坚持单主动作与单主导运镜" }] })),
      refreshGrowth: vi.fn(async () => null),
    },
  };
  const persona = await service.persona({ ...lease, sessionId: "child-session" }, { ...input, workTeam: { teamId: "team", taskId: "active", agentUid: "original-agent" } });
  expect(persona?.name).toBe("我的分镜师");
  expect(persona?.subject).toEqual({ namespace: "agent", uid: "original-agent" });
  expect(persona?.systemPrompt).toContain("我编辑过的性格");
  expect(persona?.systemPrompt).toContain("真实已保存镜头");
  expect(persona?.systemPrompt).toContain("首镜坚持单主动作与单主导运镜");
  expect(persona?.systemPrompt).toContain("雨夜切私厨用 Match Cut");
  expect(persona?.systemPrompt).toContain("只拆第1集，不提交视频生成");
  expect(mock.upsertAgent).not.toHaveBeenCalled();
});

it("equips every novel and deconstruction expert Bot role with valid builtin Skills and backfills only newly added defaults", async () => {
  const knownSkillIds = new Set(CREATION_EXPERT_SKILL_LIBRARY.map(item => item.id));
  for (const role of [...NOVEL_EXPERT_ROLES, ...DECONSTRUCTION_EXPERT_ROLES]) {
    expect(role.methods.length).toBeGreaterThan(0);
    for (const slug of role.methods) expect(knownSkillIds.has(slug)).toBe(true);
  }
  const seat = NOVEL_EXPERT_ROLES[0]!;
  const skillRows = seat.methods.map((slug, index) => ({ id: String(101 + index), version: 1, slug }));
  query.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM asset")) return { rows: skillRows };
    if (sql.includes("origin IN")) return { rows: [{ uid: "builtin-architect", owner_user_id: ownerId, origin: "builtin:novel-experts", cover_key: "covers/existing.png",
      profile_extra: { purpose: "advisor", workRole: seat.role, productionMethods: [], skillAssetIds: [] } }] };
    return { rows: [], rowCount: 1 };
  });
  // Existing builtin expert Bot originally seeded with methods=[] now receives its role's default skills
  await service.syncExistingBuiltinExperts();
  expect(general.skills.setAgentSkillAssetIds).toHaveBeenCalledWith(ownerId, "builtin-architect", skillRows.map(row => row.id));
});

it("provisions novel & deconstruction expert Bots, recalls working-notes, and persists author review feedback", async () => {
  const writtenBlocks: Array<{ blockId: string; content: string; reason?: string }> = [];
  const retained: Array<{ taskId: string; report: string; title: string }> = [];
  const soulEngine = {
    refreshGrowth: vi.fn(async () => ({ stage: 4, botStatus: "ready" })),
    assembleContext: vi.fn(async () => ({ variableText: "过往经验：作者偏好强冲突开篇" })),
    readBlocks: vi.fn(async () => ({
      blocks: [{ id: "working-notes", revisionId: "rev-1", content: "- 避免流水账概括" }],
    })),
    writeBlock: vi.fn(async (_owner: string, _sub: unknown, blockId: string, body: { content: string; reason?: string }) => {
      writtenBlocks.push({ blockId, content: body.content, reason: body.reason });
    }),
    retainSubject: vi.fn(async (_owner: string, _sub: unknown, taskId: string, report: string, title: string) => {
      retained.push({ taskId, report, title });
    }),
  };
  (general as unknown as { soul: { engine: typeof soulEngine } }).soul = { engine: soulEngine };
  query.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM asset")) {
      return { rows: [
        { id: "201", version: 1, slug: "novel-writer" },
        { id: "202", version: 1, slug: "deconstruction-loremaster" },
      ] };
    }
    return { rows: [], rowCount: 1 };
  });
  mock.getAgent.mockResolvedValue(null);
  mock.upsertAgent.mockImplementation(async (record: { uid: string; name: string; origin: string; profileExtra?: Record<string, unknown> }) => record);

  const writerBot = await service.ensureExpertBotContext(ownerId, "novel", "writer", {
    contextRef: { kind: "book", bookId: "book-1" },
    query: "chapter_write",
    taskId: "wf:chapter_write-1",
  });
  expect(writerBot).toMatchObject({ name: "执笔主笔", role: "writer" });
  expect(writerBot!.soulContext).toContain("避免流水账概括");
  expect(writerBot!.soulContext).toContain("作者偏好强冲突开篇");
  expect(mock.upsertAgent).toHaveBeenCalledWith(expect.objectContaining({
    origin: "builtin:novel-experts",
    name: "执笔主笔",
  }));

  await service.recordExpertBotLearning(ownerId, "novel", "writer", {
    taskId: "wf:chapter_write-1",
    title: "写书步骤 chapter_write",
    summary: "完成第 1 章正文",
    authorFeedback: "减少心理独白，多用可见动作和对白推进",
    contextRef: { kind: "book", bookId: "book-1" },
  });
  expect(retained).toHaveLength(1);
  expect(retained[0]!.report).toContain("减少心理独白");
  expect(writtenBlocks).toHaveLength(1);
  expect(writtenBlocks[0]!.blockId).toBe("working-notes");
  expect(writtenBlocks[0]!.content).toContain("避免流水账概括");
  expect(writtenBlocks[0]!.content).toContain("减少心理独白，多用可见动作和对白推进");

  const deconBot = await service.ensureExpertBotContext(ownerId, "deconstruction", "loremaster", {
    query: "拆书 设定师",
    taskId: "deconstruction:book-1",
  });
  expect(deconBot).toMatchObject({ name: "拆书设定师", role: "loremaster" });
  expect(mock.upsertAgent).toHaveBeenCalledWith(expect.objectContaining({
    origin: "builtin:deconstruction-experts",
    name: "拆书设定师",
  }));
});
