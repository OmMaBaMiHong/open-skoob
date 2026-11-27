import { expect, it, vi } from "vitest";
import { generateCharacterContract } from "../wonderwall/novel/character-engine.js";
import { generateCyclePlan } from "../wonderwall/novel/plot-loop.js";
import { generateSkeletonIndex } from "../wonderwall/novel/outline-engine.js";
import { extractTopicsFromRequirement } from "../wonderwall/agent/belief-state.js";
import { NerExtractorService } from "./ner-extractor.js";
import { createOntologyGenerator } from "./ontology-generator.js";
import { extractForeshadows, harvestOutlinePaths } from "./simulation-artifacts.js";
import { SimulationConfigGeneratorService } from "./config-generator.js";

it.each(["character", "cycle", "outline"])("%s preserves complete generated data without adding a token cap", async kind => {
  const result = { content: "完整保存生成的数据。".repeat(2000) };
  const chatJson = vi.fn(async (_messages: unknown, _options: unknown) => result);
  const llm = { chatJson } as never;
  const actual = kind === "character" ? await generateCharacterContract({ characterName: "甲", llm, skillMarkdown: "角色要求" })
    : kind === "cycle" ? await generateCyclePlan({ outlineContext: "大纲", activeChapterNum: 1, llm, skillMarkdown: "章纲要求" })
      : await generateSkeletonIndex({ titleSynopsis: "书名简介", worldview: "世界观", knowledgeGraphContext: "既有设定", llm, skillMarkdown: "全书大纲要求" });
  expect(actual).toBe(result);
  expect(chatJson.mock.lastCall![1]).not.toHaveProperty("maxTokens");
});

it("entity extraction does not add its former output cap", async () => {
  const chatJson = vi.fn(async (_messages: unknown, _options: unknown) => ({ entities: [], relations: [] }));
  expect(await new NerExtractorService({ chatJson } as never, {} as never).extract("甲走进城门。", {})).toEqual({ entities: [], relations: [] });
  expect(chatJson.mock.lastCall![1]).not.toHaveProperty("maxTokens");
});

it("keeps all valid topics returned beyond the prompted count", async () => {
  const topics = Array.from({ length: 6 }, (_, i) => `debate topic ${i}`);
  const chat = vi.fn(async (_options: unknown) => JSON.stringify(topics));
  expect(await extractTopicsFromRequirement("模拟争议", chat)).toEqual(topics);
  expect(chat.mock.lastCall![0]).not.toHaveProperty("maxTokens");
});

it("keeps all valid generated relation types", async () => {
  const relations = Array.from({ length: 20 }, (_, i) => ({ name: `RELATION_${i}`, description: `关系${i}` }));
  const generator = createOntologyGenerator({ chatJson: async () => ({ relation_types: relations }) } as never);
  expect((await generator.generate({ requirement: "关系", text: "材料" })).relation_types).toEqual(relations);
});

it("keeps all generated foreshadows and paths beyond the prompted count", async () => {
  const foreshadows = Array.from({ length: 8 }, (_, i) => ({ foreshadow_text: `伏笔${i}` }));
  const paths = Array.from({ length: 8 }, (_, i) => ({ summary: `路径${i}`, risks: [`风险${i}`] }));
  const chat = vi.fn().mockResolvedValueOnce(JSON.stringify(foreshadows)).mockResolvedValueOnce(JSON.stringify(paths));
  const gateway = { chat } as never;
  const speaking = [{ agent: "甲", content: "完整材料" }];
  expect((await extractForeshadows(gateway, speaking, 1)).map(row => row.foreshadow_text)).toEqual(foreshadows.map(row => row.foreshadow_text));
  expect((await harvestOutlinePaths(gateway, speaking)).map(row => row.summary)).toEqual(paths.map(row => row.summary));
});

it("keeps every valid generated market while retaining its input count request", async () => {
  const markets = Array.from({ length: 7 }, (_, i) => ({ question: `市场问题${i}`, outcome_a: "YES", outcome_b: "NO", initial_probability: 0.5, reasoning: `依据${i}` }));
  const generator = new SimulationConfigGeneratorService({ chatJson: async () => ({ markets }) } as never, {} as never) as unknown as {
    generatePredictionMarkets(context: string, requirement: string, events: { hot_topics: string[] }, count: number): Promise<unknown>;
  };
  expect(await generator.generatePredictionMarkets("设定", "模拟", { hot_topics: [] }, 1)).toEqual(markets);
});
