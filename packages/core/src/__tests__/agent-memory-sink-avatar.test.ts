/**
 * 个人智能体（用户化身）进收口器（2026-10-01 口径：和书中角色同等待遇，代表用户本人）。
 * 见 docs/plans/2026-10-01-personal-agent-and-co-creation.md 第五节验收 3、4。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { syncUserFromSub2api, upsertUserAvatar, readUserAvatar, setUserAssistantProfileExtraKey } from "../db/user-store.js";
import { UserMemory } from "../agent-memory/user-memory.js";
import { recordSimulationMemory, readWorldConsensus } from "../agent-memory/sink.js";
import { __setS3ForTest } from "../db/source-store.js";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { readAgentMemoryDigest } from "../agent-memory/digest.js";
import type { AgentRewriteResult } from "../agents/agent-sync.js";

const llm = { chatJson: async () => ({}) };

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

function trajectory(name: string, line: string): Record<string, unknown> {
  return {
    agent_configs: [{ name }],
    actions: [{ agent_name: name, action_type: "create_post", action_args: { content: line } }],
    board_log: [{ agent_name: name, kind: "FACT", text: line }],
  };
}

describeDb("个人智能体进收口器", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("sink-avatar"); }, 60_000);
  beforeEach(async () => {
    await pg.truncateAll();
    await syncUserFromSub2api({ id: 1, email: "a@example.com", username: "阿七", role: "user" });
    await pg.pool.query(
      "INSERT INTO book(slug,title,config,owner_user_id) VALUES('book-a','甲书','{}','1'),('book-b','乙书','{}','1')",
    );
    await upsertUserAvatar({ userId: "1", name: "夜航船", persona: "用户亲手写的人设", plotWeight: 95 });
    const objects = new Map<string, Uint8Array>();
    __setS3ForTest({ send: async (command: { constructor: { name: string }; input: { Key: string; Body: Uint8Array } }) => {
      if (command.constructor.name === "PutObjectCommand") { objects.set(command.input.Key, command.input.Body); return {}; }
      const bytes = objects.get(command.input.Key); if (!bytes) throw new Error("NoSuchKey");
      return { Body: { transformToByteArray: async () => bytes, transformToString: async () => Buffer.from(bytes).toString() } };
    } } as never);
  });
  afterAll(async () => { if (pg) await pg.cleanup(); });
  afterEach(() => { __setS3ForTest(null); });

  it("原作品删除后，孤立的账号经历不可召回或作为进化依据", async () => {
    await recordSimulationMemory({ llm, bookId: "book-a", runId: "removed-book", stage: "chapter",
      trajectory: trajectory("夜航船", "发现密信原件") });
    const memory = new UserMemory(pg.pool, "1");
    expect(await memory.recall("密信")).toContain("密信");
    await pg.pool.query("DELETE FROM book WHERE slug='book-a'");
    expect(await memory.recall("密信")).toBe("");
    expect((await readUserAvatar("1"))!.profileExtra.userMemory).toMatchObject({ experiences: 0 });
  });

  it("非空短仿真压缩写入 Memory，下一场等沉淀后读到，原始发言不改", async () => {
    const objects = new Map<string, Uint8Array>();
    __setS3ForTest({ send: async (command: { constructor: { name: string }; input: { Key: string; Body: Uint8Array } }) => {
      if (command.constructor.name === "PutObjectCommand") { objects.set(command.input.Key, command.input.Body); return {}; }
      const bytes = objects.get(command.input.Key);
      if (!bytes) throw new Error("NoSuchKey");
      return { Body: { transformToByteArray: async () => bytes, transformToString: async () => Buffer.from(bytes).toString() } };
    } } as never);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const chatJson = vi.fn(async () => { await gate; return { events: [{ round: "1", text: "仿真甲发现密信，与乙约定码头会面" }] }; });
    const raw = trajectory("仿真甲", "密信全文，发言保持原样");
    (raw.actions as unknown[]).push({ agent_name: "仿真甲", action_type: "send_dm", action_args: { content: "不向其他角色公开的私信" } });
    const before = structuredClone(raw);
    const writing = recordSimulationMemory({ bookId: "book-a", runId: "short-a", stage: "outline", trajectory: raw, llm: { chatJson } });
    const reading = readWorldConsensus("book-a");
    release();
    const precedent = await reading;
    const result = await writing;
    expect(chatJson).toHaveBeenCalledOnce();
    expect(JSON.stringify(chatJson.mock.calls)).not.toContain("不向其他角色公开的私信");
    expect(result.agents).toBe(0); // 没有匹配的角色卡也必须沉淀书级记忆。
    expect(result.memoryItems).toBeGreaterThan(0);
    expect(precedent).toContain("码头会面");
    expect(raw).toEqual(before);
    const snapshot = await new AgentMemoryStore(pg.pool).snapshot({ ownerId: "1", domain: "book", domainId: "book-a", branchKey: "main" }, ["book:simulation:前情"]);
    expect(snapshot.memories[0]?.content).toContain("码头会面");

    const nextSummary = vi.fn(async (messages: Array<{ content: string }>) => {
      expect(messages[1]!.content).toContain("码头会面");
      expect(messages[1]!.content).toContain("本场遇到追兵");
      return { events: [{ round: "1-2", text: "甲乙约定码头会面后遇到追兵" }] };
    });
    await recordSimulationMemory({ bookId: "book-a", runId: "next-a", stage: "chapter", trajectory: trajectory("仿真甲", "本场遇到追兵"), llm: { chatJson: nextSummary } });
    expect(nextSummary).toHaveBeenCalledOnce();
    expect(await readWorldConsensus("book-a")).toContain("会面后遇到追兵");

    const failed = await recordSimulationMemory({ bookId: "book-a", runId: "failed-b", stage: "chapter", trajectory: { actions: [{ agent_name: "仿真乙", action_type: "create_post", action_args: { content: "本场发言" } }] },
      llm: { chatJson: async () => { throw new Error("模型不可用"); } } });
    expect(failed.memoryItems).toBe(0);
    expect(await readWorldConsensus("book-a")).toContain("码头会面");
  });

  it("记忆跨书累积，进化只写补充，不改用户手写的人设", async () => {
    const a = await recordSimulationMemory({ llm,
      bookId: "book-a", runId: "run-a", stage: "chapter", trajectory: trajectory("夜航船", "在甲书里揭穿了假账本"),
    });
    expect(a.agents).toBe(1);
    const afterA = readAgentMemoryDigest((await readUserAvatar("1"))!.profileExtra);
    expect(afterA?.runIds).toEqual(["book-a:run-a"]);

    const seen: string[] = [];
    const b = await recordSimulationMemory({ llm,
      bookId: "book-b", runId: "run-b", stage: "chapter", trajectory: trajectory("夜航船", "在乙书里替主角挡下一刀"),
      evolveAvatar: async (avatar, memory) => {
        seen.push(memory);
        return {
          card: { name: avatar.name, persona: "越来越敢于替主角出头", goal: "护住主角" },
          before: { name: avatar.name, persona: avatar.persona },
          skills: [{ situation: "主角遇险", tactic: "先挡再谈", evidence: "乙书 run-b" }],
          changes: "更护短",
        } as unknown as AgentRewriteResult;
      },
    });
    expect(b.evolved).toBe(1);
    // 进化时模型看得到甲书的经历：记忆是跟着账号走的
    expect(seen[0]).toContain("假账本");

    const avatar = (await readUserAvatar("1"))!;
    const digest = readAgentMemoryDigest(avatar.profileExtra);
    expect(digest?.runIds).toEqual(["book-a:run-a", "book-b:run-b"]);
    expect(digest?.evolvedSkills?.[0]?.tactic).toBe("先挡再谈");
    expect(avatar.profileExtra.evolvedProfile).toMatchObject({ persona: "越来越敢于替主角出头", goal: "护住主角" });
    expect(avatar.persona).toBe("用户亲手写的人设");
    const memory = new UserMemory(pg.pool, "1");
    expect((await memory.freeze()).entries).toHaveLength(2);
    expect(await memory.recall("假账本")).toContain("假账本");
    expect(await new UserMemory(pg.pool, "another-user").recall("假账本")).toBe("");
  });

  it("两本书同场次并行，晚返回的进化不覆盖别书经历；同名和改名按 UID 回流", async () => {
    const avatar = (await readUserAvatar("1"))!;
    await setUserAssistantProfileExtraKey(avatar.uid, "userConfigured", true);
    await upsertUserAvatar({ userId: "1", name: "夜航船", persona: avatar.persona, style: "先查证再表达", plotWeight: 95 });
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const raw = (line: string) => ({ agent_configs: [{ agent_id: 0, name: "夜航船", agent_uid: "fictional-role" }, { agent_id: 1, name: "夜航船", agent_uid: avatar.uid }],
      actions: [{ agent_id: 1, agent_name: "夜航船", action_type: "create_post", action_args: { content: line } }] });
    const first = recordSimulationMemory({ llm, bookId: "book-a", runId: "same-run", stage: "chapter", trajectory: raw("甲书发现隐藏路线"),
      evolveAvatar: async () => { entered(); await gate; return { card: { persona: "模型补充", goal: "保护主角", abilities: "推理", conflict: "不替作者决定" }, before: {}, skills: [], changes: "学会推理" } as unknown as AgentRewriteResult; } });
    await waiting;
    await upsertUserAvatar({ userId: "1", name: "改名后", persona: avatar.persona, style: "先查证再表达", plotWeight: 95 });
    await recordSimulationMemory({ llm, bookId: "book-b", runId: "same-run", stage: "chapter", trajectory: raw("乙书结识新的盟友") });
    release(); await first;
    const final = (await readUserAvatar("1"))!;
    expect(readAgentMemoryDigest(final.profileExtra)?.runIds).toEqual(["book-a:same-run", "book-b:same-run"]);
    expect(final.name).toBe("改名后");
    expect(final.persona).toBe(avatar.persona);
    expect(final.profileExtra.evolvedProfile).toMatchObject({ persona: "模型补充", abilities: "推理" });
    // Both simulations contribute experience. This avatar has no accepted task capability assessments.
    expect(final.profileExtra.evolution).toMatchObject({ stage: 1 });
    expect(final.profileExtra.evolution).toEqual(avatar.profileExtra.evolution);
    expect((await new UserMemory(pg.pool, "1").freeze()).entries).toHaveLength(2);
  });

  it("关掉的化身不沉淀", async () => {
    await upsertUserAvatar({ userId: "1", name: "夜航船", enabled: false });
    const result = await recordSimulationMemory({ llm,
      bookId: "book-a", runId: "run-x", stage: "chapter", trajectory: trajectory("夜航船", "不该被记下"),
    });
    expect(result.agents).toBe(0);
    expect(readAgentMemoryDigest((await readUserAvatar("1"))!.profileExtra)).toBeNull();
  });
});
