// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentConversationController } from "../../hooks/use-agent-conversation";
import { WorkTeamPanel } from "./WorkTeamPanel";
import { fetchExpertTeams } from "../../lib/general-agent-api";
vi.mock("../../lib/general-agent-api", () => ({ fetchExpertTeams: vi.fn() }));
vi.mock("./DeconstructionResource", () => ({ DeconstructionResource: ({ selection }: { selection: { sessionId: string; resource: { id: string; revision: number } } }) => <p data-testid="owned-preview">{selection.sessionId}:{selection.resource.id}:v{selection.resource.revision}</p> }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
it("loads persisted team messages and stages exact member/task context in the existing composer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const shared = { ownerId: "author", createdAt: "2026-11-02T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z" };
  vi.mocked(fetchExpertTeams).mockResolvedValue({ teams: [{ ...shared, id: "team-1", sessionId: "session-1", binding: null,
    title: "仙子制作组", objective: "第1集分镜", members: [{ agentUid: "agent-7", role: "分镜师" }],
    messages: [{ ...shared, id: "message-1", teamId: "team-1", taskId: "task-2", agentUid: "agent-7", kind: "report", content: "已读取原剧本，保存3个镜头。", metadata: {} }],
    tasks: [{ ...shared, id: "task-2", teamId: "team-1", agentUid: "agent-7", requestKey: "request-2", childSessionId: "child", childRunId: "run", result: {}, instruction: "拆解第1场", status: "completed", summary: "镜头已回填", artifacts: [{ id: "report-1", revision: 3, kind: "report", title: "原镜头审阅", metadata: { original: true } }] }],
  }] });
  const changeText = vi.fn((_value:string) => true), selection = vi.fn(), host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const conversation = { sessionId: "session-1", input: { text: "保留未发送的剧本修改要求" }, changeText } as unknown as AgentConversationController;
  try {
    await act(async () => root.render(<WorkTeamPanel conversation={conversation} onSelectionChange={selection}/>));
    await act(async () => { host.querySelector("details")!.open = true; host.querySelector("details")!.dispatchEvent(new Event("toggle")); });
    expect(fetchExpertTeams).toHaveBeenCalledWith("session-1", expect.any(AbortSignal));
    expect(host.textContent).toContain("已读取原剧本，保存3个镜头。");
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "@分镜师")!.click());
    expect(changeText).toHaveBeenCalledWith(expect.stringContaining("请由分镜师处理"));
    expect(changeText.mock.lastCall?.[0]).not.toContain("agent-7");
    expect(selection).toHaveBeenLastCalledWith({teamId:"team-1",agentUid:"agent-7",role:"分镜师",inputTaskIds:[]});
    expect(changeText).toHaveBeenCalledWith(expect.stringContaining("保留未发送的剧本修改要求"));
    await act(async()=>host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(selection).toHaveBeenLastCalledWith(expect.objectContaining({teamId:"team-1",inputTaskIds:["task-2"]}));
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "在输入框继续此任务")!.click());
    expect(changeText).toHaveBeenLastCalledWith(expect.stringContaining("请继续「拆解第1场」"));
    expect(selection).toHaveBeenLastCalledWith(expect.objectContaining({continuationTaskId:"task-2",agentUid:"agent-7"}));
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "原镜头审阅 · v3")!.click());
    expect(host.querySelector('[data-testid="owned-preview"]')?.textContent).toBe("child:report-1:v3");
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/agent/child");
    expect(host.querySelectorAll("textarea")).toHaveLength(0);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
