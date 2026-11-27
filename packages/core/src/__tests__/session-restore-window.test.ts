import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { MessageEvent } from "../interaction/session-transcript-schema.js";
import { adaptRestoredAgentMessagesForModel, selectVerbatimWindow, verbatimAgentMessage } from "../interaction/session-transcript-restore.js";

function event(seq: number, role: MessageEvent["role"], message: unknown, requestId = "r1"): MessageEvent {
  return {
    type: "message",
    version: 1,
    sessionId: "s1",
    requestId,
    uuid: `u-${seq}`,
    parentUuid: null,
    seq,
    timestamp: seq,
    role,
    message,
  } as unknown as MessageEvent;
}

const userEvent = (seq: number, text: string) => event(seq, "user", { role: "user", content: text });
const textEvent = (seq: number, text: string) => event(seq, "assistant", { role: "assistant", content: [{ type: "text", text }] });
const toolCallEvent = (seq: number, callId: string) => event(seq, "assistant", {
  role: "assistant",
  content: [
    { type: "thinking", thinking: "internal" },
    { type: "toolCall", id: callId, name: "read", arguments: { path: "story/book_rules.md" } },
  ],
});
const toolResultEvent = (seq: number, callId: string, text: string) => event(seq, "toolResult", {
  role: "toolResult",
  toolCallId: callId,
  toolName: "read",
  content: [{ type: "text", text }],
});

describe("selectVerbatimWindow（恢复保真窗口）", () => {
  it("条数上限：只留最近 24 条，其余进 older", () => {
    const events = Array.from({ length: 30 }, (_, i) => textEvent(i + 1, `m${i + 1}`));
    const { older, window } = selectVerbatimWindow(events);
    expect(window).toHaveLength(24);
    expect(older).toHaveLength(6);
    expect(window[0]).toBe(events[6]);
    expect(window.at(-1)).toBe(events.at(-1));
  });

  it("字符预算：大消息会压缩窗口条数", () => {
    const big = "x".repeat(30_000);
    const events = Array.from({ length: 10 }, (_, i) => textEvent(i + 1, big));
    const { window } = selectVerbatimWindow(events);
    // 60k 预算 / 每条约 30k JSON → 最多 2 条
    expect(window.length).toBeLessThanOrEqual(2);
    expect(window.at(-1)).toBe(events.at(-1));
  });

  it("窗口起点不落在 toolResult 上：向前扩把配对的 toolCall 圈进来", () => {
    const events = [
      userEvent(1, "task"),
      ...Array.from({ length: 23 }, (_, i) => textEvent(i + 2, `filler-${i}`)),
      toolCallEvent(26, "call-1"),
      toolResultEvent(27, "call-1", "file body"),
    ];
    const { older, window } = selectVerbatimWindow(events);
    expect(window[0]?.role).not.toBe("toolResult");
    // 起点向前扩到了 toolCall 所在的 assistant 消息
    expect(window.some((e) => e.seq === 26)).toBe(true);
    expect(older.at(-1)?.seq).toBeLessThan(window[0]!.seq);
  });
});

describe("verbatimAgentMessage（恢复保真消息）", () => {
  it("assistant 保留 toolCall 块、剔除 thinking", () => {
    const message = verbatimAgentMessage(toolCallEvent(1, "call-1"));
    expect(message).not.toBeNull();
    const content = (message as { content: Array<Record<string, unknown>> }).content;
    expect(content.some((block) => block.type === "toolCall" && block.id === "call-1")).toBe(true);
    expect(content.some((block) => block.type === "thinking")).toBe(false);
  });

  it("toolResult 超 4k 截断并打标记", () => {
    const message = verbatimAgentMessage(toolResultEvent(1, "call-1", "y".repeat(9_000))) as {
      content: Array<{ type: string; text: string }>;
    };
    const text = message.content.map((block) => block.text).join("");
    expect(text.length).toBeLessThan(9_000);
    expect(text).toContain("已截断");
    expect(text.startsWith("yyyy")).toBe(true);
  });

  it("短 toolResult 原样保留", () => {
    const message = verbatimAgentMessage(toolResultEvent(1, "call-1", "short body")) as {
      content: Array<{ type: string; text: string }>;
    };
    expect(message.content[0]?.text).toBe("short body");
  });

  it("user 消息转纯文本", () => {
    const message = verbatimAgentMessage(userEvent(1, "hello")) as AgentMessage;
    expect(message.role).toBe("user");
    expect(message.content).toBe("hello");
  });
});

describe("恢复预算按截断后大小计", () => {
  it("单条超大工具结果（恢复时截到 4k）不会提前吃光 60k 窗口预算", () => {
    const events = [
      toolCallEvent(1, "call-big"),
      toolResultEvent(2, "call-big", "z".repeat(200_000)),
      ...Array.from({ length: 10 }, (_, i) => textEvent(i + 3, `recent-${i}`)),
    ];
    const { older, window } = selectVerbatimWindow(events);
    expect(older).toHaveLength(0);
    expect(window).toHaveLength(events.length);
  });
});

describe("压平的历史工具调用保留参数摘要", () => {
  it("toolCall 参数（写了什么/查了什么）随工具结果一起保留，长值截断", () => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "write_truth_file", arguments: { path: "story/current_state.md", content: "主角断臂。".repeat(100) } }], api: "x", provider: "x", model: "x", timestamp: 1 },
      { role: "toolResult", toolCallId: "c1", toolName: "write_truth_file", content: [{ type: "text", text: "ok" }], timestamp: 2 },
      { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "story/book_rules.md" } }], api: "x", provider: "x", model: "x", timestamp: 3 },
    ] as unknown as AgentMessage[];
    const adapted = adaptRestoredAgentMessagesForModel(messages, { api: "openai-completions", provider: "deepseek", id: "deepseek-chat" } as never);
    const text = adapted.map((message) => String((message as { content?: unknown }).content)).join("\n");
    expect(text).toContain("write_truth_file (c1) args=");
    expect(text).toContain("story/current_state.md");
    expect(text).toContain("chars)");
    // 没有结果的调用只留调用摘要，不恢复成原生 toolCall
    expect(text).toContain("read (c2) args=");
    expect(adapted.some((message) => Array.isArray((message as { content?: unknown }).content)
      && ((message as { content: Array<{ type?: string }> }).content).some((block) => block.type === "toolCall"))).toBe(false);
  });
});

