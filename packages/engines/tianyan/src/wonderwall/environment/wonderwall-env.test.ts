import { describe, expect, it, vi } from "vitest";
import { WonderwallEnv } from "./wonderwall-env.js";
import { AgentGraph } from "../agent/agent-graph.js";
import type { SocialAgent } from "../agent/social-agent.js";
import { Channel } from "../platform/channel.js";
import { LLMAction, ManualAction } from "./env-action.js";

function environment(concurrency = 1) {
  const tickClock = vi.fn();
  const env = new WonderwallEnv(new AgentGraph(), {
    channel: new Channel(), running: async () => {}, tickClock,
  }, undefined, concurrency);
  return { env, tickClock };
}

describe("simulation round isolation", () => {
  it("does not carry a previous round action into a skipped turn", async () => {
    const { env } = environment();
    const agent = {
      lastAction: { toolName: "create_post", args: { content: "previous round" } },
      performActionByData: vi.fn(async () => ({ success: true })),
    } as unknown as SocialAgent;
    await env.step(new Map([[agent, new ManualAction("do_nothing")]]));
    expect(agent.lastAction?.toolName).not.toBe("create_post");
    expect(env.roundNum).toBe(1);
  });

  // 线上 9-23：大纲前仿真因单个智能体返回坏 JSON / 429 整步失败 16 次，每次都作废已跑轮次。
  it("keeps the round going when one agent's decision fails for a transient reason", async () => {
    const { env, tickClock } = environment();
    const failed = { agentId: 1, lastAction: null, performActionByLLM: vi.fn(async () => { throw new Error("仿真动作解析失败: 未知仿真动作: (empty)"); }) } as unknown as SocialAgent;
    const ok1 = { agentId: 2, lastAction: null, performActionByLLM: vi.fn(async () => []) } as unknown as SocialAgent;
    const ok2 = { agentId: 3, lastAction: null, performActionByLLM: vi.fn(async () => []) } as unknown as SocialAgent;
    await env.step(new Map([[failed, new LLMAction()], [ok1, new LLMAction()], [ok2, new LLMAction()]]));
    expect(ok1.performActionByLLM).toHaveBeenCalled();
    expect(ok2.performActionByLLM).toHaveBeenCalled();
    expect(failed.lastAction).toBeNull();
    expect(tickClock).toHaveBeenCalledTimes(1);
    expect(env.roundNum).toBe(1);
  });

  it("stops queued model calls on account errors and does not advance its clock", async () => {
    const { env, tickClock } = environment();
    const failed = { agentId: 1, lastAction: null, performActionByLLM: vi.fn(async () => { throw new Error('403: {"message":"insufficient balance"}'); }) } as unknown as SocialAgent;
    const queued = { agentId: 2, lastAction: null, performActionByLLM: vi.fn(async () => []) } as unknown as SocialAgent;
    await expect(env.step(new Map([[failed, new LLMAction()], [queued, new LLMAction()]]))).rejects.toThrow("insufficient balance");
    expect(queued.performActionByLLM).not.toHaveBeenCalled();
    expect(tickClock).not.toHaveBeenCalled();
    expect(env.roundNum).toBe(0);
  });

  // 质量底线：过半失败是整体故障，不能默默产出一场空仿真。
  it("fails the round when most agents could not decide", async () => {
    const { env, tickClock } = environment();
    const bad = (id: number) => ({ agentId: id, lastAction: null, performActionByLLM: vi.fn(async () => { throw new Error("Request timed out."); }) }) as unknown as SocialAgent;
    const ok = { agentId: 9, lastAction: null, performActionByLLM: vi.fn(async () => []) } as unknown as SocialAgent;
    await expect(env.step(new Map([[bad(1), new LLMAction()], [bad(2), new LLMAction()], [ok, new LLMAction()]]))).rejects.toThrow("2/3");
    expect(tickClock).not.toHaveBeenCalled();
    expect(env.roundNum).toBe(0);
  });

  it("does not start actions when the parent has already cancelled", async () => {
    const { env } = environment();
    const controller = new AbortController();
    controller.abort();
    const agent = { lastAction: null, performActionByLLM: vi.fn(async () => []) } as unknown as SocialAgent;
    await expect(env.step(new Map([[agent, new LLMAction()]]), controller.signal)).rejects.toThrow();
    expect(agent.performActionByLLM).not.toHaveBeenCalled();
  });
});
