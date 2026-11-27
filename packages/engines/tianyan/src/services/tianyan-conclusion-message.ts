/**
 * 推演完成结论消息——舆情推演的最终结论(不是中间过程)。
 * 中间过程(本体/建图/配置/每轮行为)累积进消息的 thinking 字段(折叠),
 * 这里只生成最终结论:舆论走向/关键事件/转折点/结论。
 */

interface TrajectoryLike {
  agent_configs?: readonly unknown[] | null;
  actions?: readonly Record<string, unknown>[] | null;
  turning_points?: readonly Record<string, unknown>[] | null;
}

function readString(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

/**
 * 从 trajectory 聚合出最终结论。
 * 舆论走向:按轮次分段统计主题;关键事件:有实质内容的 agent 行为;
 * 转折点:trajectory.turning_points 或规则识别;结论:聚合总结。
 */
export function buildTianyanConclusionMessage(trajectory: TrajectoryLike, rounds: number): string {
  const actions = Array.isArray(trajectory.actions) ? trajectory.actions : [];
  const turningPoints = Array.isArray(trajectory.turning_points) ? trajectory.turning_points : [];
  const agentCount = Array.isArray(trajectory.agent_configs) ? trajectory.agent_configs.length : 0;

  const lines: string[] = ["📊 天衍推演 · 推演完成", ""];

  // 关键事件(有实质内容的 agent 行为,前 10 条)。
  const events = actions
    .filter((a) => a && typeof a === "object" && a.action_type !== "do_nothing")
    .map((a) => {
      const agent = readString(a.agent_name) || "未知";
      const type = readString(a.action_type) || "行动";
      const args = (a.action_args ?? {}) as Record<string, unknown>;
      const content = readString(args.content);
      return {
        round: typeof a.round === "number" ? a.round : undefined,
        agent,
        type,
        content: content.slice(0, 80) || type,
      };
    })
    .filter((e) => e.content !== e.type || e.type === "post" || e.type === "comment");

  // 转折点:优先用 trajectory 的,否则从关键事件里挑"对立/冲突"类行为。
  const turning = turningPoints.length > 0
    ? turningPoints.map((tp) => {
        const round = typeof tp.round === "number" ? `第${tp.round}轮 ` : "";
        const label = readString(tp.label) || readString(tp.summary) || readString(tp.description) || "事件转折";
        return `${round}${label}`;
      })
    : events
        .filter((e) => /对抗|对立|冲突|反对|揭露|警告|质疑|反击|爆发/i.test(`${e.agent} ${e.content}`))
        .slice(0, 3)
        .map((e) => `${typeof e.round === "number" ? `第${e.round}轮 ` : ""}${e.agent}：${e.content.slice(0, 40)}`);

  // 舆论走向:按轮次分段(前/中/后各取代表性行为)。
  const sorted = [...events].sort((a, b) => (a.round ?? 0) - (b.round ?? 0));
  const maxRound = sorted.reduce((m, e) => Math.max(m, e.round ?? 0), 0);
  const phase = (p: number): string => {
    const inPhase = sorted.filter((e) => {
      if (maxRound <= 0) return true;
      const cutoff = Math.max(1, Math.floor(maxRound / 3));
      if (p === 0) return (e.round ?? 0) <= cutoff;
      if (p === 1) return (e.round ?? 0) > cutoff && (e.round ?? 0) <= cutoff * 2;
      return (e.round ?? 0) > cutoff * 2;
    });
    const speakers = [...new Set(inPhase.slice(0, 5).map((e) => e.agent))];
    const themes = [...new Set(inPhase.slice(0, 5).map((e) => e.content.slice(0, 20)))];
    if (inPhase.length === 0) return "——";
    return `${inPhase.length} 条行为，主要参与者：${speakers.join("、")}；主题：${themes.join("；")}`;
  };

  lines.push(`- ${rounds} 轮舆情推演 · ${agentCount} 个智能体 · ${actions.length} 个行为事件 · ${turning.length} 个转折点`);
  lines.push("");
  lines.push("### 舆论走向");
  lines.push(`- 前期：${phase(0)}`);
  lines.push(`- 中期：${phase(1)}`);
  lines.push(`- 后期：${phase(2)}`);
  // 关键事件不在此文本复述(与实时时间线重复)——由前端用结构化数据渲染时间线。
  if (turning.length > 0) {
    lines.push("");
    lines.push("### 转折点");
    for (const tp of turning.slice(0, 5)) lines.push(`- ${tp}`);
  }
  lines.push("");
  lines.push("### 结论");
  const conclusion =
    turning.length > 0
      ? `舆论从 ${turning[0].split(" ")[0] || "初始话题"} 开始发酵，经历 ${turning.length} 个转折，形成清晰的对立与共识——可直接作为后续剧情的冲突起点与章节走向依据。`
      : `舆情推演完成，共 ${actions.length} 个行为事件，已形成可消费的舆论轨迹——作为后续剧情的冲突起点。`;
  lines.push(conclusion);
  return lines.join("\n");
}
