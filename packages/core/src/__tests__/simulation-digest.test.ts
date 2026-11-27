import { describe, expect, it, vi } from "vitest";
import { digestSimulation, packUtterances, parseTranscript } from "../creation-loop/simulation-digest.js";

const utter = (n: number, size = 1000) => Array.from({ length: n }, (_, i) => ({ round: i + 1, agent: `角色${i % 3}`, content: `第${i}句`.padEnd(size, "说") }));

describe("simulation digest", () => {
  it("propagates cancellation without retrying or treating it as optional failure", async () => {
    const chatJson = vi.fn(async () => { throw new DOMException("stopped", "AbortError"); });
    await expect(digestSimulation(utter(1), { stage: "t", title: "T", llm: { chatJson } })).rejects.toThrow("stopped");
    expect(chatJson).toHaveBeenCalledOnce();
  });

  it("keeps every accepted item when model merging fails", async () => {
    const chatJson = vi.fn(async (messages: Array<{ content: string }>) => {
      if (messages[1]!.content.includes("合并成一份")) throw new Error("merge unavailable");
      return { events: Array.from({ length: 25 }, (_, i) => ({ round: "1", text: `事件${i}` })) };
    });
    const out = await digestSimulation(utter(50), { stage: "t", title: "T", llm: { chatJson } });
    expect(out.items.events).toHaveLength(25 * out.stats.batches);
  });
  it("packs utterances in order without splitting any", () => {
    const batches = packUtterances(utter(50), 5000);
    expect(batches.flat()).toHaveLength(50);
    expect(batches.flat()[0]).toContain("第0句");
    expect(batches.every((b) => b.every((line) => line.length > 1000))).toBe(true);
  });

  it("compresses small transcripts too without changing the original utterances", async () => {
    const llm = { chatJson: vi.fn(async () => ({ events: [{ round: "1-3", text: "甲发现密信，约乙前往码头" }] })) };
    const original = utter(3, 100);
    const before = structuredClone(original);
    const out = await digestSimulation(original, { stage: "t", title: "T", llm });
    expect(llm.chatJson).toHaveBeenCalledOnce();
    expect(out.stats.passthrough).toBe(false);
    expect(out.markdown).toContain("码头");
    expect(out.markdown).not.toContain("第2句");
    expect(original).toEqual(before);
  });

  it("maps every batch then accepts the complete merged digest", async () => {
    const chatJson = vi.fn(async (messages: Array<{ content: string }>) => messages[1]!.content.includes("合并成一份")
      ? { items: messages[1]!.content.includes("角色原话") ? [{ round: "2", agent: "甲", text: "原话" }] : Array.from({ length: 40 }, (_, i) => ({ round: "1-9", text: `合并事件${i}` })) }
      : {
        events: Array.from({ length: 40 }, (_, i) => ({ round: "1", text: `事件${i}` })),
        quotes: [{ round: "2", agent: "甲", text: "原话" }],
      });
    const out = await digestSimulation(utter(200), { stage: "t", title: "卷前推演", llm: { chatJson } });
    expect(out.stats.batches).toBeGreaterThanOrEqual(10);
    expect(chatJson.mock.calls.length).toBeGreaterThan(out.stats.batches);
    expect(out.stats.reduceLevels).toBeGreaterThan(0);
    expect(out.items.events).toHaveLength(40);
    expect(out.items.events[0]!.text).toBe("合并事件0");
    expect(out.markdown).toContain("### 关键事件");
    expect(out.markdown).toContain("甲：「原话」");
    expect(out.markdown.length).toBeLessThan(out.stats.inputChars / 20);
  });

  it("omits failed optional context while retaining successful batches", async () => {
    let call = 0;
    const chatJson = vi.fn(async () => {
      call += 1;
      if (call <= 2) throw new Error("boom");
      return { events: [{ round: "3", text: "发生了事" }] };
    });
    const out = await digestSimulation(utter(30), { stage: "t", title: "T", llm: { chatJson }, concurrency: 1 });
    expect(out.stats.failedBatches).toBe(1);
    expect(out.markdown).toContain("发生了事");
    expect(out.markdown).not.toContain("第0句");
  });

  it("returns no optional digest when all batches fail", async () => {
    const chatJson = vi.fn(async () => { throw new Error("403 key invalid"); });
    const out = await digestSimulation(utter(30), { stage: "t", title: "T", llm: { chatJson } });
    expect(out.markdown).toBe("");
    expect(out.stats.failedBatches).toBe(out.stats.batches);
  });

  it("parses legacy transcripts back into utterances", () => {
    const parsed = parseTranscript("## 卷纲前推演\n- 行为事件: 3\n- [轮1] 甲: 你好\n续行\n- [轮2] 乙：再见");
    expect(parsed).toEqual([{ round: "1", agent: "甲", content: "你好\n续行" }, { round: "2", agent: "乙", content: "再见" }]);
  });
});


it("accepts model output beyond the suggested item counts", async () => {
  const events = Array.from({ length: 40 }, (_, i) => ({ round: String(i), text: `完整事件${i}` }));
  const quotes = Array.from({ length: 15 }, (_, i) => ({ round: String(i), agent: "甲", text: `完整原话${i}` }));
  const result = await digestSimulation(utter(1, 20), { stage: "t", title: "T", llm: { chatJson: async () => ({ events, quotes }) } });
  expect(result.items.events).toEqual(events);
  expect(result.items.quotes).toEqual(quotes);
});

it("finishes every reduction layer without dropping accepted branches after six levels", async () => {
  let mapped = 0;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const chatJson = vi.fn(async (messages: Array<{ content: string }>) => {
      if (messages[1]!.content.includes("合并成一份")) throw new Error("merge unavailable");
      return { events: [{ round: String(mapped), text: `保留事件${mapped++}` }] };
    });
    const result = await digestSimulation(utter(130, 10), { stage: "t", title: "T", batchChars: 1, llm: { chatJson } });
    expect(result.stats.reduceLevels).toBeGreaterThan(6);
    expect(result.items.events).toHaveLength(130);
    expect(result.items.events.at(-1)?.text).toBe("保留事件129");
  } finally { warn.mockRestore(); }
});
