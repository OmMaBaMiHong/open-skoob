/**
 * 拆书产物 → 书模板：章纲、逆向大纲、关系边不能再被丢掉。
 *
 * 回归 2026-08-29 审计。`BookTemplateDataSchema` 是 `.strict()`，而它**没有**
 * chapterCards / outlines / relations 三个字段，于是：
 *   - 1440 张章纲（48 批模型调用，整条链路最大一笔开销）只躺在磁盘 artifact；
 *   - 6 条逆向大纲（全书密度最高的提炼）抽出来后整个丢弃；
 *   - relation 类资产被当成"设定"塞进 settings，名字是「敌对/利用」「合作」
 *     这种没有主语的字符串，按 (domain,name) 合并后互相覆盖，
 *     图谱里实体之间**一条边都没有**。
 *
 * `template.ts` 当时的注释还写着「reverseOutline 已是 volumes 卷纲」——
 * 那句话是假的：volumes 来自索引推导，和它毫无关系。注释掩盖了真实的数据丢弃。
 */
import { classifyRelationTerm } from "../tianwang/relation-lexicon.js";
import { describe, it, expect } from "vitest";
import {
  buildBookDataFromDeconstructed,
  createUnifiedBookSkill,
} from "../tianwang/template.js";
import { normalizeRelationType } from "../tianwang/masters.js";
import { assetBundle } from "./tianwang-asset-fixtures.js";
import { tianwangIndexFixture } from "./tianwang-index-fixture.js";
import type { AgentCard } from "../agents/agent-sync.js";
import type { TianwangDeconstructionResult } from "../tianwang/deconstructor.js";

const index = tianwangIndexFixture({
  chapters: ["第一章正文，百世书翻开。", "第二章正文，顺天易逆天难。"],
  bookId: "book-1",
  chapterTitles: ["第一章 百世书", "第二章 顺天易，逆天难"],
});

const ref = {
  nodeId: index.chapters[0]!.id,
  sourcePath: index.chapters[0]!.sourcePath,
  startOffset: index.chapters[0]!.startOffset,
  endOffset: index.chapters[0]!.endOffset,
  contentSha256: index.chapters[0]!.contentSha256,
};

function agent(name: string): AgentCard {
  return {
    tier: "major", name, type: "protagonist",
    persona: `${name}人设`, appearance: "外貌", bio: `${name}简介`,
    goal: "目标", conflict: "冲突", abilities: "能力", relationships: "关系",
    growth: "成长", plot_weight: 90, flow_tags: ["仙侠"],
  };
}

function deconstruction(): TianwangDeconstructionResult {
  return {
    schemaVersion: 1,
    source: {
      sourceBookId: "book-1", title: "雨城录", author: "闻川",
      sourceSha256: index.sourceRevision, license: "owned",
    },
    indexRevision: index.sourceRevision,
    chapterCards: index.chapters.map((chapter, i) => ({
      chapterNodeId: chapter.id,
      chapterNumber: chapter.chapterNumber,
      title: chapter.title,
      summary: i === 0 ? "百世书翻开第一页" : "顺天易，逆天难",
      events: [`第${i + 1}章事件`],
      stateChanges: [],
      hooks: [`第${i + 1}章钩子`],
      readerRewards: ["爽点"],
      rhythmPosition: i === 0 ? "setup" : "reversal",
      evidenceRefs: [ref],
    })),
    narrativeUnits: [{
      id: "unit-1", title: "入宗", chapterStart: 1, chapterEnd: 2,
      goal: "入宗", pressure: "宗门倾轧", reversal: "百世书显威",
      climax: "拜入初圣宗", payoff: "获得资源",
      dependencyIds: [], evidenceRefs: [ref],
    }],
    // 与 assetBundle() 的 domain 资产 id 保持一致，关系两端才解析得到。
    domainAssets: [
      { id: "character-lin", type: "character", name: "林簿", summary: "调查者", evidenceRefs: [ref] },
      { id: "artifact-mirror", type: "artifact", name: "玄镜", summary: "异常物品", evidenceRefs: [ref] },
      { id: "relation-lin-mirror", type: "relation", name: "holds", summary: "林簿被迫持有玄镜", evidenceRefs: [ref] },
    ],
    reverseOutline: [{
      id: "engine", type: "story-engine", title: "调查与暴露",
      summary: "每次取得线索都会增加身份暴露风险", evidenceRefs: [ref],
    }],
    volumes: [],
  } as unknown as TianwangDeconstructionResult;
}

