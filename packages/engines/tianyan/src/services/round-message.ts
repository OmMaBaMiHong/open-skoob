/**
 * 每轮舆情行为 → 用户消息(实时推送,完整不过滤)。
 *
 * 天衍推演工具执行过程:每轮所有 agent 行为(发帖/评论/点赞/关注/无操作)
 * 格式化为一条消息推给用户——用户实时看到舆情推演过程,不黑盒。
 */
const ACTION_LABELS: Record<string, string> = {
  create_post: "发帖",
  quote_post: "转发",
  create_comment: "评论",
  reply: "回复",
  like_post: "点赞",
  like_comment: "点赞评论",
  dislike_post: "点踩",
  repost: "转发",
  follow: "关注",
  hot_search: "上热搜",
  topic: "参与话题",
  vote_ticket: "投票",
  reward: "打赏",
  urge_update: "催更",
  live_stream: "直播",
  search_posts: "搜索",
  do_nothing: "无操作",
};

function actionLabel(type: string): string {
  return ACTION_LABELS[type] ?? type;
}

interface RoundAction {
  readonly agent_name?: unknown;
  readonly action_type?: unknown;
  readonly action_args?: unknown;
}

function extractContent(action: RoundAction): string {
  const args = (action.action_args ?? {}) as Record<string, unknown>;
  const content = typeof args.content === "string" ? args.content.trim() : "";
  return content ? content.slice(0, 150) : "";
}

export function buildRoundMessage(
  round: number,
  actions: ReadonlyArray<Record<string, unknown>>,
): string {
  if (!actions || actions.length === 0) return "";
  const lines: string[] = [`🎬 舆情推演 · 第 ${round} 轮`, ""];
  let wrote = 0;
  for (const raw of actions) {
    if (!raw || typeof raw !== "object") continue;
    const action = raw as RoundAction;
    const type = typeof action.action_type === "string" ? action.action_type : "";
    if (!type || type === "do_nothing" || type === "like_post" || type === "like_comment" || type === "dislike_post" || type === "follow") continue;
    const agent = typeof action.agent_name === "string" ? action.agent_name : "未知";
    const label = actionLabel(type);
    const content = extractContent(action);
    lines.push(`${agent} ${label}${content ? `：${content}` : ""}`);
    wrote += 1;
  }
  if (wrote === 0) return "";
  return lines.join("\n");
}
