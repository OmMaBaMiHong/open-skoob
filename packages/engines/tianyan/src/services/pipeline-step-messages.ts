/**
 * 天衍推演前置步骤消息(A1-A4)——工具执行过程逐步推给用户,不黑盒。
 * A5 智能体卡片见 agent-profiles-message.ts(每 agent 卡片)。
 */
import { PLATFORM_CONFIGS } from "../wonderwall/simulations/platform-registry.js";

export function buildWorldviewAggregateMessage(
  worldRules: string,
  cultivation: string,
  factions: string,
): string {
  return [
    "📋 天衍推演 · 步骤 1/8 · 聚合世界观",
    "",
    "| 维度 | 内容 |",
    "|---|---|",
    `| 世界规则 | ${worldRules || "—"} |`,
    `| 修炼体系 | ${cultivation || "—"} |`,
    `| 势力雏形 | ${factions || "—"} |`,
  ].join("\n");
}

export function buildOntologyMessage(
  entityTypes: ReadonlyArray<string>,
  relationTypes: ReadonlyArray<string>,
  analysisSummary: string,
): string {
  const lines: string[] = ["📋 天衍推演 · 步骤 2/8 · 本体结构", ""];
  if (entityTypes.length > 0) {
    lines.push("### 实体类型");
    lines.push("");
    lines.push("| 实体类型 | 说明 |");
    lines.push("|---|---|");
    for (const type of entityTypes) lines.push(`| ${type} | 参与剧情的实体类型 |`);
    lines.push("");
  }
  if (relationTypes.length > 0) {
    lines.push("### 关系类型");
    lines.push("");
    lines.push("| 关系类型 | 说明 |");
    lines.push("|---|---|");
    for (const rel of relationTypes) lines.push(`| ${rel} | 实体间的关系 |`);
    lines.push("");
  }
  if (analysisSummary) lines.push(`- 世界基调：${analysisSummary.slice(0, 200)}`);
  return lines.join("\n");
}

export function buildGraphBuildMessage(
  nodeCount: number,
  edgeCount: number,
  indexType: string,
): string {
  return [
    "🗺 天衍推演 · 步骤 3/8 · RAG 构建（启动天王引擎）",
    "",
    `- 图谱：${nodeCount} 节点 / ${edgeCount} 边`,
    `- 索引：${indexType} 已就绪`,
  ].join("\n");
}

export function buildSimConfigMessage(
  platforms: ReadonlyArray<string>,
  rounds: number,
  agentCount: number,
  direction: string,
): string {
  // 6 平台推荐算法权重从 platform-registry 读(单一来源,不硬编码)。
  const algoRows: Array<[string, string, string, string, string, string]> = PLATFORM_CONFIGS.map((p) => [
    p.zhLabel,
    String(p.recsysWeights.recency),
    String(p.recsysWeights.popularity),
    String(p.recsysWeights.relevance),
    String(p.recsysWeights.viral_threshold),
    String(p.recsysWeights.echo_chamber_strength),
  ]);
  return [
    "📋 天衍推演 · 步骤 4/8 · 模拟配置",
    "",
    "| 平台 | 模拟时长 | 总轮次 | 每轮时长 | 智能体 | 剧情方向 |",
    "|---|---|---|---|---|---|",
    `| ${platforms.join("、")} | ${rounds} 小时 | ${rounds} 轮 | 60 分钟 | 约 ${agentCount} 个 | ${direction || "—"} |`,
    "",
    "### 推荐算法",
    "",
    "| 平台 | 时效性 | 热度 | 相关性 | 病毒阈值 | 回音室 |",
    "|---|---|---|---|---|---|",
    ...algoRows.map((r) => `| ${r.join(" | ")} |`),
    "",
    "### 活跃时段",
    "",
    "- 高峰 ×1.5（8:00-10:00 / 18:00-21:00），清晨 ×0.7（6:00-8:00），低峰 ×0.05（0:00-5:00）",
    "- 每小时活跃数：1-3",
  ].join("\n");
}
