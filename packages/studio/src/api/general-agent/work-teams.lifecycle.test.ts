import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkTeam, WorkTeamTask } from "../../../../core/src/agent/work-team.js";

const data = vi.hoisted(() => ({
  team: null as WorkTeam | null,
  task: null as WorkTeamTask | null,
  child: {} as Record<string, unknown>,
  parentCancelled: false,
  cancelImmediately: false,
  finish: vi.fn(),
  requestCancel: vi.fn(),
  dispatchTail: Promise.resolve() as Promise<void>,
  dispatchRequests: 0,
  dispatchRequested: undefined as (() => void) | undefined,
}));

vi.mock("@skoob/core", () => ({
  agentCardWithMemory: (agent: unknown) => agent,
  generalTextResult: (details: unknown) => ({ content: [{ type: "text", text: JSON.stringify(details) }], details }),
  normalizeGeneralInput: (input: unknown) => input,
  PRODUCTION_SKILL_LIBRARY: [],
}));
vi.mock("@skoob/core/db", () => ({
  GeneralAgentError: class GeneralAgentError extends Error { constructor(readonly code: string, message: string) { super(message); } },
  getAgent: async (uid: string) => ({ uid, name: "原编剧", profileExtra: { productionMethods: [] } }),
  upsertAgent: vi.fn(),
  WorkTeamStore: class WorkTeamStore {
    withTaskDispatch = async <T>(_owner: string, _id: string, work: () => Promise<T>): Promise<T> => {
      data.dispatchRequests++;
      data.dispatchRequested?.();
      const before = data.dispatchTail;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      data.dispatchTail = before.then(() => held);
      await before;
      try { return await work(); } finally { release(); }
    };
    readTeam = async (ownerId: string, id: string) => data.team?.ownerId === ownerId && data.team.id === id ? data.team : null;
    readTask = async (ownerId: string, id: string) => data.task?.ownerId === ownerId && data.task.id === id ? { ...data.task } : null;
    pendingTasks = async () => data.task && ["queued", "running"].includes(data.task.status) ? [{ ...data.task }] : [];
    listMessages = async () => [];
    appendMessage = vi.fn(async (_owner: string, input: unknown) => input);
    prepareTaskSession = async (_owner: string, _id: string, childSessionId: string) => {
      data.task = { ...data.task!, childSessionId };
      return { ...data.task };
    };
    startTask = async (_owner: string, _id: string, input: Pick<WorkTeamTask, "childSessionId" | "childRunId">) => {
      data.task = { ...data.task!, ...input, status: "running" };
      return { ...data.task };
    };
    finishTask = async (owner: string, id: string, outcome: Partial<WorkTeamTask>) => {
      data.finish(owner, id, outcome);
      data.task = { ...data.task!, ...outcome };
      return { ...data.task };
    };
  },
}));
vi.mock("../resource-access.js", () => ({ assertAgentAccessForUser: async () => undefined }));

import { GeneralWorkTeams } from "./work-teams.js";

