/**
 * 群聊调度的四条真相：
 *   1. 被点名的必须接话（点了名没人吭声最伤沉浸感）；
 *   2. 私聊不挑人；
 *   3. 刚说过的要压一压，否则主角一个人刷满群聊；
 *   4. 一次最多 N 个人接话，不是全员齐声回答。
 */
import { describe, it, expect } from "vitest";
import { selectRepliers } from "./dispatcher.js";
import type { CastMember } from "./cast.js";

const member = (name: string, plotWeight = 50): CastMember => ({
  name, type: "", plotWeight, persona: "", bio: "", appearance: "",
  goal: "", conflict: "", abilities: "", relationships: "", growth: "", flowTags: [],
});

const call = (over: Partial<Parameters<typeof selectRepliers>[0]> = {}) => selectRepliers({
  cast: [member("王平", 90), member("方雨晴", 70), member("陈九", 30)],
  content: "都冷静点",
  mentions: [],
  recentSpeakers: [],
  ...over,
});

describe("selectRepliers", () => {
  it("UID 点名只选中对应的同名化身，沿用原排序权重", () => {
    const picks = call({ cast: [{ ...member("军师", 90), uid: "book-advisor" }, { ...member("军师", 20), uid: "user-advisor" }],
      mentions: ["user-advisor"], max: 1 });
    expect(picks).toEqual([{ uid: "user-advisor", name: "军师", score: 1000, reason: "被点名" }]);
  });
  it("被点名的一定在结果里，哪怕权重最低", () => {
    const picks = call({ mentions: ["陈九"] });
    expect(picks.map((p) => p.name)).toContain("陈九");
    expect(picks.find((p) => p.name === "陈九")?.reason).toBe("被点名");
  });

  it("点名用短名也认（画像名带描述后缀时）", () => {
    const picks = selectRepliers({
      cast: [member("王平：北境旧部", 40), member("方雨晴", 90)],
      content: "?", mentions: ["王平"], recentSpeakers: [], max: 1,
    });
    expect(picks.map((p) => p.name)).toEqual(["王平：北境旧部"]);
  });

  it("私聊不挑人，对面直接接", () => {
    const picks = selectRepliers({
      cast: [member("方雨晴")], content: "在吗", mentions: [], recentSpeakers: [],
    });
    expect(picks).toEqual([{ name: "方雨晴", score: 100, reason: "私聊" }]);
  });

  it("没点名时按剧情权重排，默认最多两个人接", () => {
    const picks = call();
    expect(picks).toHaveLength(2);
    expect(picks.map((p) => p.name)).toEqual(["王平", "方雨晴"]);
  });

  it("刚说过的要让位（不然主角一个人刷满群）", () => {
    const picks = call({ recentSpeakers: ["王平", "王平"], max: 1 });
    expect(picks.map((p) => p.name)).toEqual(["方雨晴"]);
  });

  it("话里提到名字（没打 @）也加分", () => {
    const picks = call({ content: "陈九你怎么看", max: 1 });
    expect(picks[0]?.name).toBe("陈九");
    expect(picks[0]?.reason).toContain("话里提到他");
  });

  it("点名的人数超过 max 时全都上（点了名就不能不理）", () => {
    const picks = call({ mentions: ["王平", "方雨晴", "陈九"], max: 1 });
    expect(picks).toHaveLength(3);
  });

  it("空名册 → 没人接话，不抛", () => {
    expect(selectRepliers({ cast: [], content: "?", mentions: [], recentSpeakers: [] })).toEqual([]);
  });
});
