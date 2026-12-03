import {expect, it, vi} from "vitest";
import {createChapterThinking, createIntentThinking, currentChapterThinking, currentIntentThinking, thinkingFragments} from "./chapter-thinking.js";

it("immediately publishes the first text, replays active text by book, and releases it on abort", () => {
  const send = vi.fn(), controller = new AbortController();
  const writer = createChapterThinking("book", "chapter_write-420", "run", send, controller.signal);
  writer.append("先写", "one");
  expect(send.mock.calls[0]?.[0]).toMatchObject({offset:0, text:"先写"});
  writer.append("钟声", "one");
  writer.append("再写雪", "two");
  const snapshot = currentChapterThinking("book")!;
  expect(snapshot.text).toBe("先写钟声\n\n再写雪");
  const input = "风".repeat(899) + "🔔" + "\0".repeat(9000);
  const fragments = [...thinkingFragments({...snapshot,text:input})];
  expect(fragments.map(f => f.text).join("")).toBe(input);
  expect(fragments.every(f => Buffer.byteLength(JSON.stringify(f)) < 7500)).toBe(true);
  expect(fragments[1]?.offset).toBe(899);
  controller.abort();
  expect(currentChapterThinking("book")).toBeUndefined();
  expect(send.mock.calls).toHaveLength(1);
});

it("replays intent thoughts only for the owner and active session", () => {
  const send = vi.fn(), controller = new AbortController();
  const intent = createIntentThinking("author", "session", "run", send, controller.signal);
  intent.append("先梳理主角", "one");
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session", runId: "run", offset: 0, text: "先梳理主角" }));
  expect(currentIntentThinking("author", "session")?.text).toBe("先梳理主角");
  expect(currentIntentThinking("other", "session")).toBeUndefined();
  expect(currentIntentThinking("author", "different")).toBeUndefined();
  intent.close();
  expect(currentIntentThinking("author", "session")).toBeUndefined();
});
