import { ChatMessage } from "./simulation/ChatMessage";
import { AgentMarkdown } from "./agent/AgentMarkdown";
import { ModelErrorNotice } from "./ModelErrorNotice";
import { SIX_AGENTS } from "../types/agents";
import { toolResultText } from "../lib/workbench-chat";
import type { ToolExecution } from "../lib/api";

/** 保留实际工具作者，历史和实时使用同一记录。 */
export function ChatToolExecutions({ tools }: { tools?: ReadonlyArray<ToolExecution> }) {
  return tools?.map(tool => {
    const agent = SIX_AGENTS.find(a => a.backendAgent === tool.agent || a.role === tool.agent || a.backendAgent === tool.args?.agent);
    const detail = <details className={`cop-tool is-${tool.status ?? "completed"}`}>
      <summary>{tool.label || tool.tool}{tool.status === "running" ? " · 执行中" : tool.status === "error" ? " · 失败" : " · 已完成"}</summary>
      {(tool.args?.title || tool.args?.summary) && <AgentMarkdown text={[tool.args.title, tool.args.summary].filter(Boolean).join("\n")} />}
      {tool.error ? <ModelErrorNotice error={tool.error} /> : <AgentMarkdown text={toolResultText(tool.result) || (tool.status === "running" ? "结果将随执行进度更新。" : "工具执行记录已保存。")} />}
    </details>;
    return agent ? <ChatMessage key={tool.id} message={{ id: tool.id, sessionId: "", senderId: agent.role, senderName: agent.name, kind: "agent", content: "", action: "", round: -1, ts: 0 }}>{detail}</ChatMessage> : <div key={tool.id}>{detail}</div>;
  });
}