function build(agents: AgentCard[] = [agent("林簿")]) {
  return buildBookDataFromDeconstructed({
    deconstruction: deconstruction(),
    assets: assetBundle(),
    agents,
    genre: "仙侠",
    index,
  });
}

describe("章纲进模板", () => {
  it("每章一张卡，摘要/事件/钩子/节奏都带过来", () => {
    const data = build();
    expect(data.chapterCards).toHaveLength(2);
    expect(data.chapterCards[0]).toMatchObject({
      number: 1,
      title: "第一章 百世书",
      summary: "百世书翻开第一页",
      rhythm: "setup",
    });
    expect(data.chapterCards[0]!.events).toEqual(["第1章事件"]);
    expect(data.chapterCards[0]!.hooks).toEqual(["第1章钩子"]);
  });

  it("skill 只是入口：不存摘要、不存磁盘路径，只指向书的记录", () => {
    const skill = createUnifiedBookSkill(build(), REF);
    expect(skill).not.toHaveProperty("summary");
    expect(skill).not.toHaveProperty("bookPath");
    expect(skill.version).toBe(3);
    expect(skill.locator).toEqual(REF);
    // 整份 skill 是几 KB 的入口，不随章节、角色、关系数增长。
    expect(JSON.stringify(skill).length).toBeLessThan(8_000);
  });
});

const REF = { kind: "source" as const, id: "book-1" };

describe("逆向大纲进模板（落图谱，skill 按链接查）", () => {
  it("结论原样带过来，不再半路丢弃", () => {
    const data = build();
    expect(data.outlines).toHaveLength(1);
    expect(data.outlines[0]).toMatchObject({ kind: "story-engine", title: "调查与暴露" });
  });

});

describe("关系成边，不再冒充设定", () => {
  it("relation 类资产不出现在 settings 里", () => {
    expect(build().settings.map((s) => s.domain)).not.toContain("relation");
  });

  it("关系带上主语与宾语 —— 这正是塞进 settings 时丢掉的东西", () => {
    const relations = build().relations;
    expect(relations.length).toBeGreaterThan(0);
    expect(relations[0]).toMatchObject({ from: "林簿", to: "玄镜" });
    expect(relations[0]!.from).not.toBe(relations[0]!.to);
  });

  it("关系类型保留原始标签（holds）", () => {
    const relations = build().relations;
    expect(relations[0]!.type).toBe("holds");
    for (const relation of relations) {
      expect(relation.type.length).toBeGreaterThan(0);
    }
  });

  it("证据章号解析得出来（靠索引把 nodeId 翻成章号）", () => {
    expect(build().relations[0]!.chapters).toEqual([1]);
  });

});

