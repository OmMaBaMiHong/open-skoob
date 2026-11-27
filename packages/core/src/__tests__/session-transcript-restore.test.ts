import { describe, expect, it, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { appendTranscriptEvent } from "../interaction/session-transcript.js";
import {
  adaptRestoredAgentMessagesForModel,
  appendRestoredHistoryBoundary,
  deriveBookSessionFromTranscript,
  restoreAgentMessagesFromTranscript,
  TOOL_RESULT_BRIDGE_TEXT,
} from "../interaction/session-transcript-restore.js";
import type { MessageEvent } from "../interaction/session-transcript-schema.js";

/*
 * 会话记录存**库**，不是文件。
 *
 * 这套用例原来建临时目录、写 `.skoob/sessions/*.jsonl` 再断言文件内容。
 * 存储搬进 agent_session / agent_session_event 之后，那些断言测的是一个
 * 已经不存在的实现。业务不变量照测，只是换了个地方存。
 *
 * `tempDir` 保留成空串：函数签名里的 projectRoot 还在（几十个调用点都在传），
 * 内部已经忽略它。
 */
const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;
const tempDir = "";

beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("restore"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** 恢复保真（审计整改）：逐字窗口只留最近 24 条消息，折叠路径要靠普通对话轮把工具轮推出窗口。 */
async function seedPlainTurns(projectRoot: string, startSeq: number, startTimestamp: number, pairs: number, sessionKind?: string): Promise<void> {
  let seq = startSeq;
  let timestamp = startTimestamp;
  for (let index = 0; index < pairs; index += 1) {
    const requestId = `seed-${startSeq}-${index}`;
    await appendTranscriptEvent(projectRoot, {
      type: "request_started", version: 1, sessionId: "s1", requestId,
      seq: seq++, timestamp: timestamp++, input: `闲聊 ${index}`,
      ...(sessionKind ? { sessionKind } : {}),
    } as any);
    await appendTranscriptEvent(projectRoot, {
      type: "message", version: 1, sessionId: "s1", requestId, uuid: `${requestId}-u`, parentUuid: null,
      seq: seq++, role: "user", timestamp,
      message: { role: "user", content: `闲聊 ${index}`, timestamp },
    } as any);
    timestamp += 1;
    await appendTranscriptEvent(projectRoot, {
      type: "message", version: 1, sessionId: "s1", requestId, uuid: `${requestId}-a`, parentUuid: `${requestId}-u`,
      seq: seq++, role: "assistant", timestamp,
      message: { role: "assistant", content: [{ type: "text", text: `好的 ${index}。` }], api: "anthropic-messages", provider: "anthropic", model: "claude", usage, stopReason: "stop", timestamp },
    } as any);
    timestamp += 1;
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed", version: 1, sessionId: "s1", requestId, seq: seq++, timestamp: timestamp++,
    });
  }
}

