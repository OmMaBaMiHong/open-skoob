import { describe, expect, it, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  appendManualSessionMessages,
  appendTranscriptEvents,
  appendTranscriptEvent,
  nextTranscriptSeq,
  readTranscriptEvents,
} from "../interaction/session-transcript.js";
import { deriveBookSessionFromTranscript, restoreAgentMessagesFromTranscript } from "../interaction/session-transcript-restore.js";
import type {
  MessageEvent,
  RequestCommittedEvent,
  RequestStartedEvent,
} from "../interaction/session-transcript-schema.js";

/*
 * 会话记录存**库**，不是文件。这套用例原来建临时目录写 jsonl 再断言文件内容；
 * 存储搬进 agent_session_event 之后，业务不变量照测，换个地方存。
 */
const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("transcript"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

describeDb("session transcript codec", () => {
  // 会话在库里；函数签名里的 projectRoot 形参已被忽略。
  const projectRoot = "";

  it("事件原样读回，raw AgentMessage 字段不丢", async () => {
    const started: RequestStartedEvent = {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 1,
      timestamp: 100,
      input: "继续写",
    };
    const message: MessageEvent = {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "m1",
      parentUuid: null,
      seq: 2,
      role: "assistant",
      timestamp: 101,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "推理", signature: "sig-1" },
          { type: "text", text: "正文" },
        ],
        provider: "anthropic",
        api: "anthropic-messages",
        model: "claude",
        usage: {
          input: 1,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 3,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 101,
      },
    };

    await appendTranscriptEvent(projectRoot, started);
    await appendTranscriptEvent(projectRoot, message);

    /*
     * 原来这里读文件、断言「有两行」——那是 jsonl 的实现细节。
     * 事件进库之后，等价的不变量是：两条事件都读得回来，raw 字段不丢。
     */

    const events = await readTranscriptEvents(projectRoot, "s1");
    expect(events).toHaveLength(2);
    expect((events[1] as MessageEvent).message).toMatchObject({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "推理", signature: "sig-1" },
        { type: "text", text: "正文" },
      ],
    });
  });

  it("按已有 transcript 分配单调递增 seq", async () => {
    const committed: RequestCommittedEvent = {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 7,
      timestamp: 100,
    };

    await appendTranscriptEvent(projectRoot, committed);

    await expect(nextTranscriptSeq(projectRoot, "s1")).resolves.toBe(8);
  });

  it("atomically assigns unique seq for concurrent generated events", async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        appendTranscriptEvents(projectRoot, "s-concurrent", ({ nextSeq }) => [{
          type: "request_started",
          version: 1,
          sessionId: "s-concurrent",
          requestId: `r-${index}`,
          seq: nextSeq,
          timestamp: 100 + index,
          input: `input-${index}`,
        }]),
      ),
    );

    const events = await readTranscriptEvents(projectRoot, "s-concurrent");
    expect(events).toHaveLength(10);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("appendManualSessionMessages 写入 committed request 并保留 raw assistant message", async () => {
    await appendManualSessionMessages(projectRoot, "s1", [{
      role: "assistant",
      content: [{ type: "text", text: "fallback" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "fake",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 10,
    }], "fallback-input");

    const events = await readTranscriptEvents(projectRoot, "s1");
    expect(events.map((event) => event.type)).toEqual([
      "request_started",
      "message",
      "request_committed",
    ]);
    expect(events[0]).toMatchObject({ type: "request_started", input: "fallback-input" });

    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1");
    expect(restored).toMatchObject([
      { role: "assistant", content: [{ type: "text", text: "fallback" }] },
    ]);
  });

  it("appendManualSessionMessages can persist manual tool executions for Studio replay", async () => {
    await appendManualSessionMessages(projectRoot, "s-tool", [{
      role: "assistant",
      content: [{ type: "text", text: "" }],
      api: "anthropic-messages",
      provider: "openai",
      model: "fake",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 10,
    }], "start play", {
      sessionKind: "play",
      legacyDisplay: {
        toolExecutions: [{
          id: "play-1",
          tool: "play_start",
          label: "启动互动世界",
          status: "completed",
          details: { kind: "play_world_started", suggestedActions: ["开门"] },
          startedAt: 1,
          completedAt: 2,
        }],
      },
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s-tool");
    expect(session?.messages).toEqual([
      expect.objectContaining({
        role: "assistant",
        content: "",
        toolExecutions: [
          expect.objectContaining({
            tool: "play_start",
            details: expect.objectContaining({ suggestedActions: ["开门"] }),
          }),
        ],
      }),
    ]);
  });

  it("从 core index 导出 transcript helper", async () => {
    const core = await import("../index.js");
    expect(typeof core.readTranscriptEvents).toBe("function");
    expect(typeof core.restoreAgentMessagesFromTranscript).toBe("function");
    expect(typeof core.TranscriptEventSchema.safeParse).toBe("function");
  }, 15_000);
});