describe("关系类型归一 —— 模型给的是自由文本", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["敌对", "HOSTILE_TO"],
    ["敌对/利用", "HOSTILE_TO"],
    ["亦敌亦友", "HOSTILE_TO"],
    ["合作", "ALLIED_WITH"],
    ["同盟", "ALLIED_WITH"],
    ["师徒", "MENTORS"],
    ["下属", "SUBORDINATE_TO"],
    ["道侣", "LOVES"],
    ["交易", "TRADES_WITH"],
    ["位于", "LOCATED_IN"],
  ];
  for (const [raw, expected] of cases) {
    it(`「${raw}」→ ${expected}`, () => {
      expect(normalizeRelationType(raw)).toBe(expected);
    });
  }

  /*
   * 红楼实测:498 条关系被丢掉 149 条(30%),全是「类型不在受控词表内」。
   * 丢的都不是生僻写法——朋友、表亲、主从、俘虏,网文里最常见的那几种。
   * 词表自己的注释写着「宁可多列几十个词,也别让一条真实存在的关系因为
   * 用词不同而消失」;这几个就是它漏掉的。
   */
  /*
   * 2026-09-24 关系类别改为封闭的固定表：一次性动作（救治、和解、下令斩杀）是事件，
   * 挂在关系边上当事实，不再是类型。断言的仍是同一件事：
   * **红楼丢过的那些词必须都有着落**——要么归到类别，要么判为事件，不能消失。
   */
  const 红楼实测: ReadonlyArray<readonly [string, string]> = [
    ["朋友", "FRIEND_OF"],
    ["和解", "EVENT"],
    ["救治", "EVENT"],
    ["亲密", "FRIEND_OF"],
    ["表亲", "KIN_OF"],
    ["主从", "SUBORDINATE_TO"],
    ["俘虏", "HOSTILE_TO"],
    ["下令斩杀", "EVENT"],
    ["寄居", "LOCATED_IN"],
  ];
  for (const [raw, expected] of 红楼实测) {
    it(`红楼实测丢过的「${raw}」→ ${expected}`, () => {
      const cls = classifyRelationTerm({ kind: raw, label: raw });
      expect(cls?.nature === "event" ? "EVENT" : cls?.code).toBe(expected);
    });
  }

  it("已经是受控类型的原样通过", () => {
    expect(normalizeRelationType("HOSTILE_TO")).toBe("HOSTILE_TO");
  });

  it("完全认不出来的返回 undefined —— 宁可少一条边，也不写查不了的类型", () => {
    expect(normalizeRelationType("???", "")).toBeUndefined();
  });

  it("认不出的原词不从摘要里猜类别——摘要是证据，不是标签（「他杀了对方的师父」曾被判成师徒）", () => {
    expect(normalizeRelationType("其他", "两人是师徒，传授功法")).toBeUndefined();
  });

  /*
   * 摘要**压不过** kind —— 这是实测存在的错标。
   *
   * 原实现把 `${kind} ${summary}` 拼成一个串一起扫，首个命中即生效，
   * 而遍历顺序写死为 MENTORS → KIN → … → HOSTILE。于是一条 kind="敌对"
   * 的关系，只要摘要里出现过「师父」两个字（「他杀了对方的师父」这种句子
   * 在网文里极常见），整条边就被标成 MENTORS——方向和语义全反，
   * 而没有任何地方会报错。模型明确写下的 kind 必须优先。
   */
  it("摘要里的干扰词压不过模型明确给出的 kind", () => {
    expect(normalizeRelationType("敌对", "他杀了对方的师父，两家自此结仇")).toBe("HOSTILE_TO");
    expect(normalizeRelationType("下属", "这个丫鬟的父亲曾是老爷的恩人")).toBe("SUBORDINATE_TO");
  });

  /* 复合标签按**写在前面的**那个算：模型先写的通常就是主类型。 */
  it("复合标签取先出现的那一类，不按词表顺序碰运气", () => {
    expect(normalizeRelationType("利用/敌对")).toBe("EXPLOITS");
    expect(normalizeRelationType("敌对/利用")).toBe("HOSTILE_TO");
  });
});

describe("专家团为空的拆书模板保留已提取资产", () => {
  it("origin=deconstructed 且 agents 为空 → 正常保留", () => {
    expect(build([]).agents).toEqual([]);
  });
});

describe("写书侧模板允许专家团暂未生成", () => {
  it("origin=written 且 agents 为空 → createUnifiedBookSkill 正常生成", () => {
    const data = build();
    const writtenLike = { ...data, origin: "written" as const, agents: [] as AgentCard[] };
    expect(createUnifiedBookSkill(writtenLike, { kind: "book", id: "book-1" }).locator).toEqual({ kind: "book", id: "book-1" });
  });

  it("origin=written 且 agents 非空 → 正常生成 skill", () => {
    const data = build();
    const writtenLike = { ...data, origin: "written" as const };
    expect(createUnifiedBookSkill(writtenLike, { kind: "book", id: "book-1" }).sourceBookId).toBe("book-1");
  });
});
