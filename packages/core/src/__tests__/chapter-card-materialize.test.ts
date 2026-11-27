/**
 * 章卡物化测试。
 *
 * 这里此前**一个测试都没有**，代价是：物化函数逐字段手抄草稿，后加的六个字段
 * （appearances / emotion / hookType / climaxLevel / place / timeJump / foreshadow）
 * 一个都没被带过来，全部静默落到 default。
 *
 * 后果不是报错，是更糟的那种——20 章全有摘要、全有钩子，实体 0 个；
 * 循环边界判定拿不到任何信号，只能退化成按长度切。跑完才发现。
 *
 * 所以这个文件盯的就一件事：**草稿里的东西有没有原样到卡上**。
 */
import { describe, it, expect } from "vitest";
import { materializeTianwangChapterCardBatch } from "../tianwang/deconstructor.js";

const SHA = "a".repeat(64);

const INDEX = {
  schemaVersion: 2 as const,
  bookId: "test-book",
  title: "测试书",
  builtAt: "2026-08-30T00:00:00.000Z",
  sourceRevision: SHA,
  chapters: [
    {
      id: "ch-1", kind: "chapter" as const, title: "第一章", summary: "",
      chapterNumber: 1, page: 1, sourcePath: "chapters/0001.md",
      startOffset: 0, endOffset: 100, contentSha256: "b".repeat(64),
    },
    {
      id: "ch-2", kind: "chapter" as const, title: "第二章", summary: "",
      chapterNumber: 2, page: 2, sourcePath: "chapters/0002.md",
      startOffset: 100, endOffset: 200, contentSha256: "c".repeat(64),
    },
  ],
};

function draft(chapterNodeId: string, extra: Record<string, unknown> = {}) {
  return {
    chapterNodeId,
    summary: `${chapterNodeId} 的摘要`,
    events: ["发生了一件事"],
    stateChanges: [],
    hooks: ["下一章有变"],
    readerRewards: [],
    rhythmPosition: "setup" as const,
    evidenceNodeIds: [chapterNodeId],
    ...extra,
  };
}