describeDb("session transcript restore", () => {
  // 会话在库里，没有 projectRoot 可言；函数签名里那个形参已被忽略。
  const projectRoot = "";

  it("已提交请求落库的压缩摘要替代它覆盖的前缀（驱逐重建不必重新摘要）", async () => {
    await seedPlainTurns(projectRoot, 1, 1, 3); // seq 1..12
    await appendTranscriptEvent(projectRoot, {
      type: "context_compacted", version: 1, sessionId: "s1", requestId: "seed-1-2",
      seq: 13, timestamp: 100, coveredThroughSeq: 7, summary: "摘要：前两轮寒暄已完成。",
    });
    // 未提交请求写下的摘要不采信
    await appendTranscriptEvent(projectRoot, {
      type: "context_compacted", version: 1, sessionId: "s1", requestId: "never-committed",
      seq: 14, timestamp: 101, coveredThroughSeq: 12, summary: "不该出现",
    });
    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1");
    const text = restored.map((message) => JSON.stringify((message as { content?: unknown }).content)).join("\n");
    expect(text).toContain("摘要：前两轮寒暄已完成。");
    expect(text).not.toContain("不该出现");
    expect(text).not.toContain("闲聊 0");
    expect(text).not.toContain("好的 1。");
    expect(text).toContain("闲聊 2");
  });

  it("只恢复已 committed request 内的 message", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 1,
      timestamp: 1,
      input: "hi",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 2,
      role: "user",
      timestamp: 2,
      message: { role: "user", content: "hi", timestamp: 2 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 3,
      timestamp: 3,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      seq: 4,
      timestamp: 4,
      input: "lost",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      uuid: "u2",
      parentUuid: "u1",
      seq: 5,
      role: "user",
      timestamp: 5,
      message: { role: "user", content: "lost", timestamp: 5 },
    } as MessageEvent);

    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1");

    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ role: "user", content: "hi" });
  });

  it("恢复 agent 上下文时把 committed toolResult 折叠为历史摘要", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 1,
      timestamp: 1,
      input: "tool",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: null,
      seq: 2,
      role: "assistant",
      timestamp: 2,
      toolCallId: "tool-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "需要查资料", signature: "sig" },
          { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "a.md" } },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage,
        stopReason: "tool_use",
        timestamp: 2,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "t1",
      parentUuid: "a1",
      seq: 3,
      role: "toolResult",
      timestamp: 3,
      toolCallId: "tool-1",
      sourceToolAssistantUuid: "a1",
      message: {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "read",
        content: [{ type: "text", text: "资料" }],
        details: { path: "a.md" },
        isError: false,
        timestamp: 3,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 4,
      timestamp: 4,
    });
    // 13 轮普通对话把工具轮（消息事件第 1-2 位）推出 24 条逐字窗口，折叠路径才触发。
    await seedPlainTurns(projectRoot, 5, 5, 13);

    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1");

    const body = JSON.stringify(restored);
    expect(restored[0]).toMatchObject({
      role: "system",
      content: expect.stringContaining("历史状态摘要"),
    });
    expect(body).toContain("read");
    expect(body).toContain("资料");
    expect(body).not.toContain("sig");
    expect(body).not.toContain("\"toolCall\"");
    expect(body).not.toContain("\"toolResult\"");
    expect(body).not.toContain(TOOL_RESULT_BRIDGE_TEXT);
  });

  it("恢复 agent 上下文时把历史工具回合折叠为 system 摘要而不是继续回放工具消息", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 1,
      timestamp: 1,
      sessionKind: "book",
      input: "写下一章",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 2,
      role: "user",
      timestamp: 2,
      message: { role: "user", content: "写下一章", timestamp: 2 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: "u1",
      seq: 3,
      role: "assistant",
      timestamp: 3,
      toolCallId: "tool-1",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tool-1", name: "sub_agent", arguments: { agent: "writer" } }],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-pro",
        usage,
        stopReason: "toolUse",
        timestamp: 3,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "t1",
      parentUuid: "a1",
      seq: 4,
      role: "toolResult",
      timestamp: 4,
      toolCallId: "tool-1",
      sourceToolAssistantUuid: "a1",
      message: {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "sub_agent",
        content: [{ type: "text", text: "Chapter 12 written." }],
        isError: false,
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 5,
      timestamp: 5,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      seq: 6,
      timestamp: 6,
      sessionKind: "book",
      input: "哪里节奏慢？",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      uuid: "u2",
      parentUuid: "t1",
      seq: 7,
      role: "user",
      timestamp: 7,
      message: { role: "user", content: "哪里节奏慢？", timestamp: 7 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      uuid: "a2",
      parentUuid: "u2",
      seq: 8,
      role: "assistant",
      timestamp: 8,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "第 7 章后半段节奏慢。" }],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-pro",
        usage,
        stopReason: "stop",
        timestamp: 8,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      seq: 9,
      timestamp: 9,
    });
    // 11 轮普通对话把工具轮（消息事件第 2-3 位）推出逐字窗口；「哪里节奏慢」一轮留在窗内逐字回放。
    await seedPlainTurns(projectRoot, 10, 10, 11, "book");

    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1", "book");
    const body = JSON.stringify(restored);

    expect(restored[0]?.role).toBe("system");
    expect(restored.some((message) => message.role === "user")).toBe(true);
    expect(restored.some((message) => message.role === "assistant")).toBe(true);
    expect(body).toContain("历史状态摘要");
    expect(body).toContain("sub_agent");
    expect(body).toContain("Chapter 12 written.");
    expect(body).toContain("哪里节奏慢");
    expect(body).toContain("第 7 章后半段节奏慢");
    expect(body).not.toContain("\"toolCall\"");
    expect(body).not.toContain("\"toolResult\"");
    expect(body).not.toContain("[Tool results]");
  });

  it("带 sessionKind 恢复旧 transcript 时保留自然对话但不恢复未知模式的工具结果", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "legacy",
      seq: 1,
      timestamp: 1,
      input: "旧会话问题",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "legacy",
      uuid: "u1",
      parentUuid: null,
      seq: 2,
      role: "user",
      timestamp: 2,
      message: { role: "user", content: "旧会话问题", timestamp: 2 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "legacy",
      uuid: "a1",
      parentUuid: "u1",
      seq: 3,
      role: "assistant",
      timestamp: 3,
      toolCallId: "tool-1",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tool-1", name: "sub_agent", arguments: { agent: "writer" } }],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-pro",
        usage,
        stopReason: "toolUse",
        timestamp: 3,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "legacy",
      uuid: "t1",
      parentUuid: "a1",
      seq: 4,
      role: "toolResult",
      timestamp: 4,
      toolCallId: "tool-1",
      sourceToolAssistantUuid: "a1",
      message: {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "sub_agent",
        content: [{ type: "text", text: "legacy chapter result should not return" }],
        isError: false,
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "legacy",
      seq: 5,
      timestamp: 5,
    });

    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1", "book");
    const body = JSON.stringify(restored);

    expect(body).toContain("旧会话问题");
    expect(body).not.toContain("legacy chapter result should not return");
    expect(body).not.toContain("\"toolCall\"");
    expect(body).not.toContain("\"toolResult\"");
  });

  it("恢复 agent 上下文时只保留最近 12 条自然对话", async () => {
    let seq = 1;
    for (let i = 1; i <= 15; i++) {
      const requestId = `r${i}`;
      await appendTranscriptEvent(projectRoot, {
        type: "request_started",
        version: 1,
        sessionId: "s1",
        requestId,
        seq: seq++,
        timestamp: seq,
        sessionKind: "book",
        input: `自然对话 ${i}`,
      });
      await appendTranscriptEvent(projectRoot, {
        type: "message",
        version: 1,
        sessionId: "s1",
        requestId,
        uuid: `u${i}`,
        parentUuid: null,
        seq: seq++,
        role: "user",
        timestamp: seq,
        message: { role: "user", content: `自然对话 ${i}`, timestamp: seq },
      } as MessageEvent);
      await appendTranscriptEvent(projectRoot, {
        type: "request_committed",
        version: 1,
        sessionId: "s1",
        requestId,
        seq: seq++,
        timestamp: seq,
      });
    }

    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1", "book");
    const restoredText = restored.map((message) => {
      const content = (message as any).content;
      return typeof content === "string" ? content : "";
    });

    // 恢复保真（审计整改）：每轮 1 条用户消息 ×15 全部落在 24 条逐字窗口内，原样回放。
    expect(restored).toHaveLength(15);
    expect(restoredText).toContain("自然对话 1");
    expect(restoredText).toContain("自然对话 15");
  });

  it("恢复 agent 上下文时只保留最近 8 条工具摘要", async () => {
    let seq = 1;
    // 14 个工具轮：整体推出逐字窗口后折叠，12 条摘要上限才会截掉最早 2 条。
    for (let i = 1; i <= 14; i++) {
      const requestId = `tool-${i}`;
      const toolCallId = `call-${i}`;
      await appendTranscriptEvent(projectRoot, {
        type: "request_started",
        version: 1,
        sessionId: "s1",
        requestId,
        seq: seq++,
        timestamp: seq,
        sessionKind: "book",
        input: `工具轮 ${i}`,
      });
      await appendTranscriptEvent(projectRoot, {
        type: "message",
        version: 1,
        sessionId: "s1",
        requestId,
        uuid: `a${i}`,
        parentUuid: null,
        seq: seq++,
        role: "assistant",
        timestamp: seq,
        toolCallId,
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: toolCallId, name: "sub_agent", arguments: { agent: "writer" } }],
          api: "openai-completions",
          provider: "openai",
          model: "deepseek-v4-pro",
          usage,
          stopReason: "toolUse",
          timestamp: seq,
        },
      } as MessageEvent);
      await appendTranscriptEvent(projectRoot, {
        type: "message",
        version: 1,
        sessionId: "s1",
        requestId,
        uuid: `t${i}`,
        parentUuid: `a${i}`,
        seq: seq++,
        role: "toolResult",
        timestamp: seq,
        toolCallId,
        sourceToolAssistantUuid: `a${i}`,
        message: {
          role: "toolResult",
          toolCallId,
          toolName: "sub_agent",
          content: [{ type: "text", text: `工具结果 ${i}` }],
          isError: false,
          timestamp: seq,
        },
      } as MessageEvent);
      await appendTranscriptEvent(projectRoot, {
        type: "request_committed",
        version: 1,
        sessionId: "s1",
        requestId,
        seq: seq++,
        timestamp: seq,
      });
    }

    // 12 轮普通对话把 10 个工具轮（20 条消息事件）整体推出 24 条逐字窗口，
    // 折叠成摘要后才存在「最近 8 条工具摘要」上限。
    let seq2 = seq;
    {
      let pair = 0;
      for (let i = 0; i < 12; i++) {
        const requestId = `plain-${i}`;
        await appendTranscriptEvent(projectRoot, {
          type: "request_started", version: 1, sessionId: "s1", requestId,
          seq: seq2++, timestamp: seq2, sessionKind: "book", input: `闲聊 ${i}`,
        });
        await appendTranscriptEvent(projectRoot, {
          type: "message", version: 1, sessionId: "s1", requestId, uuid: `pu${i}`, parentUuid: null,
          seq: seq2++, role: "user", timestamp: seq2,
          message: { role: "user", content: `闲聊 ${i}`, timestamp: seq2 },
        } as MessageEvent);
        await appendTranscriptEvent(projectRoot, {
          type: "message", version: 1, sessionId: "s1", requestId, uuid: `pa${i}`, parentUuid: `pu${i}`,
          seq: seq2++, role: "assistant", timestamp: seq2,
          message: { role: "assistant", content: [{ type: "text", text: `收到 ${i}。` }], api: "anthropic-messages", provider: "anthropic", model: "claude", usage, stopReason: "stop", timestamp: seq2 },
        } as MessageEvent);
        await appendTranscriptEvent(projectRoot, {
          type: "request_committed", version: 1, sessionId: "s1", requestId, seq: seq2++, timestamp: seq2,
        });
        pair += 1;
      }
      void pair;
    }

    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1", "book");
    const content = String((restored[0] as any).content);
    const lines = content.split("\n");

    expect(restored[0]).toMatchObject({ role: "system" });
    expect(content).toContain("历史状态摘要");
    expect(lines.some((line) => /工具结果 1$/.test(line))).toBe(false);
    expect(lines.some((line) => /工具结果 2$/.test(line))).toBe(false);
    expect(lines.some((line) => /工具结果 3$/.test(line))).toBe(true);
    expect(lines.some((line) => /工具结果 10$/.test(line))).toBe(true);
    // 其余近期历史逐字回放（12 轮闲聊 ×2 = 24 条）。
    expect(restored).toHaveLength(25);
    expect(JSON.stringify(restored)).toContain("闲聊 11");
  });

  it("恢复中断工具轮次时只保留历史摘要和后续自然输入", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 1,
      timestamp: 1,
      input: "tool",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 2,
      role: "user",
      timestamp: 2,
      message: { role: "user", content: "tool", timestamp: 2 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: "u1",
      seq: 3,
      role: "assistant",
      timestamp: 3,
      toolCallId: "tool-1",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "a.md" } }],
        api: "openai-completions",
        provider: "google",
        model: "gemini-pro-latest",
        usage,
        stopReason: "toolUse",
        timestamp: 3,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "t1",
      parentUuid: "a1",
      seq: 4,
      role: "toolResult",
      timestamp: 4,
      toolCallId: "tool-1",
      sourceToolAssistantUuid: "a1",
      message: {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "read",
        content: [{ type: "text", text: "资料" }],
        isError: false,
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a2",
      parentUuid: "t1",
      seq: 5,
      role: "assistant",
      timestamp: 5,
      message: {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "google",
        model: "gemini-pro-latest",
        usage,
        stopReason: "error",
        errorMessage: "400 status code",
        timestamp: 5,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 6,
      timestamp: 6,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      seq: 7,
      timestamp: 7,
      input: "继续",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      uuid: "u2",
      parentUuid: "a2",
      seq: 8,
      role: "user",
      timestamp: 8,
      message: { role: "user", content: "继续", timestamp: 8 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      seq: 9,
      timestamp: 9,
    });
    // 11 轮普通对话把中断工具轮推出逐字窗口，恢复只留摘要与后续自然输入。
    await seedPlainTurns(projectRoot, 10, 10, 11);

    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1");

    const body = JSON.stringify(restored);
    expect(restored[0]?.role).toBe("system");
    expect(body).toContain("历史状态摘要");
    expect(body).toContain("资料");
    expect(body).toContain("继续");
    expect(body).not.toContain("\"toolCall\"");
    expect(body).not.toContain("\"toolResult\"");
    expect(body).not.toContain(TOOL_RESULT_BRIDGE_TEXT);
  });

  it("移除最后 assistant message 的 trailing thinking block", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 1,
      timestamp: 1,
      input: "hi",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: null,
      seq: 2,
      role: "assistant",
      timestamp: 2,
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "回答" },
          { type: "thinking", thinking: "尾部", signature: "sig" },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage,
        stopReason: "stop",
        timestamp: 2,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 3,
      timestamp: 3,
    });

    const restored = await restoreAgentMessagesFromTranscript(projectRoot, "s1");

    expect((restored[0] as any).content).toEqual([{ type: "text", text: "回答" }]);
  });

  it("跨模型恢复时移除 provider-specific thinking，但保留正文", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "DeepSeek reasoning", thinkingSignature: "reasoning_content" },
          { type: "text", text: "可见回答" },
        ],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-pro",
        usage,
        stopReason: "stop",
        timestamp: 1,
      },
    ] as any;

    const adapted = adaptRestoredAgentMessagesForModel(messages, {
      api: "openai-completions",
      provider: "openai",
      id: "gemini-pro-latest",
    });

    expect((adapted[0] as any).content).toEqual([{ type: "text", text: "可见回答" }]);
  });

  it("同模型恢复时保留 thinking continuity", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "DeepSeek reasoning", thinkingSignature: "reasoning_content" },
          { type: "text", text: "可见回答" },
        ],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-pro",
        usage,
        stopReason: "stop",
        timestamp: 1,
      },
    ] as any;

    const adapted = adaptRestoredAgentMessagesForModel(messages, {
      api: "openai-completions",
      provider: "openai",
      id: "deepseek-v4-pro",
    });

    expect((adapted[0] as any).content).toEqual(messages[0].content);
  });

  it("同模型恢复时也把历史工具回合折叠成 system 状态摘要", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Need a file", thinkingSignature: "reasoning_content" },
          { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "story.md" } },
        ],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-pro",
        usage,
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "read",
        content: [{ type: "text", text: "资料" }],
        isError: false,
        timestamp: 2,
      },
    ] as any;

    const adapted = adaptRestoredAgentMessagesForModel(messages, {
      api: "openai-completions",
      provider: "openai",
      id: "deepseek-v4-pro",
    });

    const body = JSON.stringify(adapted);
    expect(adapted).toEqual([
      expect.objectContaining({
        role: "system",
        content: expect.stringContaining("[Historical tool results]"),
      }),
    ]);
    expect(body).toContain("read");
    expect(body).toContain("tool-1");
    expect(body).toContain("资料");
    expect(body).not.toContain("reasoning_content");
    expect(body).not.toContain("\"toolCall\"");
    expect(body).not.toContain("\"toolResult\"");
  });

  it("does not add synthetic toolResult bridge when target model does not require it", () => {
    const messages = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: {} }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage,
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "read",
        content: [{ type: "text", text: "result" }],
        isError: false,
        timestamp: 2,
      },
    ] as any[];

    const adapted = adaptRestoredAgentMessagesForModel(messages, {
      api: "anthropic-messages",
      provider: "anthropic",
      id: "claude",
    });

    expect(JSON.stringify(adapted)).not.toContain(TOOL_RESULT_BRIDGE_TEXT);
  });

  it("does not add synthetic toolResult bridge after folding historical tool results", () => {
    const messages = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: {} }],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-pro",
        usage,
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "read",
        content: [{ type: "text", text: "result" }],
        isError: false,
        timestamp: 2,
      },
    ] as any[];

    const adapted = adaptRestoredAgentMessagesForModel(messages, {
      api: "openai-completions",
      provider: "openai",
      id: "deepseek-v4-pro",
      compat: { requiresAssistantAfterToolResult: true },
    });

    const body = JSON.stringify(adapted);
    expect(body).toContain("[Historical tool results]");
    expect(body).toContain("result");
    expect(body).not.toContain(TOOL_RESULT_BRIDGE_TEXT);
    expect(body).not.toContain("\"toolResult\"");
  });

  it("跨模型恢复时把原生工具回合降级为 system 历史摘要", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "story.md" } },
        ],
        api: "openai-completions",
        provider: "openai",
        model: "gemini-pro-latest",
        usage,
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "read",
        content: [{ type: "text", text: "资料" }],
        isError: false,
        timestamp: 2,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "I have processed the tool results." }],
        api: "openai-completions",
        provider: "skoob",
        model: "synthetic-tool-result-bridge",
        usage,
        stopReason: "stop",
        timestamp: 3,
      },
    ] as any;

    const adapted = adaptRestoredAgentMessagesForModel(messages, {
      api: "openai-completions",
      provider: "openai",
      id: "deepseek-v4-pro",
    });

    const body = JSON.stringify(adapted);
    expect(body).not.toContain("\"toolCall\"");
    expect(body).not.toContain("\"toolResult\"");
    expect(adapted).toEqual([
      expect.objectContaining({
        role: "system",
        content: expect.stringContaining("[Historical tool results]"),
      }),
    ]);
    expect(body).toContain("read");
    expect(body).toContain("tool-1");
    expect(body).toContain("资料");
    expect(body).not.toContain("I have processed the tool results.");
  });

  it("native Google 同协议恢复时也不把历史工具回合回灌给模型", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan", thinkingSignature: "google-signature" },
          { type: "toolCall", id: "tool-1", name: "ls", arguments: { subdir: "story/roles" } },
        ],
        api: "google-generative-ai",
        provider: "google",
        model: "gemini-pro-latest",
        usage,
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "ls",
        content: [{ type: "text", text: "主要角色/\n次要角色/" }],
        isError: false,
        timestamp: 2,
      },
    ] as any;

    const adapted = adaptRestoredAgentMessagesForModel(messages, {
      api: "google-generative-ai",
      provider: "google",
      id: "gemini-pro-latest",
    });

    const body = JSON.stringify(adapted);
    expect(adapted).toEqual([
      expect.objectContaining({
        role: "system",
        content: expect.stringContaining("[Historical tool results]"),
      }),
    ]);
    expect(body).toContain("ls");
    expect(body).toContain("主要角色");
    expect(body).not.toContain("google-signature");
    expect(body).not.toContain("\"toolCall\"");
    expect(body).not.toContain("\"toolResult\"");
  });

  it("切到 native Google 时把旧 OpenAI-compatible Gemini 工具回合文本化", () => {
    const messages = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "tool-1", name: "ls", arguments: { subdir: "story/roles" } }],
        api: "openai-completions",
        provider: "openai",
        model: "gemini-pro-latest",
        usage,
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "ls",
        content: [{ type: "text", text: "主要角色/" }],
        isError: false,
        timestamp: 2,
      },
    ] as any;

    const adapted = adaptRestoredAgentMessagesForModel(messages, {
      api: "google-generative-ai",
      provider: "google",
      id: "gemini-pro-latest",
    });

    const body = JSON.stringify(adapted);
    expect(body).not.toContain("\"toolCall\"");
    expect(adapted.some((message: any) => message.role === "toolResult")).toBe(false);
    expect(adapted).toEqual([
      expect.objectContaining({
        role: "system",
        content: expect.stringContaining("[Historical tool results]"),
      }),
    ]);
    expect(body).toContain("ls");
    expect(body).toContain("主要角色");
  });

  it("切到 native Google 时丢弃 DeepSeek reasoning_content 并文本化工具结果", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "deepseek reasoning", thinkingSignature: "reasoning_content" },
          { type: "text", text: "先看角色。" },
          { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "story/roles/林默.md" } },
        ],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-pro",
        usage,
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "read",
        content: [{ type: "text", text: "林默资料" }],
        isError: false,
        timestamp: 2,
      },
    ] as any;

    const adapted = adaptRestoredAgentMessagesForModel(messages, {
      api: "google-generative-ai",
      provider: "google",
      id: "gemini-pro-latest",
    });

    const body = JSON.stringify(adapted);
    expect(body).not.toContain("reasoning_content");
    expect(body).not.toContain("deepseek reasoning");
    expect(body).not.toContain("\"toolCall\"");
    expect(body).toContain("先看角色。");
    expect(body).toContain("[Historical tool results]");
    expect(body).toContain("林默资料");
  });

  it("给恢复的历史消息追加边界，避免旧工具结果被当成当前轮动作", () => {
    const messages = [
      { role: "user", content: "写下一章", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "tool-1", name: "sub_agent", arguments: { agent: "writer" } }],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-pro",
        usage,
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "sub_agent",
        content: [{ type: "text", text: "Chapter written." }],
        isError: false,
        timestamp: 3,
      },
    ] as any;

    const bounded = appendRestoredHistoryBoundary(messages, "zh");

    expect(bounded).toHaveLength(4);
    expect(bounded[3]).toMatchObject({
      role: "system",
      content: expect.stringContaining("以上是已经完成并提交的历史上下文"),
    });
    expect(JSON.stringify(bounded[3])).toContain("优先遵循用户接下来输入的最新指令");
  });

  it("派生 BookSession 时跳过没有正文的 assistant tool-use message", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "session_created",
      version: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: 1,
      bookId: null,
      title: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 2,
      timestamp: 2,
      input: "你好",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 3,
      role: "user",
      timestamp: 3,
      message: { role: "user", content: "你好", timestamp: 3 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: "u1",
      seq: 4,
      role: "assistant",
      timestamp: 4,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "内部推理" },
          { type: "toolCall", id: "read-1", name: "read", arguments: { path: "books/a.md" } },
        ],
        api: "openai-completions",
        provider: "google",
        model: "gemini-pro-latest",
        usage,
        stopReason: "toolUse",
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 5,
      timestamp: 5,
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s1");

    expect(session?.messages).toEqual([expect.objectContaining({ role: "user", content: "你好", timestamp: 3 })]);
  });

  it("从 transcript 派生 BookSession UI 视图", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "session_created",
      version: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: 1,
      bookId: "book-a",
      title: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 2,
      timestamp: 2,
      input: "第一条问题",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 3,
      role: "user",
      timestamp: 3,
      message: { role: "user", content: "第一条问题", timestamp: 3 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: "u1",
      seq: 4,
      role: "assistant",
      timestamp: 4,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "思考" },
          { type: "text", text: "回答" },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage,
        stopReason: "stop",
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 5,
      timestamp: 5,
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s1");

    expect(session).toMatchObject({
      sessionId: "s1",
      bookId: "book-a",
      title: "第一条问题",
      messages: [
        { role: "user", content: "第一条问题" },
        { role: "assistant", content: "回答", thinking: "思考" },
      ],
    });
  });

  it("从 transcript 派生 BookSession UI 工具执行记录", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "session_created",
      version: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: 1,
      bookId: "book-a",
      title: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 2,
      timestamp: 2,
      input: "查看角色目录",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 3,
      role: "user",
      timestamp: 3,
      message: { role: "user", content: "查看角色目录", timestamp: 3 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: "u1",
      seq: 4,
      role: "assistant",
      timestamp: 4,
      toolCallId: "ls-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先列目录" },
          { type: "toolCall", id: "ls-1", name: "ls", arguments: { bookId: "book-a", subdir: "story/roles" } },
        ],
        api: "google-generative-ai",
        provider: "google",
        model: "gemini-pro-latest",
        usage,
        stopReason: "toolUse",
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "t1",
      parentUuid: "a1",
      seq: 5,
      role: "toolResult",
      timestamp: 5,
      toolCallId: "ls-1",
      sourceToolAssistantUuid: "a1",
      message: {
        role: "toolResult",
        toolCallId: "ls-1",
        toolName: "ls",
        content: [{ type: "text", text: "主要角色/\n次要角色/" }],
        details: { path: "books/book-a/story/roles" },
        isError: false,
        timestamp: 5,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a2",
      parentUuid: "t1",
      seq: 6,
      role: "assistant",
      timestamp: 6,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "角色目录已查看。" }],
        api: "google-generative-ai",
        provider: "google",
        model: "gemini-pro-latest",
        usage,
        stopReason: "stop",
        timestamp: 6,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 7,
      timestamp: 7,
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s1");

    expect(session?.messages).toMatchObject([
      { role: "user", content: "查看角色目录" },
      {
        role: "assistant",
        content: "角色目录已查看。",
        thinking: "先列目录",
        toolExecutions: [{
          id: "ls-1",
          tool: "ls",
          label: "列目录",
          status: "completed",
          args: { bookId: "book-a", subdir: "story/roles" },
          result: "主要角色/\n次要角色/",
          details: { path: "books/book-a/story/roles" },
          startedAt: 4,
          completedAt: 5,
        }],
      },
    ]);
  });

  it("keeps UI message order by transcript seq instead of message timestamp", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "session_created",
      version: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: 1,
      bookId: "book-a",
      title: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 2,
      timestamp: 2,
      input: "先问",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 3,
      role: "user",
      timestamp: 100,
      message: { role: "user", content: "先问", timestamp: 100 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: "u1",
      seq: 4,
      role: "assistant",
      timestamp: 50,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "后答" }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage,
        stopReason: "stop",
        timestamp: 50,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 5,
      timestamp: 5,
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s1");

    expect(session?.messages.map((message) => message.content)).toEqual(["先问", "后答"]);
  });

  it("does not carry pending tool executions or thinking across request boundaries", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "session_created",
      version: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: 1,
      bookId: "book-a",
      title: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 2,
      timestamp: 2,
      input: "列目录",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 3,
      role: "user",
      timestamp: 3,
      message: { role: "user", content: "列目录", timestamp: 3 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: "u1",
      seq: 4,
      role: "assistant",
      timestamp: 4,
      toolCallId: "ls-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "第一轮工具前思考" },
          { type: "toolCall", id: "ls-1", name: "ls", arguments: { subdir: "story" } },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage,
        stopReason: "toolUse",
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "t1",
      parentUuid: "a1",
      seq: 5,
      role: "toolResult",
      timestamp: 5,
      toolCallId: "ls-1",
      sourceToolAssistantUuid: "a1",
      message: {
        role: "toolResult",
        toolCallId: "ls-1",
        toolName: "ls",
        content: [{ type: "text", text: "roles/" }],
        isError: false,
        timestamp: 5,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 6,
      timestamp: 6,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      seq: 7,
      timestamp: 7,
      input: "继续",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      uuid: "u2",
      parentUuid: null,
      seq: 8,
      role: "user",
      timestamp: 8,
      message: { role: "user", content: "继续", timestamp: 8 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      uuid: "a2",
      parentUuid: "u2",
      seq: 9,
      role: "assistant",
      timestamp: 9,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "第二轮回答" }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage,
        stopReason: "stop",
        timestamp: 9,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      seq: 10,
      timestamp: 10,
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s1");
    const secondAssistant = session?.messages.find((message) => message.content === "第二轮回答");

    expect(secondAssistant).toMatchObject({ role: "assistant", content: "第二轮回答" });
    expect(secondAssistant).not.toHaveProperty("thinking");
    expect(secondAssistant).not.toHaveProperty("toolExecutions");
  });

  it("does not resolve tool results with tool calls from a previous request", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "session_created",
      version: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: 1,
      bookId: "book-a",
      title: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 2,
      timestamp: 2,
      input: "第一轮",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: null,
      seq: 3,
      role: "assistant",
      timestamp: 3,
      toolCallId: "shared-tool",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "shared-tool", name: "ls", arguments: { subdir: "story/roles" } },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage,
        stopReason: "toolUse",
        timestamp: 3,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 4,
      timestamp: 4,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      seq: 5,
      timestamp: 5,
      input: "第二轮",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      uuid: "u2",
      parentUuid: null,
      seq: 6,
      role: "user",
      timestamp: 6,
      message: { role: "user", content: "第二轮", timestamp: 6 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      uuid: "t2",
      parentUuid: "u2",
      seq: 7,
      role: "toolResult",
      timestamp: 7,
      toolCallId: "shared-tool",
      message: {
        role: "toolResult",
        toolCallId: "shared-tool",
        toolName: "ls",
        content: [{ type: "text", text: "chapters/" }],
        isError: false,
        timestamp: 7,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      uuid: "a2",
      parentUuid: "t2",
      seq: 8,
      role: "assistant",
      timestamp: 8,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "第二轮回答" }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage,
        stopReason: "stop",
        timestamp: 8,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r2",
      seq: 9,
      timestamp: 9,
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s1");
    const secondAssistant = session?.messages.find((message) => message.content === "第二轮回答");

    expect(secondAssistant?.toolExecutions).toEqual([
      expect.objectContaining({
        id: "shared-tool",
        tool: "ls",
        result: "chapters/",
        startedAt: 7,
        completedAt: 7,
      }),
    ]);
    expect(secondAssistant?.toolExecutions?.[0]).not.toHaveProperty("args");
  });

  it("restores a terminal proposed-action card onto the previous assistant message", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "session_created",
      version: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: 1,
      bookId: null,
      sessionKind: "play",
      playMode: "open",
      title: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      sessionKind: "play",
      seq: 2,
      timestamp: 2,
      input: "开一个开放世界",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: null,
      seq: 3,
      role: "assistant",
      timestamp: 3,
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "现在生成启动确认卡。" },
          {
            type: "toolCall",
            id: "proposal-1",
            name: "propose_action",
            arguments: {
              action: "play_start",
              instruction: "启动旧影院",
              title: "确认启动",
            },
          },
        ],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-flash",
        usage,
        stopReason: "toolUse",
        timestamp: 3,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "t1",
      parentUuid: "a1",
      seq: 4,
      role: "toolResult",
      timestamp: 4,
      toolCallId: "proposal-1",
      message: {
        role: "toolResult",
        toolCallId: "proposal-1",
        toolName: "propose_action",
        content: [{ type: "text", text: "确认启动" }],
        details: {
          kind: "proposed_action",
          action: "play_start",
          targetSessionKind: "play",
          sameSession: true,
          instruction: "启动旧影院",
          title: "确认启动",
        },
        isError: false,
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a2",
      parentUuid: "t1",
      seq: 5,
      role: "assistant",
      timestamp: 5,
      message: {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-flash",
        usage,
        stopReason: "stop",
        timestamp: 5,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 6,
      timestamp: 6,
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s1");
    const assistant = session?.messages.find((message) => message.content === "现在生成启动确认卡。");

    expect(assistant?.toolExecutions).toEqual([
      expect.objectContaining({
        id: "proposal-1",
        tool: "propose_action",
        details: expect.objectContaining({
          kind: "proposed_action",
          action: "play_start",
          targetSessionKind: "play",
          instruction: "启动旧影院",
        }),
      }),
    ]);
  });

  it("restores a direct terminal tool call as a standalone assistant card", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "session_created",
      version: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: 1,
      bookId: "book-a",
      sessionKind: "book",
      title: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      sessionKind: "book",
      seq: 2,
      timestamp: 2,
      input: "跑一篇短篇",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 3,
      role: "user",
      timestamp: 3,
      message: { role: "user", content: "跑一篇短篇", timestamp: 3 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: "u1",
      seq: 4,
      role: "assistant",
      timestamp: 4,
      toolCallId: "tool-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "准备跑短篇" },
          {
            type: "toolCall",
            id: "tool-1",
            name: "short_fiction_run",
            arguments: {},
          },
        ],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-flash",
        usage,
        stopReason: "toolUse",
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "t1",
      parentUuid: "a1",
      seq: 5,
      role: "toolResult",
      timestamp: 5,
      toolCallId: "tool-1",
      sourceToolAssistantUuid: "a1",
      message: {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "short_fiction_run",
        content: [{ type: "text", text: "Short fiction complete." }],
        details: { completed: true },
        isError: false,
        timestamp: 5,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a2",
      parentUuid: "t1",
      seq: 6,
      role: "assistant",
      timestamp: 6,
      message: {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-flash",
        usage,
        stopReason: "stop",
        timestamp: 6,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 7,
      timestamp: 7,
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s1");

    expect(session?.messages).toEqual([
      expect.objectContaining({ role: "user", content: "跑一篇短篇" }),
      expect.objectContaining({
        role: "assistant",
        content: "",
        thinking: "准备跑短篇",
        toolExecutions: [expect.objectContaining({
          id: "tool-1",
          tool: "short_fiction_run",
          label: "短篇生产",
          args: {},
          details: { completed: true },
          status: "completed",
        })],
      }),
    ]);
  });

  it("restores play tool turns as tool-only messages instead of duplicating scene text", async () => {
    await appendTranscriptEvent(projectRoot, {
      type: "session_created",
      version: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: 1,
      bookId: null,
      sessionKind: "play",
      playMode: "open",
      title: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await appendTranscriptEvent(projectRoot, {
      type: "request_started",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      sessionKind: "play",
      seq: 2,
      timestamp: 2,
      input: "检查维修盖",
    });
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "u1",
      parentUuid: null,
      seq: 3,
      role: "user",
      timestamp: 3,
      message: { role: "user", content: "检查维修盖", timestamp: 3 },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a1",
      parentUuid: "u1",
      seq: 4,
      role: "assistant",
      timestamp: 4,
      toolCallId: "tool-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "调用 play_step", signature: "sig" },
          { type: "toolCall", id: "tool-1", name: "play_step", arguments: { input: "检查维修盖" } },
        ],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-flash",
        usage,
        stopReason: "toolUse",
        timestamp: 4,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "t1",
      parentUuid: "a1",
      seq: 5,
      role: "toolResult",
      timestamp: 5,
      toolCallId: "tool-1",
      sourceToolAssistantUuid: "a1",
      message: {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "play_step",
        content: [{ type: "text", text: "Play advanced.\n工具生成的权威场景。" }],
        details: {
          kind: "play_turn_advanced",
          sceneText: "工具生成的权威场景。",
          suggestedActions: ["继续检查"],
        },
        isError: false,
        timestamp: 5,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "message",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      uuid: "a2",
      parentUuid: "t1",
      seq: 6,
      role: "assistant",
      timestamp: 6,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "模型复述的重复场景。" }],
        api: "openai-completions",
        provider: "openai",
        model: "deepseek-v4-flash",
        usage,
        stopReason: "stop",
        timestamp: 6,
      },
    } as MessageEvent);
    await appendTranscriptEvent(projectRoot, {
      type: "request_committed",
      version: 1,
      sessionId: "s1",
      requestId: "r1",
      seq: 7,
      timestamp: 7,
    });

    const session = await deriveBookSessionFromTranscript(projectRoot, "s1");
    const assistant = session?.messages.find((message) => message.toolExecutions?.some((exec) => exec.tool === "play_step"));

    expect(assistant).toMatchObject({
      role: "assistant",
      content: "",
      thinking: expect.stringContaining("模型复述的重复场景。"),
      toolExecutions: [
        expect.objectContaining({
          tool: "play_step",
          details: expect.objectContaining({ kind: "play_turn_advanced" }),
        }),
      ],
    });
    expect(session?.messages.some((message) => message.content === "模型复述的重复场景。")).toBe(false);
  });
});
