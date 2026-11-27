import type { BrainstormCard } from "./api";

/** 把一张脑洞卡组装成输入台种子（详情弹窗与首页轨道共用同一份契约）。 */
export function buildBrainstormSeed(card: BrainstormCard): string {
  const plan = (card.fullPlan ?? {}) as Record<string, unknown>;
  const list = (v: unknown): ReadonlyArray<string> => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const groups: ReadonlyArray<[string, ReadonlyArray<string>]> = [
    ["势力", list(plan.factions)], ["场景", list(plan.locations)], ["世界规则", list(plan.rules)], ["升级触发器", list(plan.triggers)],
  ];
  const synopsisLine = card.synopsis?.trim() ? `\n简介：${card.synopsis.trim()}` : "";
  const groupLines = groups.filter(([, values]) => values.length > 0).map(([label, values]) => `\n${label}：${values.join("；")}`).join("");
  return `基于热点「${card.originalTitle}」的虚构故事。\n书名：${card.title}\n题材：${card.genre}\n核心冲突：${card.coreConflict}\n主角：${card.protagonist}\n故事前提：${card.premise}${synopsisLine}${groupLines}`;
}
