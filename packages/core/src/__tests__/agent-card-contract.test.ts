/**
 * 智能体卡契约的唯一真源护栏。
 *
 * 这套契约曾经在六处各写一份，其中三处说「缺字段一律不生成」、三处说
 * 「可留空、残缺也保留」——同一个提示词里相邻两条就自相矛盾。而落库的
 * AgentCardSchema 只要求 name，残缺卡本来就照收，净效果是提示词让模型
 * 把本可入库的卡憋回去。归一到 MD 之后，这里挡住两件事：
 *   1. 谁再往提示词里内联一份字段契约（口径又会分叉）；
 *   2. 中英两份 MD 的字段表漂移（字段名是 JSON key，必须逐字相同）。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentCardSchema } from "../agents/agent-sync.js";
import { renderAgentCardContract } from "../agents/prompt-skills.js";

const AGENTS_DIR = join(import.meta.dirname, "..", "agents");

/** 卡上所有字段（belongsTo 是图谱侧派生的，不进生成契约）。 */
const CARD_FIELDS = [
  "tier", "name", "kind", "type", "persona", "appearance", "bio",
  "goal", "conflict", "abilities", "relationships", "growth",
  "plot_weight", "flow_tags",
] as const;

describe("智能体卡契约", () => {
  it.each(["zh", "en"] as const)("%s 契约覆盖落库 schema 的全部字段", language => {
    const contract = renderAgentCardContract(language);
    for (const field of CARD_FIELDS) expect(contract).toContain(field);
  });

  it("只要求 name，其余字段可留空——提示词必须和这条一致", () => {
    // schema 是事实，提示词是说法；说法跟着事实走。
    expect(AgentCardSchema.safeParse({ name: "林簿" }).success).toBe(true);
    for (const language of ["zh", "en"] as const) {
      const contract = renderAgentCardContract(language);
      expect(contract).toMatch(language === "zh" ? /留空/u : /empty/u);
    }
  });

  it("产卡提示词里不得再内联第二份字段契约", () => {
    const offenders: string[] = [];
    for (const file of readdirSync(AGENTS_DIR).filter(name => name.endsWith(".ts"))) {
      const source = readFileSync(join(AGENTS_DIR, file), "utf8");
      // 同一个字符串/模板里同时出现这三个字段 = 又抄了一份卡契约。
      for (const line of source.split("\n")) {
        // 代码里按字段名分流（如 new Set([...]) 区分已知字段与扩展字段）不算契约副本。
        if (line.includes("new Set(")) continue;
        if (line.includes("persona") && line.includes("appearance") && line.includes("plot_weight")) {
          offenders.push(`${file}: ${line.trim().slice(0, 80)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("两种语言的档位与权重口径一致", () => {
    for (const language of ["zh", "en"] as const) {
      const contract = renderAgentCardContract(language);
      expect(contract).toContain("major");
      expect(contract).toContain("minor");
      expect(contract).toContain("99");
      expect(contract).toContain("background");
    }
  });
});
