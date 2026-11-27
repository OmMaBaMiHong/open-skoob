import type { GeneratedOntology } from "./ontology-generator.js";

/**
 * 生成《仿真世界指导》(P0-8)——舆情 agent 演化的世界运行真相。
 *
 * 依据(设计文档 v15):编排总纲管「何时推演/推演什么」,仿真指导管
 * 「世界运行真相」——世界规则/势力关系/剧情方向/平台规则,注入 agent
 * system message,保证舆情演化不偏离设定。
 */
export interface SimulationGuidanceInput {
  readonly ontology: Pick<GeneratedOntology, "entity_types" | "relation_types" | "world_rules" | "analysis_summary">;
  /** 用户指令(仿真需求)。 */
  readonly requirement: string;
  /** 剧情方向(用户选定,如 热血升级流/悬疑解密;未选则省略)。 */
  readonly direction?: string;
}

export function buildSimulationGuidance(input: SimulationGuidanceInput): string {
  const lines: string[] = ["# 世界运行真相(仿真指导)", ""];
  lines.push("> 这是本世界的运行规则与剧情方向,舆情推演必须遵守,不得偏离。", "");

  const requirement = input.requirement.trim();
  if (requirement) {
    lines.push("## 仿真需求", requirement, "");
  }

  const rules = input.ontology.world_rules ?? [];
  if (rules.length > 0) {
    lines.push("## 世界规则(不可违背)");
    for (const rule of rules) {
      const implication = rule.implication?.trim();
      lines.push(`- ${rule.rule}${implication ? `(违反/后果:${implication})` : ""}`);
    }
    lines.push("");
  }

  const summary = input.ontology.analysis_summary?.trim();
  if (summary) {
    lines.push("## 世界基调", summary, "");
  }

  const direction = input.direction?.trim();
  if (direction) {
    lines.push("## 剧情方向", direction, "");
  }

  const entityTypes = input.ontology.entity_types ?? [];
  if (entityTypes.length > 0) {
    lines.push("## 实体类型(世界里的角色/势力/概念)");
    for (const type of entityTypes) {
      const desc = (type as { description?: string }).description;
      lines.push(`- ${type.name}${desc ? `:${desc}` : ""}`);
    }
    lines.push("");
  }

  const relationTypes = input.ontology.relation_types ?? [];
  if (relationTypes.length > 0) {
    lines.push("## 关系类型", relationTypes.map((r) => `- ${r.name}:${r.description}`).join("\n"), "");
  }

  return lines.join("\n").trim();
}
