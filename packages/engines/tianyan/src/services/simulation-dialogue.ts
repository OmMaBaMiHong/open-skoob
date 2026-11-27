/**
 * 仿真对话流:舆情推演 agent 发言时间线(推给用户,不黑盒)。
 *
 * trajectory.actions(每轮 agent 行为)中,有发言内容的行为(create_post/
 * quote_post/create_comment 等)按轮次组织成对话流消息——用户看到
 * 舆情推演中角色/势力/媒体的发言与互动。
 */
interface TrajectoryAction {
  readonly agent_name?: unknown;
  readonly action_type?: unknown;
  readonly action_args?: unknown;
  readonly round?: unknown;
}

/** 有发言内容的行为类型。 */
const SPEAKING_ACTIONS = new Set(["create_post", "quote_post", "create_comment", "reply"]);

function extractContent(action: TrajectoryAction): string {
  const args = (action.action_args ?? {}) as Record<string, unknown>;
  const content = typeof args.content === "string" ? args.content.trim() : "";
  if (content) return content.slice(0, 200);
  return "";
}

export function buildSimulationDialogue(trajectory: { readonly actions?: ReadonlyArray<Record<string, unknown>> }): string {
  const actions = Array.isArray(trajectory.actions) ? trajectory.actions : [];
  const lines: string[] = ["# 舆情推演对话流", ""];
  let currentRound = -1;
  let wrote = 0;
  for (const raw of actions) {
    if (!raw || typeof raw !== "object") continue;
    const action = raw as TrajectoryAction;
    const type = typeof action.action_type === "string" ? action.action_type : "";
    if (!SPEAKING_ACTIONS.has(type)) continue;
    const agent = typeof action.agent_name === "string" ? action.agent_name : "未知";
    const content = extractContent(action);
    if (!content) continue;
    const round = typeof action.round === "number" ? action.round : 0;
    if (round !== currentRound) {
      currentRound = round;
      lines.push(`## 第 ${round} 轮`, "");
    }
    lines.push(`${agent}：${content}`, "");
    wrote += 1;
  }
  if (wrote === 0) return "";
  return lines.join("\n").trim();
}
