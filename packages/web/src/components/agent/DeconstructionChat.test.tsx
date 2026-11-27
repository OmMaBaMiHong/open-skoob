// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeconstructionConversation } from "./DeconstructionChat";
import type { AgentConversationController } from "../../hooks/use-agent-conversation";

type PanelProps = {
  conversation: Pick<AgentConversationController, "sessionId" | "requiresSession">;
  composerOptions?: { banner?: ReactNode; suggestion?: string };
  interactionExtra?: ReactNode; beforeMessages?: ReactNode; afterMessages?: ReactNode; hideStatusPulse?: boolean;
  followOutputKey?: unknown;
  showRunHistory?: boolean; showResourceList?: boolean;
};
const fixture = vi.hoisted(() => ({ props: null as PanelProps | null }));
vi.mock("./AgentInteractionPanel", () => ({ AgentInteractionPanel: (props: PanelProps) => {
  fixture.props = props;
  return <div><section className="agent-interaction-messages">{props.beforeMessages}{props.afterMessages}</section>{props.interactionExtra && <div className="agent-interaction-extra">{props.interactionExtra}</div>}{(props.conversation.sessionId || !props.conversation.requiresSession) && <div className="cp-box">{props.composerOptions?.banner}<textarea readOnly value={props.composerOptions?.suggestion ?? ""} /></div>}</div>;
} }));
vi.mock("../../hooks/use-agent-conversation", () => ({ useAgentConversation: vi.fn() }));
vi.mock("../../lib/official-personas", () => ({ fetchOfficialPersonas: async () => ({ personas: [] }) }));

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  fixture.props = null;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const conversation = (running = false) => ({ scope: "source:book", connection: "connected", state: { messages: [] }, activity: { running, controlOwner: "conversation" }, sent: vi.fn() }) as unknown as AgentConversationController;

it("keeps task progress out of chat and preserves draft-only actions outside the composer", async () => {
  const resume = vi.fn(), controller = conversation();
  const render = (taskRunning: boolean, active = controller, label = "已保存章纲") => act(async () => root.render(<DeconstructionConversation title="原书" sourceId="book" conversation={active}
    activityLog={[{ id: "progress", at: 1, kind: "activity", label }]} commandActionsOwned
    interactionExtra={<button type="button" onClick={resume}>拆完剩余</button>} interactionNotice={<p role="alert">真实可恢复错误</p>} />));
  await render(false);
  expect(fixture.props?.composerOptions?.banner).toBeUndefined();
  expect(fixture.props?.hideStatusPulse).toBe(true);
  expect(fixture.props?.showRunHistory).toBe(false);
  expect(fixture.props?.showResourceList).toBe(false);
  expect(host.querySelectorAll("[role=log]")).toHaveLength(0);
  expect(host.querySelector(".agent-interaction-extra [role=log]")).toBeNull();
  expect(host.querySelector(".dcs-progress")).toBeNull();
  expect(host.querySelector("[role=alert]")?.textContent).toBe("真实可恢复错误");
  expect(host.querySelector(".cp-box [role=log]")).toBeNull();
  const currentKey = fixture.props?.followOutputKey;
  const actions = host.querySelector(".dcw-compose-actions")!;
  expect(actions.closest(".cp-box")).toBeNull();
  expect(actions.closest(".agent-interaction-extra")).not.toBeNull();
  expect(actions.textContent).toContain("拆完剩余");
  await act(async () => [...actions.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "再拆10章")!.click());
  expect(host.querySelector("textarea")?.value).toBe("再拆10章");
  expect(resume).not.toHaveBeenCalled(); expect(controller.sent).not.toHaveBeenCalled();
  await act(async () => [...actions.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "拆完剩余")!.click());
  expect(resume).toHaveBeenCalledOnce();
  await render(false, conversation(true));
  expect(host.querySelector(".dca-line.is-running")).toBeNull();
  await render(true, controller, "正在整理本章产物");
  expect(host.querySelectorAll(".dca-line")).toHaveLength(0);
  expect(host.querySelector(".agent-interaction-extra [role=log]")).toBeNull();
  expect(fixture.props?.followOutputKey).toBe(currentKey);
  expect(host.querySelector("textarea")?.value).toBe("再拆10章");
  expect(host.textContent).not.toMatch(/执行记录|条日志|本轮回复记录/);
});

it("keeps the source-less preparation welcome and canonical activity without an empty task banner", async () => {
  await act(async () => root.render(<DeconstructionConversation title="待确认书籍" conversation={conversation()} />));
  expect(host.textContent).toContain("正在承接拆书要求");
  expect(host.querySelector(".dcw-assistant-controls")).toBeNull();
  expect(host.querySelector(".dcw-chat-suggestions")).toBeNull();
  expect(fixture.props?.hideStatusPulse).toBe(false);
});

it("keeps task recovery reachable during a disconnected chat without inserting a task message", async () => {
  const resume = vi.fn(), controller = conversation();
  const render = (sessionId: string | null) => act(async () => root.render(<DeconstructionConversation title="原书" sourceId="book"
    conversation={{ ...controller, sessionId, requiresSession: true }} commandActionsOwned     activityLog={[{ id: "saved", at: 1, kind: "activity", label: "已保存章纲" }]}
    interactionExtra={<button type="button" onClick={resume}>继续拆</button>} interactionNotice={<p role="alert">会话连接失败，成果保留</p>} />));
  await render(null);
  expect(fixture.props?.composerOptions?.banner).toBeUndefined();
  expect(fixture.props?.interactionExtra).toBeDefined();
  expect(host.querySelector(".cp-box")).toBeNull();
  expect(host.querySelectorAll("[role=log]")).toHaveLength(0);
  expect(host.querySelector(".agent-interaction-messages .dcs-progress")).toBeNull();
  expect(host.querySelector(".agent-interaction-extra [role=log]")).toBeNull();
  const currentKey = fixture.props?.followOutputKey;
  expect(host.querySelectorAll("[role=alert]")).toHaveLength(1);
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "继续拆")!.click());
  expect(resume).toHaveBeenCalledOnce();
  await render("restored-session");
  expect(fixture.props?.interactionExtra).toBeDefined();
  expect(host.querySelector(".cp-box [role=log]")).toBeNull();
  expect(host.querySelectorAll("[role=log]")).toHaveLength(0);
  expect(host.querySelector(".agent-interaction-messages .dcs-progress")).toBeNull();
  expect(host.querySelector(".agent-interaction-extra [role=log]")).toBeNull();
  expect(host.querySelectorAll("[role=alert]")).toHaveLength(1);
  expect(fixture.props?.followOutputKey).toBe(currentKey);
  expect([...host.querySelectorAll("button")].filter(button => button.textContent === "继续拆")).toHaveLength(1);
});
