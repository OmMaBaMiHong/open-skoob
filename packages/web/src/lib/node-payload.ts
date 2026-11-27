/**
 * 图谱节点卡属性表的公共渲染：字段中文映射 + 展示排序 + payload 解析。
 *
 * 从拆书页抽出成 lib——知识图谱页悬停卡与拆书页节点卡共用同一份标签与
 * 顺序，组件不必反向 import 页面模块（会把整页 bundle 拖进图谱页）。
 */

/** 档案字段 → 中文标签（详情卡用）。 */
export const PAYLOAD_FIELD_ZH: Readonly<Record<string, string>> = {
  plot_weight: "剧情权重", appearance_count: "出场次数", first_chapter: "首次登场",
  tier: "层级", type: "类型", persona: "人设", bio: "简介", profile: "档案",
  behavior: "行为模式", attributes: "属性", memory: "记忆",
  growth_timeline: "成长轨迹", major_events: "大事件", summary: "摘要",
  goal: "目标", conflict: "冲突", abilities: "能力", relationships: "关系",
  growth: "成长", appearance: "外貌",
};

/** 字段展示优先级（对齐老前端 renderNodeCardPayload：人设/简介在前，摘要最后）。 */
const PAYLOAD_ORDER: ReadonlyArray<string> = [
  "plot_weight", "appearance_count", "first_chapter", "tier", "type",
  "persona", "bio", "profile", "behavior", "attributes",
  "memory", "growth_timeline", "major_events", "summary",
];

/** 档案 payload JSON → [标签, 文本] 行；persona 等对象按子字段逐行展开。 */
export function payloadEntries(payloadJson: string): ReadonlyArray<readonly [string, string]> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    return [["档案", payloadJson]];
  }
  const keys = Object.keys(parsed).sort((a, b) => {
    const ia = PAYLOAD_ORDER.indexOf(a);
    const ib = PAYLOAD_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  const rows: Array<readonly [string, string]> = [];
  for (const key of keys) {
    const value = parsed[key];
    if (value === null || value === undefined || value === "") continue;
    if (typeof value === "string") {
      rows.push([PAYLOAD_FIELD_ZH[key] ?? key, value]);
    } else if (typeof value === "object" && !Array.isArray(value)) {
      // persona 六块这类对象：逐子字段一行，不把整段 JSON 糊给用户
      for (const [sub, subValue] of Object.entries(value as Record<string, unknown>)) {
        const text = typeof subValue === "string" ? subValue : JSON.stringify(subValue);
        if (text) rows.push([PAYLOAD_FIELD_ZH[sub] ?? sub, text]);
      }
    } else {
      rows.push([PAYLOAD_FIELD_ZH[key] ?? key, JSON.stringify(value)]);
    }
  }
  return rows;
}
