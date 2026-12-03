import { randomUUID } from "node:crypto";
import { requirePool } from "@skoob/core/db";
import { expect, it, vi } from "vitest";
import { BookEventRelay } from "./book-event-relay.js";

it("relays chapter text in order and points oversized text to the saved step", async () => {
  const bookId = randomUUID(), owner = randomUUID(), stepId = "chapter_write-420";
  const tag = {bookId, stepId, requestId:"run", stage:"chapter_write"};
  const writer = new BookEventRelay(requirePool()), website = new BookEventRelay(requirePool());
  const delivered = vi.fn(), self = vi.fn();
  try {
    await writer.start(self);
    await website.start((event, data, audience) => {
      if ((data as typeof tag).bookId === bookId) delivered(event, data, audience);
    });
    const first = {...tag, phase:"delta", text:"下雨了。", textOffset:0, revision:5};
    const second = {...tag, phase:"delta", text:"灯亮了。", textOffset:4, revision:9};
    writer.publish("creation-loop:text", first, owner);
    writer.publish("creation-loop:text", second, owner);
    writer.publish("creation-loop:text", {...tag, phase:"complete", text:"山".repeat(4200), revision:10}, owner);
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(3));
    expect(delivered.mock.calls).toEqual([
      ["creation-loop:text", first, owner], ["creation-loop:text", second, owner],
      ["creation-loop:text", {bookId, stepId, requestId:"run", phase:"complete", revision:10, reloadText:true}, owner],
    ]);
    expect(self.mock.calls.some(([,data]) => data.bookId === bookId)).toBe(false);
  } finally { website.close(); writer.close(); }
});

it("relays the live writer's fragments and directs a reconnect replay to the requesting connection", async () => {
  const {createChapterThinking, currentChapterThinking, thinkingFragments} = await import("./chapter-thinking.js");
  const bookId = randomUUID(), owner = randomUUID(), connectionId = randomUUID();
  const writer = new BookEventRelay(requirePool()), website = new BookEventRelay(requirePool());
  const seen = vi.fn();
  const output = createChapterThinking(bookId, "chapter_write-420", "run", data => writer.publish("chapter:thinking", data, owner));
  try {
    await writer.start((event, data, audience) => {
      if (event !== "chapter:thinking-sync" || (data as {bookId:string}).bookId !== bookId) return;
      for (const chunk of thinkingFragments(currentChapterThinking(bookId)!)) writer.publish("chapter:thinking", {...chunk, connectionId}, audience);
    });
    await website.start((event, data, audience) => {
      if ((data as {bookId:string}).bookId === bookId) seen(event, data, audience);
    });
    const raw = "钟声🌧".repeat(1500);
    output.append(raw, "first");
    await vi.waitFor(() => expect(seen.mock.calls.map(([,d])=>d.text).join("")).toBe(raw));
    website.publish("chapter:thinking-sync", {bookId,connectionId}, owner);
    await vi.waitFor(() => expect(seen.mock.calls.filter(([,d])=>d.connectionId === connectionId).map(([,d])=>d.text).join("")).toBe(raw));
    expect(seen.mock.calls.every(([event,,audience])=>event === "chapter:thinking" && audience === owner)).toBe(true);
  } finally {output.close();website.close();writer.close();}
});

it("notifies live subscribers of committed catalogs without sending large chapter batches", async () => {
  const bookId = randomUUID(), owner = randomUUID();
  const writer = new BookEventRelay(requirePool()), website = new BookEventRelay(requirePool());
  const delivered = vi.fn();
  try {
    await writer.start(() => undefined);
    await website.start((event, data, audience) => {
      if ((data as { bookId?: string }).bookId === bookId) delivered(event, data, audience);
    });
    writer.publish("creation-loop:catalog", { bookId, chapters: [{ title: "已保存", summary: "章纲".repeat(6000) }] }, owner);
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledExactlyOnceWith("creation-loop:catalog", { bookId, reloadCatalog: true }, owner));
  } finally { website.close(); writer.close(); }
});
