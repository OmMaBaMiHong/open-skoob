/**
 * 智能体就是角色，不是两个东西。
 *
 * 实测《盐骨之城》：图谱里三十个带画像的角色，PG 名册里**一个**，
 * 剧场群聊里几乎全是读者化身（user-agent.json）在自言自语——真正的角色
 * 一个都没上场。
 *
 * 根因：seedBaseAgentsFromWorldview 从世界观九要素解析出角色后，
 * **只调 writeAgentProfileToGraph**（写图谱），没进名册。而仿真的出场名单
 * 读的是名册，于是拿着空名单跑，引擎用默认账号顶上。
 *
 * 图谱那份是角色的知识投影，名册那份是它的出场身份——本来是一个东西的两个
 * 侧面。分两处写、只写一半，它就真的变成两个东西了。
 */
import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";

const SERVER = new URL("./server.ts", import.meta.url).pathname;

describe("世界观里解析出的角色必须进名册", () => {
  it("走 upsertAgents（名册 + 图谱一次写），不直接写图谱", async () => {
    const text = await readFile(SERVER, "utf-8");
    const fn = text.slice(
      text.indexOf("const seedBaseAgentsFromWorldview"),
      text.indexOf("// ── 智能体字段读取"),
    );
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).toContain("upsertAgents(bookId, seeds,");
    // 直接写图谱 = 只写了一半，仿真看不见这些角色。
    // 只看**调用**，注释里提到它是在解释为什么不这么做。
    expect(fn).not.toMatch(/graphBuilder\.writeAgentProfileToGraph\s*\(/u);
  });
});

describe("名单不足时不跑仿真", () => {
  it("宁可不跑，也不拿引擎默认账号产出素材", async () => {
    const text = await readFile(SERVER, "utf-8");
    // 名单少于 2 个就跳过：一两个智能体没有对手，只能自说自话，
    // 而这些话会一路污染大纲、正文和凝练出的影游。
    expect(text).toContain("records.length < 2");
    expect(text).toContain("跳过本步仿真");
  });
});
