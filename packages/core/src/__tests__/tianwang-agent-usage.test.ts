import { describe, expect, it, vi } from "vitest";
import type { LLMClient } from "../llm/provider.js";
import * as llmProvider from "../llm/provider.js";
import { TianwangDeconstructionAgent } from "../tianwang/deconstructor.js";

const TEST_CLIENT: LLMClient = {
  provider: "openai",
  apiFormat: "chat",
  stream: false,
  defaults: {
    temperature: 0.2,
    maxTokens: 8_192,
    thinkingBudget: 0,
    extra: {},
  },
};

const USAGE = {
  promptTokens: 20,
  completionTokens: 10,
  totalTokens: 30,
  cost: { status: "not_billed" as const, reason: "fixture" },
};

describe("Tianwang LLM agent usage", () => {
  it("reports numeric transport progress, preserves the existing observer, and unsubscribes", async () => {
    const observer = vi.fn(), existing = vi.fn();
    const agent = new TianwangDeconstructionAgent({ client: TEST_CLIENT, model: "test", projectRoot: process.cwd(), onStreamProgress: existing });
    const chat = vi.spyOn(llmProvider, "chatCompletion").mockImplementation(async (_client, _model, _messages, options) => {
      options?.onStreamProgress?.({ elapsedMs: 1000, totalChars: 120, chineseChars: 60, status: "streaming" });
      return { content: JSON.stringify({ title: "突围", summary: "逃出追捕", escalations: ["身份暴露", "获得援手"] }), usage: USAGE };
    });
    try {
      const stop = agent.observeProgress(observer);
      await agent.summarizeCycle({});
      expect(observer.mock.calls.map(([value]) => value.totalChars)).toEqual([0, 120]);
      expect(existing).toHaveBeenCalledOnce();
      expect(Object.keys(observer.mock.calls[1]![0])).toEqual(["elapsedMs", "totalChars", "chineseChars", "status"]);
      stop(); await agent.summarizeCycle({});
      expect(observer).toHaveBeenCalledTimes(2);
    } finally { chat.mockRestore(); }
  });

  it("attaches the responsible expert only to actual model calls and records only a validated delivery", async () => {
    const checkpoint=new Map<string,unknown>();
    const onDelivered=vi.fn();
    const resolveExpert=vi.fn(async()=>({prompt:"脉络师技能：按原文事件梳理叙事循环",onDelivered}));
    const chat=vi.spyOn(llmProvider,"chatCompletion")
      .mockResolvedValueOnce({content:"{}",usage:USAGE})
      .mockResolvedValueOnce({content:JSON.stringify({title:"突围",summary:"逃出追捕",escalations:["获得援手"]}),usage:USAGE});
    const agent=new TianwangDeconstructionAgent({client:TEST_CLIENT,model:"test",projectRoot:process.cwd()}, {},
      {read:async key=>checkpoint.get(key),write:async (key,value)=>{checkpoint.set(key,value);}},resolveExpert);
    try {
      await expect(agent.summarizeCycle({})).resolves.toMatchObject({value:{title:"突围"}});
      expect(resolveExpert).toHaveBeenCalledWith("cycle summary");
      expect(chat.mock.calls.every(call=>String(call[2][0]?.content).includes("脉络师技能"))).toBe(true);
      expect(onDelivered).toHaveBeenCalledOnce();
      await agent.summarizeCycle({});
      expect(chat).toHaveBeenCalledTimes(2);
      expect(onDelivered).toHaveBeenCalledOnce();
    } finally {chat.mockRestore();}
  });

  it("accepts a bare conclusions array without weakening required evidence validation", async () => {
    const conclusion = { id: "engine", type: "story-engine", title: "压力链", summary: "目标与代价同步升级", evidenceNodeIds: ["chapter-1"] };
    const chat = vi.spyOn(llmProvider, "chatCompletion")
      .mockResolvedValueOnce({ content: JSON.stringify([conclusion]), usage: USAGE })
      .mockResolvedValueOnce({ content: JSON.stringify([{ ...conclusion, evidenceNodeIds: [] }]), usage: USAGE })
      .mockResolvedValueOnce({ content: JSON.stringify([{ ...conclusion, evidenceNodeIds: [] }]), usage: USAGE });
    const agent = new TianwangDeconstructionAgent({ client: TEST_CLIENT, model: "test-model", projectRoot: process.cwd() });
    const input = {
      source: { sourceBookId: "book-1", title: "来源书", author: "作者", sourceSha256: "a".repeat(64), license: "owned" as const },
      chapterCards: [], narrativeUnits: [], domainAssets: [],
    };
    try {
      await expect(agent.buildReverseOutline(input)).resolves.toMatchObject({ value: [conclusion] });
      await expect(agent.buildReverseOutline(input)).rejects.toThrow(/requires evidence/);
    } finally { chat.mockRestore(); }
  });

  it("propagates request identity, review feedback, and Workflow usage", async () => {
    const chat = vi.spyOn(llmProvider, "chatCompletion")
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: "冲突升级",
          events: ["追兵抵达"],
          stateChanges: [],
          hooks: [],
          readerRewards: [],
          rhythmPosition: "escalation",
          evidenceNodeIds: ["scene-1"],
        }),
        usage: USAGE,
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          conclusions: [{
            id: "engine",
            type: "story-engine",
            title: "压力链",
            summary: "目标与代价同步升级",
            evidenceNodeIds: ["scene-1"],
          }],
        }),
        usage: USAGE,
      });
    const context = {
      client: TEST_CLIENT,
      model: "test-model",
      projectRoot: process.cwd(),
      requestId: "tianwang-request-1",
      retryProviderRequest: true,
    };
    const deconstruction = new TianwangDeconstructionAgent(context);

    await expect(deconstruction.analyzeChapter({
      source: {
        sourceBookId: "book-1",
        title: "来源书",
        author: "作者",
        sourceSha256: "a".repeat(64),
        license: "owned",
      },
      chapter: {
        id: "chapter-1",
        kind: "chapter",
        title: "第一章",
        summary: "第一章摘要",
        chapterNumber: 1,
        page: 1,
        sourcePath: "chapters/1.md",
        startOffset: 0,
        endOffset: 4,
        contentSha256: "c".repeat(64),
      },
      evidenceNodes: [],
      evidence: [],
    })).resolves.toMatchObject({
      value: { summary: "冲突升级", evidenceNodeIds: ["scene-1"] },
      usage: { tokens: 30, costUsd: 0 },
    });
    await expect(deconstruction.buildReverseOutline({
      source: {
        sourceBookId: "book-1",
        title: "来源书",
        author: "作者",
        sourceSha256: "a".repeat(64),
        license: "owned",
      },
      chapterCards: [],
      narrativeUnits: [],
      domainAssets: [],
      reviewFeedback: "强化伏笔回收的因果链",
    })).resolves.toMatchObject({
      value: [{ id: "engine", evidenceNodeIds: ["scene-1"] }],
      usage: { tokens: 30, costUsd: 0 },
    });

    for (const call of chat.mock.calls) {
      expect(call[3]).toMatchObject({
        requestId: "tianwang-request-1",
        retry: true,
      });
    }
    expect(JSON.parse(String(chat.mock.calls[1]?.[2][1]?.content))).toMatchObject({
      reviewFeedback: "强化伏笔回收的因果链",
    });
  });
});