beforeEach(() => {
  vi.clearAllMocks();
  const date = "2026-11-02T00:00:00.000Z";
  data.team = { id: "team", ownerId: "owner", sessionId: "parent-session", title: "原工程", objective: "继续原稿",
    binding: { kind: "production", id: "4" }, members: [{ agentUid: "original-writer", role: "screenwriter" }], createdAt: date, updatedAt: date };
  data.task = { id: "task", ownerId: "owner", teamId: "team", agentUid: "original-writer", instruction: "优化对白", requestKey: "call",
    status: "running", childSessionId: "child-session", childRunId: "child-run", summary: "", result: null, artifacts: [], createdAt: date, updatedAt: date,
    context: { parentRunId: "parent-run", attempt: 1, parentInput: { sessionId: "parent-session", messageId: "user-message",
      parts: [{ type: "text", text: "继续原工程" }], model: { service: "chosen", model: "original" }, selectedSkillAssetIds: [],
      selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast", binding: { kind: "production", id: "4" } } } };
  data.child = { id: "child-run", ownerId: "owner", sessionId: "child-session", status: "running", checkpoint: {} };
  data.parentCancelled = false;
  data.cancelImmediately = false;
  data.dispatchTail = Promise.resolve();
  data.dispatchRequests = 0;
  data.dispatchRequested = undefined;
});

function fixture() {
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("FROM agent_run")) return { rows: [{ status: data.parentCancelled ? "cancelled" : "waiting_external", cancel_requested: data.parentCancelled }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }),
  };
  const general = { store: {
    readSnapshot: vi.fn(async () => ({ runs: [{ ...data.child }], events: [], artifacts: [] })),
    createSession: vi.fn(async () => ({ sessionId: "child-session" })),
    submitMessage: vi.fn(async () => ({ runId: "child-run", status: "queued" })),
    requestCancel: data.requestCancel.mockImplementation(async () => {
      data.child = { ...data.child, status: data.cancelImmediately ? "cancelled" : "cancelling", cancelRequested: true };
      return data.child.status;
    }),
  }, notify: vi.fn(), attachments: {}, artifacts: {} };
  const coordinator = new GeneralWorkTeams(pool as never, general as never);
  const parent = { id: "parent-run", sessionId: "parent-session", ownerId: "owner", status: "waiting_external", cancelRequested: false };
  const external = { kind: "expert_team", externalId: "task", stepKey: "call", resourceId: "task", metadata: { teamId: "team", agentUid: "original-writer" } };
  return { coordinator, general, parent, external, pool };
}

describe("work-team lifecycle recovery without model or provider calls", () => {
  it("does not turn an interrupted external execution into a failed final handoff", async () => {
    const f = fixture();
    data.child = { ...data.child, status: "interrupted", summary: "外部结果待核实", checkpoint: { externalTasks: [{ state: "pending", kind: "production_video", externalId: "original-provider-job" }] } };
    const observed = await f.coordinator.observe(f.parent as never, f.external as never);
    expect(observed?.state).toBe("running");
    expect(data.finish).not.toHaveBeenCalled();
    expect(f.general.store.submitMessage).not.toHaveBeenCalled();
  });

  it("keeps cancellation pending while the original child is still stopping", async () => {
    const f = fixture();
    const observed = await f.coordinator.observe({ ...f.parent, cancelRequested: true } as never, f.external as never);
    expect(data.requestCancel).toHaveBeenCalledWith("owner", "child-run");
    expect(observed?.state).toBe("running");
    expect(data.finish).not.toHaveBeenCalled();
    expect(f.general.store.submitMessage).not.toHaveBeenCalled();
  });

  it("collects a stopped child during recovery even if its parent can no longer reconcile", async () => {
    const f = fixture();
    data.parentCancelled = true;
    data.cancelImmediately = true;
    await f.coordinator.reconcile();
    expect(data.requestCancel).toHaveBeenCalledWith("owner", "child-run");
    expect(data.task?.status).toBe("cancelled");
    expect(data.finish).toHaveBeenCalledTimes(1);
    expect(f.general.store.submitMessage).not.toHaveBeenCalled();
  });

  it("publishes the child-session identity before an eager General worker prepares the queued input", async () => {
    const f = fixture();
    data.task = { ...data.task!, status: "queued", childSessionId: null, childRunId: null };
    f.general.store.submitMessage.mockImplementation(async (_owner, input) => {
      await f.coordinator.persona({ ownerId: "owner", sessionId: "child-session", id: "child-run" } as never, input as never);
      return { runId: "child-run", status: "queued" };
    });
    const dispatched = await (f.coordinator as unknown as { dispatch(task: WorkTeamTask): Promise<WorkTeamTask> }).dispatch(data.task);
    expect(dispatched).toMatchObject({ status: "running", childSessionId: "child-session", childRunId: "child-run" });
    expect(f.general.store.submitMessage).toHaveBeenCalledTimes(1);
  });

  it("serializes dispatch across coordinator instances before rechecking the original submitted input", async () => {
    const f = fixture();
    data.task = { ...data.task!, status: "queued", childSessionId: "child-session", childRunId: null };
    let submissions = 0;
    f.general.store.submitMessage.mockImplementation(async () => {
      submissions++;
      // General submitMessage intentionally creates a new run for a terminal same-message retry.
      data.child = { ...data.child, id: `child-${submissions}`, status: "succeeded" };
      return { runId: `child-${submissions}`, status: "queued" };
    });
    let checks = 0;
    let bothChecked!: () => void;
    const gate = new Promise<void>(resolve => { bothChecked = resolve; });
    data.dispatchRequested = () => { if (data.dispatchRequests === 2) bothChecked(); };
    f.pool.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM agent_input")) {
        checks++;
        if (checks === 2) bothChecked();
        await gate;
        return { rows: [], rowCount: 0 };
      }
      return { rows: [{ status: "waiting_external", cancel_requested: false }], rowCount: 1 };
    });
    const second = new GeneralWorkTeams(f.pool as never, f.general as never);
    const firstTask = { ...data.task };
    await Promise.all([
      (f.coordinator as unknown as { start(task: WorkTeamTask): Promise<WorkTeamTask> }).start(firstTask),
      (second as unknown as { start(task: WorkTeamTask): Promise<WorkTeamTask> }).start({ ...firstTask }),
    ]);
    expect(submissions).toBe(1);
  });
});
