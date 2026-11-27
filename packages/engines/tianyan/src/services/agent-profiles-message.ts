/** 智能体类型 → 中文标签 + emoji:唯一真相源在 agent-type-classifier(AGENT_TYPE_DEFS + AGENT_TYPE_EMOJI)。 */
import { AGENT_TYPE_EMOJI, agentTypeLabel } from "./agent-type-classifier.js";

/** 舆情角色标签（TianyanAgentProfile 的 role 字段映射）。 */
function roleLabel(role: unknown): string {
  if (typeof role !== "string" || !role) return "";
  const map: Record<string, string> = {
    KOL: "意见领袖", reporter: "爆料者", bystander: "吃瓜群众", troll: "水军",
    official: "官方", expert: "专家", victim: "受害者", fan: "粉丝",
  };
  return map[role] ?? role;
}

function readString(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

/**
 * profiles → 智能体画像卡片列表（对齐 MiroShark：每 agent 一张卡）。
 * 消息流实时推送——每个智能体：emoji/名字（类型徽章·参与度）/@用户名/身份/简介/能力/流派/兴趣。
 */
export function buildAgentProfilesMessage(
  profiles: ReadonlyArray<Record<string, unknown>>,
): string {
  if (profiles.length === 0) return "";
  const lines: string[] = [`🧩 天衍推演 · 步骤 5/8 · 智能体配置（${profiles.length} 个）`, ""];
  for (const p of profiles) {
    const name = readString(p.name) || "未知";
    const agentType = typeof p.agent_type === "string" ? p.agent_type : "";
    const meta = {
      label: agentType ? agentTypeLabel(agentType) : "智能体",
      emoji: AGENT_TYPE_EMOJI[agentType] ?? "🤖",
    };
    const participation = typeof p.plot_participation === "number" ? p.plot_participation : undefined;
    const username = readString(p.username);
    const bio = readString(p.bio);
    const persona = readString(p.persona);
    const abilities = Array.isArray(p.abilities) ? (p.abilities as unknown[]).filter((a): a is string => typeof a === "string") : [];
    const flowTags = Array.isArray(p.flow_tags) ? (p.flow_tags as unknown[]).filter((a): a is string => typeof a === "string") : [];
    const role = roleLabel(p.role);
    const country = readString(p.country);

    lines.push(`${meta.emoji} ${name}（${meta.label}${participation !== undefined ? ` · 参与度 ${participation}` : ""}）`);
    lines.push(`@${username || name}`);
    if (bio) lines.push(bio.slice(0, 200));
    if (persona) lines.push(`- 人设：${persona.slice(0, 200)}`);
    if (abilities.length > 0) lines.push(`- 能力：${abilities.join("、")}`);
    if (flowTags.length > 0) lines.push(`- 流派：${flowTags.join("、")}`);
    if (role) lines.push(`- 舆情角色：${role}`);
    if (country) lines.push(`- 地区：${country}`);
    lines.push("");
  }
  return lines.join("\n").trim();
}
