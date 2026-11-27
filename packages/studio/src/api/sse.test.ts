import { describe, expect, it } from "vitest";
import { TaskEventStream } from "./sse.ts";

describe("TaskEventStream", () => {
  it("reconnects with the latest sequence in the query", () => {
    const urls: string[] = [];
    const sources: Array<{ close(): void }> = [];
    const stream = new TaskEventStream("/api/v1/tasks/task-1/events", (url) => {
      urls.push(url);
      const source = { close() {} };
      sources.push(source);
      return source;
    });
    stream.recordSequence(7);
    stream.connect();
    expect(urls).toEqual(["/api/v1/tasks/task-1/events?after=7"]);
    stream.close();
    expect(sources).toHaveLength(1);
  });
});