describe("章卡物化：草稿字段必须原样带到卡上", () => {
  it("出场实体带过来——这是逐章累积实体的唯一来源", () => {
    const [card] = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1"],
      drafts: [draft("ch-1", {
        appearances: [
          { name: "朱慈", type: "Character", firstAppearance: true },
          { name: "贾府", type: "Location", firstAppearance: true },
        ],
      })],
    });
    expect(card!.appearances).toHaveLength(2);
    expect(card!.appearances.map((a) => a.name)).toEqual(["朱慈", "贾府"]);
    expect(card!.appearances[0]!.firstAppearance).toBe(true);
  });

  it("循环判定的四个信号都带过来——少一个策略就退化成按长度切", () => {
    const [card] = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1"],
      drafts: [draft("ch-1", {
        climaxLevel: "large",
        place: "关外",
        timeJump: true,
        foreshadow: { planted: ["玉佩"], paidOff: ["旧账"] },
      })],
    });
    expect(card!.climaxLevel).toBe("large");
    expect(card!.place).toBe("关外");
    expect(card!.timeJump).toBe(true);
    expect(card!.foreshadow.planted).toEqual(["玉佩"]);
    expect(card!.foreshadow.paidOff).toEqual(["旧账"]);
  });

  it("钩子类型带过来", () => {
    const [card] = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1"],
      drafts: [draft("ch-1", { hookType: "反转式" })],
    });
    expect(card!.hookType).toBe("反转式");
  });

  it("原有字段也没丢", () => {
    const [card] = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1"],
      drafts: [draft("ch-1")],
    });
    expect(card!.summary).toBe("ch-1 的摘要");
    expect(card!.events).toEqual(["发生了一件事"]);
    expect(card!.hooks).toEqual(["下一章有变"]);
    expect(card!.rhythmPosition).toBe("setup");
    expect(card!.chapterNumber).toBe(1);
    expect(card!.title).toBe("第一章");
    expect(card!.evidenceRefs.length).toBeGreaterThan(0);
  });

  it("实体类型的同义词在这一层已经归一了", () => {
    const [card] = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1"],
      drafts: [draft("ch-1", {
        appearances: [
          { name: "贾家", type: "Faction", firstAppearance: true },
          { name: "玉佩", type: "Item", firstAppearance: true },
        ],
      })],
    });
    expect(card!.appearances.map((a) => a.type)).toEqual(["Organization", "Artifact"]);
  });

  it("多章各归各的，不串", () => {
    const cards = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1", "ch-2"],
      drafts: [
        draft("ch-2", { appearances: [{ name: "乙", type: "Character", firstAppearance: false }] }),
        draft("ch-1", { appearances: [{ name: "甲", type: "Character", firstAppearance: true }] }),
      ],
    });
    // 顺序按请求的 chapterNodeIds，不按草稿返回顺序
    expect(cards.map((c) => c.chapterNodeId)).toEqual(["ch-1", "ch-2"]);
    expect(cards[0]!.appearances[0]!.name).toBe("甲");
    expect(cards[1]!.appearances[0]!.name).toBe("乙");
  });

  it("没给的字段落到默认值，不炸", () => {
    const [card] = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1"],
      drafts: [draft("ch-1")],
    });
    expect(card!.appearances).toEqual([]);
    /*
     * 没给就是**空**，不是 `none`。
     *
     * 这两者在字段登记表里是有意区分的：`none` 是「读过这一章，确认没有爽点」，
     * 空是「这一章没被评估过」。把缺省值写成 `none` 等于替模型下了个它没下过的
     * 结论，而下游（循环边界判定）会拿它当真值用。
     * 同一类问题在开篇体检那里更刺眼：默认 false 被渲染成「❌ 没有」。
     */
    expect(card!.climaxLevel).toBe("");
    expect(card!.timeJump).toBe(false);
  });

  it("少一章要报错，不能静默少写", () => {
    expect(() => materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1", "ch-2"], drafts: [draft("ch-1")],
    })).toThrow(/missing/i);
  });

  it("多返回一个没请求的章要报错", () => {
    expect(() => materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1"],
      drafts: [draft("ch-1"), draft("ch-2")],
    })).toThrow(/unrequested/i);
  });
});

describe("hookType 归一（章卡里唯一的中文枚举，模型会串场写英文）", () => {
  it("实测栽过的 \"none\" 归到「无」，不废整批", () => {
    const [card] = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1"],
      drafts: [draft("ch-1", { hookType: "none" })],
    });
    expect(card!.hookType).toBe("无");
  });

  it("英文同义写法各归各位", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["suspense", "悬念式"], ["twist", "反转式"],
      ["emotional bomb", "情绪炸弹式"], ["info drop", "信息投放式"],
    ];
    for (const [input, expected] of cases) {
      const [card] = materializeTianwangChapterCardBatch({
        index: INDEX, chapterNodeIds: ["ch-1"],
        drafts: [draft("ch-1", { hookType: input })],
      });
      expect(card!.hookType).toBe(expected);
    }
  });

  it("词表内的原样通过", () => {
    const [card] = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1"],
      drafts: [draft("ch-1", { hookType: "反转式" })],
    });
    expect(card!.hookType).toBe("反转式");
  });
});

describe("容缺物化（配合逐卡隔离）", () => {
  it("tolerateMissing：草稿缺一章时物化已有的，不抛", () => {
    const cards = materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1", "ch-2"],
      drafts: [draft("ch-1")],
      tolerateMissing: true,
    });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.chapterNodeId).toBe("ch-1");
  });

  it("默认仍是严格模式——老调用方行为不变", () => {
    expect(() => materializeTianwangChapterCardBatch({
      index: INDEX, chapterNodeIds: ["ch-1", "ch-2"], drafts: [draft("ch-1")],
    })).toThrow(/missing/i);
  });
});
