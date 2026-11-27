import { describe, expect, it } from "vitest";
import type { LlmGateway } from "./llm/gateway.js";
import { createOntologyGenerator, type GeneratedOntology } from "./ontology-generator.js";
import { novelEntityTypes, novelRelationTypes } from "../wonderwall/novel/ontology.js";

function fakeLlm(overrides?: Partial<LlmGateway>): LlmGateway {
  return {
    async generateText(opts) {
      return {
        text: JSON.stringify({}),
        toolCalls: [],
        finishReason: "stop",
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
    async chat() {
      return "";
    },
    async chatWithMessages() {
      return JSON.stringify({});
    },
    async chatJson() {
      return {
        entity_types: [
          { name: "灵根修士", description: "拥有灵根的修炼者", attributes: ["灵根属性", "境界"] },
          { name: "宗门", description: "修炼势力", attributes: ["传承", "资源"] },
        ],
        relation_types: [
          { name: "拜入", description: "加入宗门" },
          { name: "敌对", description: "对抗关系" },
        ],
        world_rules: [
          { rule: "灵根决定修炼上限", implication: "无灵根者无法修炼" },
          { rule: "境界压制", implication: "高境界压制低境界" },
        ],
        analysis_summary: "一个以灵根修炼为核心的玄幻世界,宗门林立,境界森严。",
      };
    },
    ...overrides,
  };
}

describe("ontology generator", () => {
  it("generates novel ontology from inspiration text via LLM JSON", async () => {
    const llm = fakeLlm();
    const generator = createOntologyGenerator(llm);
    const result = await generator.generate({
      requirement: "少城主隐忍复仇,与副城主争权",
      text: "主角是城主府的少城主,被副城主陷害,背负灭门之仇,获得前世记忆后觉醒灵根,踏上修炼之路,最终夺回城主之位。",
    });
    expect(result.entity_types.length).toBeGreaterThan(0);
    expect(result.relation_types.length).toBeGreaterThan(0);
    expect(result.world_rules.length).toBeGreaterThan(0);
    expect(result.analysis_summary.length).toBeGreaterThan(0);
  });

  it("falls back to the default novel ontology on empty LLM output", async () => {
    const llm = fakeLlm({
      async chatJson() {
        return {};
      },
    });
    const generator = createOntologyGenerator(llm);
    const result = await generator.generate({
      requirement: "x",
      text: "y",
    });
    // 回退到受控词表的默认实体/关系;world_rules 空
    expect(result.entity_types.length).toBe(novelEntityTypes().length);
    expect(result.relation_types.length).toBe(novelRelationTypes().length);
    expect(result.world_rules).toEqual([]);
  });

  it("produces ontology that drives NER as a schema (entity types usable as labels)", async () => {
    const llm = fakeLlm();
    const generator = createOntologyGenerator(llm);
    const result = await generator.generate({ requirement: "z", text: "w" });
    expect(result.entity_types.every((t) => t.name && t.name.trim().length > 0)).toBe(true);
    expect(result.relation_types.every((t) => t.name && t.name.trim().length > 0)).toBe(true);
  });

  it("normalizes to a NovelOntology-compatible shape", async () => {
    const llm = fakeLlm();
    const generator = createOntologyGenerator(llm);
    const result: GeneratedOntology = await generator.generate({ requirement: "z", text: "w" });
    const ontology = generator.toNovelOntology(result);
    expect(ontology.entity_types.length).toBeGreaterThan(0);
    expect(ontology.relation_types.length).toBeGreaterThan(0);
  });
});
