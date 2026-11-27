import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createGeneralContextTransform, type GeneralContextCompaction, type GeneralContextSummaryRequest } from "../agent/interaction/general-context.js";

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });
const assistant = (id: string): AgentMessage => ({
  role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: {} }],
  model: "fixture", provider: "fixture", api: "openai-completions", timestamp: 2, stopReason: "toolUse",
  usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
});
const result = (id: string, text: string): AgentMessage => ({ role: "toolResult", toolCallId: id, toolName: "read",
  content: [{ type: "text", text }], isError: false, timestamp: 3 });
const budget = { systemPrompt: "Research only; preserve current author constraints.", contextWindowTokens: 16000, reservedOutputTokens: 1024 };
const hash = (messages: AgentMessage[]) => createHash("sha256").update(JSON.stringify(messages, (_key, value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)).digest("hex");
const compiler = () => vi.fn(async (_request: GeneralContextSummaryRequest) => "有效作者约束：只读核对，不改稿。证据已保存，待继续核对。");

it("rebuilds legacy summaries from original user messages before removing their verbatim projection", async () => {
  const messages = [user("有效作者约束：只读核对，不改稿。" + "旧材料内容。".repeat(7000)), user("继续")];
  const initial: GeneralContextCompaction = { version: 1, firstKept: 1, originalMessageCount: 2,
    prefixSha256: hash(messages.slice(0, 1)), summary: "旧摘要未包含作者限制，因为旧系统另行携带用户原文。" };
  const summarize = compiler(); const commit = vi.fn();
  const context = createGeneralContextTransform({ initial, summarize, commit });
  const original = structuredClone(messages);
  const projected = await context.project(messages, budget);
  expect(context.getState()?.version).toBe(2);
  expect(summarize.mock.calls[0]![0].previousSummary).toBeUndefined();
  expect(JSON.stringify(summarize.mock.calls)).toContain("只读核对，不改稿");
  expect(JSON.stringify(projected)).toContain("只读核对，不改稿");
  expect(projected.at(-1)).toBe(messages.at(-1));
  expect(messages).toEqual(original);
  expect(commit).toHaveBeenCalledOnce();
});

it("compacts completed tool groups inside a single user turn while retaining its request and active pair", async () => {
  const messages: AgentMessage[] = [user("核对全部资料，只读，不改稿。")];
  for (let i = 0; i < 9; i++) messages.push(assistant(`old-${i}`), result(`old-${i}`, "历史资料。".repeat(1200)));
  messages.push(assistant("active"), result("active", "当前证据"));
  const original = structuredClone(messages); const summarize = compiler();
  const context = createGeneralContextTransform({ summarize, commit: async () => {} });
  const projected = await context.project(messages, budget);
  expect(projected).toContain(messages[0]);
  expect(projected.slice(-2)).toEqual(messages.slice(-2));
  expect(projected.filter(message => message.role === "toolResult")).toHaveLength(1);
  expect(context.getState()?.firstKept).toBe(messages.length - 2);
  expect(summarize.mock.calls.length).toBeGreaterThan(1);
  expect(messages).toEqual(original);
});

it("processes every fragment of an oversized old message without truncating the saved source", async () => {
  const old = user("SOURCE-BEGIN:" + "旧资料的事实及伏笔。".repeat(7000) + ":SOURCE-END");
  const messages = [old, user("继续")]; const original = structuredClone(messages);
  const summarize = compiler(); const context = createGeneralContextTransform({ summarize, commit: async () => {} });
  const projected = await context.project(messages, budget);
  expect(summarize.mock.calls.length).toBeGreaterThan(1);
  const fragments = summarize.mock.calls.flatMap(([request]) => request.messages)
    .map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
  const serialized = fragments.map(fragment => fragment.slice(fragment.indexOf("\n") + 1)).join("");
  expect(serialized).toBe(JSON.stringify(old));
  expect(projected.at(-1)).toBe(messages.at(-1));
  expect(messages).toEqual(original);
});

it("keeps the legacy checkpoint intact when any summary batch fails", async () => {
  const messages = [user("旧资料。".repeat(14000)), user("继续")];
  const initial: GeneralContextCompaction = { version: 1, firstKept: 1, originalMessageCount: 2,
    prefixSha256: hash(messages.slice(0, 1)), summary: "legacy" };
  const summarize = compiler(); summarize.mockResolvedValueOnce("第一批摘要").mockRejectedValueOnce(new Error("provider unavailable"));
  const commit = vi.fn(); const context = createGeneralContextTransform({ initial, summarize, commit });
  expect((await context.project(messages, budget)).at(-1)).toBe(messages.at(-1));
  expect(context.getState()).toEqual(initial); expect(commit).not.toHaveBeenCalled();
});

it("carries the prior user constraints into the next turn after compacting tools within that user turn", async () => {
  const messages: AgentMessage[] = [user("AUTHOR-CONSTRAINT:只读，不改稿。")];
  for (let i = 0; i < 8; i++) messages.push(assistant(`past-${i}`), result(`past-${i}`, "历史资料。".repeat(1300)));
  messages.push(assistant("latest"), result("latest", "当前证据"));
  const summarize = vi.fn(async (request: GeneralContextSummaryRequest) =>
    (JSON.stringify(request.messages).includes("AUTHOR-CONSTRAINT") || request.previousSummary?.includes("AUTHOR-CONSTRAINT"))
      ? "AUTHOR-CONSTRAINT:只读，不改稿。" : "只有资料，没有作者约束");
  const context = createGeneralContextTransform({ summarize, commit: async () => {} });
  await context.project(messages, budget);
  const projected = await context.project([...messages, user("继续")], budget);
  expect(JSON.stringify(projected)).toContain("AUTHOR-CONSTRAINT:只读，不改稿。");
});

it("resplits original JSON text without wrapping it again when an accumulated summary grows", async () => {
  const old = user("x".repeat(116000)); const messages = [old, user("继续")];
  const summarize = vi.fn(async (_request: GeneralContextSummaryRequest) => "摘要".repeat(450));
  const context = createGeneralContextTransform({ summarize, commit: async () => {} });
  await context.project(messages, budget);
  const fragments = summarize.mock.calls.flatMap(([request]) => request.messages)
    .map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
  expect(fragments.map(fragment => fragment.slice(fragment.indexOf("\n") + 1)).join("")).toBe(JSON.stringify(old));
  expect(messages[0]).toBe(old);
});
