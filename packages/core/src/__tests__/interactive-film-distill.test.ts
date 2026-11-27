/**
 * 剧场 → 影游的凝练。
 *
 * 这一层的全部价值就是**映射规则**：哪些素材变成节点、哪些变成分支、
 * 哪些不该凭空编。所以用例盯的是规则本身，不是「跑通了」。
 */
import { describe, it, expect } from "vitest";
import {
  distillTheaterToStoryGraph,
  type DistillInput, type TheaterScene,
} from "../interactive-film/distill.js";

const scene = (over: Partial<TheaterScene> & { id: string }): TheaterScene => ({
  title: "一场戏", stage: "chapter_write", chapter: 1,
  lines: [{ speaker: "林澈", text: "雾里有东西。" }],
  ...over,
});

const BASE: DistillInput = {
  projectId: "p1", title: "盐骨之城", genre: "科幻/末世废土",
  storyCore: "盐晶控制的城邦",
  scenes: [scene({ id: "s1", chapter: 1 }), scene({ id: "s2", chapter: 2 })],
  gates: [],
  agents: [
    { name: "林澈", type: "protagonist", persona: "拾荒者", goal: "找出盐晶的来源", plotWeight: 99 },
    { name: "老柯", type: "antagonist", persona: "兄弟会代表", goal: "维持静默期", plotWeight: 90 },
  ],
  chapters: [{ number: 1, title: "盐票与废人" }, { number: 2, title: "盐晶的记忆" }],
};

describe("节点：一场戏 = 一个群聊 = 一个节点", () => {
  it("按章号排序，第一场是 start", () => {
    const g = distillTheaterToStoryGraph({
      ...BASE,
      scenes: [scene({ id: "s2", chapter: 2 }), scene({ id: "s1", chapter: 1 })],
    });
    expect(g.nodes[0]).toMatchObject({ id: "s1", type: "start" });
    expect(g.nodes[1]?.id).toBe("s2");
  });

  it("节点 id 用群聊 uid —— 再凝练一次不产生新图", () => {
    const a = distillTheaterToStoryGraph(BASE);
    const b = distillTheaterToStoryGraph(BASE);
    expect(a.nodes.map((n) => n.id)).toEqual(b.nodes.map((n) => n.id));
  });

  it("没有台词的场次不进图 —— 空节点对玩家没有意义", () => {
    const g = distillTheaterToStoryGraph({
      ...BASE, scenes: [scene({ id: "s1" }), scene({ id: "empty", lines: [] })],
    });
    expect(g.nodes.map((n) => n.id)).not.toContain("empty");
  });

  it("没有章号的推演（世界观/大纲阶段）排在正文之前 —— 它们是铺垫", () => {
    const g = distillTheaterToStoryGraph({
      ...BASE,
      scenes: [scene({ id: "ch1", chapter: 1 }), scene({ id: "wv", chapter: null, stage: "worldview" })],
    });
    expect(g.nodes[0]?.id).toBe("wv");
  });
});

describe("台词：群里的一条发言，形状本来就一样", () => {
  it("智能体发言原样进 dialogue", () => {
    const g = distillTheaterToStoryGraph({
      ...BASE,
      scenes: [scene({ id: "s1", lines: [
        { speaker: "林澈", text: "雾里有东西。", emotion: "警觉" },
      ] })],
    });
    expect(g.nodes[0]?.dialogue).toEqual([
      { speaker: "林澈", text: "雾里有东西。", emotion: "警觉" },
    ]);
  });

  it("导演说的话**不是台词** —— 它是一次干预，要变成分支", () => {
    const g = distillTheaterToStoryGraph({
      ...BASE,
      scenes: [
        scene({ id: "s1", lines: [
          { speaker: "林澈", text: "雾里有东西。" },
          { speaker: "导演", text: "让他往回走", isDirector: true },
        ] }),
        scene({ id: "s2", chapter: 2 }),
      ],
    });
    expect(g.nodes[0]?.dialogue.map((d) => d.speaker)).toEqual(["林澈"]);
    expect(g.nodes[0]?.choices.map((c) => c.text)).toContain("让他往回走");
  });
});

