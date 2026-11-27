import { describe, expect, it, vi } from "vitest";
import { TianwangDeconstructionAgent } from "@skoob/core";
import { buildAnalyzer, type StartDeconstructionRunInput } from "./deconstruction-run.js";
import { buildBookDataFromGraph } from "./book-data-from-graph.js";
import { tianwangIndexFixture } from "../../../core/src/__tests__/tianwang-index-fixture.js";

const model = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("../../../core/src/llm/provider.js", async original => ({
  ...await original<typeof import("../../../core/src/llm/provider.js")>(), chatCompletion: model.chat,
}));
vi.mock("../../../core/src/creation-loop/prompt-library.js", async original => ({
  ...await original<typeof import("../../../core/src/creation-loop/prompt-library.js")>(), resolveStepPrompt: async () => null,
}));
const style = { perspective: "第三人称", narrativeDistance: "近", proseRhythm: "快", dialogueDensity: "低" };
const profile = { genre: "赛博修仙悬疑", style, firstHook: { type: "设定钩子", chapter: 1, text: "祖辈算力" } };
const chapters = ["第一章原文", "第二章原文", "第三章原文"];
const index = tianwangIndexFixture({ chapters });

describe("opening persisted recovery and reusable assets", () => {
  it("a new runtime resumes from graph checkpoints and sends only the unfinished merge", async () => {
    let checkpoint: string | undefined;
    const graph = {
      executeRead: async () => checkpoint ? [{ checkpoint }] : [],
      executeWrite: async (_query: string, params: any) => { checkpoint = params.checkpoint; },
    };
    const build = () => buildAnalyzer({
      slug: "test-book", graphId: "test-graph", title: "测试小说", author: "测试", license: "owned",
      bookDir: "/unused", sourceRevision: index.sourceRevision, graph,
      indexIO: { readSource: async (path: string) => chapters[index.chapters.findIndex(c => c.sourcePath === path)]! },
      analyzerAgent: new TianwangDeconstructionAgent({ client: { defaults: { maxTokens: 12000 } }, model: "test" } as never),
    } as unknown as StartDeconstructionRunInput, index);
    model.chat.mockImplementation(async (_c, _m, messages) => {
      if (JSON.parse(messages[1].content).chapter) return { content: '{"notes":"原文观察"}', usage: {} };
      throw new Error("模拟汇总连接中断");
    });
    const request = { chapterNodeIds: index.chapters.map(c => c.id) };
    await expect(build().openingProfile(request)).rejects.toThrow("模拟汇总连接中断");
    expect(Object.keys(JSON.parse(checkpoint!).entries)).toHaveLength(3);
    model.chat.mockReset().mockResolvedValue({ content: JSON.stringify(profile), usage: {} });
    expect(await build().openingProfile(request)).toMatchObject({ genre: profile.genre });
    expect(model.chat).toHaveBeenCalledTimes(1);
    await build().openingProfile(request);
    expect(model.chat).toHaveBeenCalledTimes(1);
  });

  it("keeps a newly discovered hook and genre when assembling a reusable book skill", async () => {
    const graph = { executeRead: async (query: string) => query.includes("coalesce(g.genre") ? [{
      genre: "other", genreLabel: profile.genre, style: JSON.stringify(style), firstHook: JSON.stringify(profile.firstHook),
    }] : query.includes("RETURN e.name AS name") ? [{ name: "主角", type: "Character", persona: "谨慎" }] : [] };
    const data = await buildBookDataFromGraph({ graph: graph as never, graphId: "test", index, title: "测试", author: "作者", license: "owned" });
    expect(data.genre).toBe(profile.genre);
    expect(data.style.suspensePattern).toContain("设定钩子");
    expect(data.style.suspensePattern).toContain("第1章");
    expect(data.style.suspensePattern).toContain("祖辈算力");
  });
});