describe("分支：不编，只保留真的犹豫过的地方", () => {
  it("相邻两场之间连一条「继续」", () => {
    const g = distillTheaterToStoryGraph(BASE);
    expect(g.nodes[0]?.choices[0]).toMatchObject({ text: "继续", targetNodeId: "s2" });
  });

  it("被 reject 过的步骤 → 多一个「换一种走法」", () => {
    const g = distillTheaterToStoryGraph({
      ...BASE,
      scenes: [
        scene({ id: "s1", chapter: 1 }), scene({ id: "s2", chapter: 2 }), scene({ id: "s3", chapter: 3 }),
      ],
      gates: [{ stepId: "chapter_write-1", stepType: "chapter_write", title: "正文", decision: "reject" }],
    });
    expect(g.nodes[0]?.choices.map((c) => c.text)).toContain("换一种走法（正文）");
    // 首节点始终是 start —— 「入口」这个身份比「有分支」更要紧，
    // 播放器要靠它找起点。中间的多选节点才标 branch。
    expect(g.nodes[0]?.type).toBe("start");
    expect(g.nodes[1]?.type).toBe("branch");
  });

  it("只 confirm 过的步骤不产生分支 —— 没犹豫过就别假装有选择", () => {
    const g = distillTheaterToStoryGraph({
      ...BASE,
      gates: [{ stepId: "chapter_write-1", stepType: "chapter_write", title: "正文", decision: "confirm" }],
    });
    expect(g.nodes[0]?.choices).toHaveLength(1);
    expect(g.nodes[0]?.type).toBe("start");
  });
});

describe("角色：天衍画像 + 从实际发言提语气", () => {
  it("按剧情权重排序，类型映射到影游档位", () => {
    const g = distillTheaterToStoryGraph(BASE);
    expect(g.characters.map((c) => [c.name, c.role])).toEqual([
      ["林澈", "protagonist"], ["老柯", "antagonist"],
    ]);
  });

  it("voiceProfile 用**他真说过的句子**，不调模型再编一遍", () => {
    const g = distillTheaterToStoryGraph({
      ...BASE,
      scenes: [scene({ id: "s1", lines: [
        { speaker: "林澈", text: "短。" },
        { speaker: "林澈", text: "这句长一些，带点铺陈，能看出语气来。" },
      ] })],
    });
    const voice = g.characters.find((c) => c.name === "林澈")?.voiceProfile;
    expect(voice?.sampleLines[0]).toBe("这句长一些，带点铺陈，能看出语气来。");
  });

  it("一句话没说过的角色没有 voiceProfile —— 不给它编一个", () => {
    const g = distillTheaterToStoryGraph(BASE);
    expect(g.characters.find((c) => c.name === "老柯")?.voiceProfile).toBeUndefined();
  });

  it("主要角色各有一个关系变量", () => {
    const g = distillTheaterToStoryGraph(BASE);
    expect(g.variables.map((v) => v.name)).toEqual(["rel_林澈", "rel_老柯"]);
    expect(g.variables[0]).toMatchObject({ type: "relationship", default: 0 });
  });
});

describe("结局：走到哪算哪，不编三个", () => {
  it("末尾接一个收束节点，并登记为结局", () => {
    const g = distillTheaterToStoryGraph(BASE);
    const ending = g.nodes[g.nodes.length - 1];
    expect(ending?.type).toBe("ending");
    expect(g.endings).toHaveLength(1);
    expect(g.endings[0]?.nodeId).toBe(ending?.id);
  });

  it("结局标题取最后一章 —— 那是这一版真正走到的地方", () => {
    const g = distillTheaterToStoryGraph(BASE);
    expect(g.nodes[g.nodes.length - 1]?.title).toBe("第2章 盐晶的记忆");
  });

  it("一场戏都没有时不造结局 —— 空图比假图好", () => {
    const g = distillTheaterToStoryGraph({ ...BASE, scenes: [] });
    expect(g.nodes).toEqual([]);
    expect(g.endings).toEqual([]);
  });
});
