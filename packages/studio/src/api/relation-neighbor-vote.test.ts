import { describe, expect, it } from "vitest";
import { classifyByNeighbors } from "./deconstruction-relation-projection.js";

// 近邻数据取自本地 bge-m3 实测（2026-09-24），固化「意见一致才采纳」这条规则。
const table: Record<string, Array<[string, string, number]>> = {
  谈判: [["商议", "EVENT", 0.765], ["交谈", "EVENT", 0.711], ["媾和", "EVENT", 0.702], ["商量", "EVENT", 0.692]],
  同行: [["同行者", "ALLIED_WITH", 0.874], ["同伴", "ALLIED_WITH", 0.763], ["同伙", "ALLIED_WITH", 0.694]],
  图谋: [["同谋", "ALLIED_WITH", 0.738], ["共谋", "ALLIED_WITH", 0.72], ["参谋", "SUBORDINATE_TO", 0.719]],
  道胎: [["胎孙", "KIN_OF", 0.572], ["道侣", "LOVES", 0.565], ["道场", "LOCATED_IN", 0.564]],
  冷僻: [["甲", "KIN_OF", 0.5], ["乙", "KIN_OF", 0.49], ["丙", "KIN_OF", 0.48]],
};
const search = async (query: string) => (table[query] ?? []).map(([word, category, score]) => ({ word, category, score }));

describe("词库近邻投票", () => {
  it("前三个近邻同属一类才采纳", async () => {
    expect(await classifyByNeighbors(search, "谈判")).toMatchObject({ nature: "event" });
    expect(await classifyByNeighbors(search, "同行")).toMatchObject({ nature: "relation", code: "ALLIED_WITH" });
  });
  it("近邻各归各类就不硬判（「图谋」不能被同谋拉去同盟）", async () => {
    expect(await classifyByNeighbors(search, "图谋")).toBeUndefined();
    expect(await classifyByNeighbors(search, "道胎")).toBeUndefined();
  });
  it("一致但离得太远也不采纳；没有近邻不采纳", async () => {
    expect(await classifyByNeighbors(search, "冷僻")).toBeUndefined();
    expect(await classifyByNeighbors(search, "查无")).toBeUndefined();
  });
});

import { shouldSwap } from "./deconstruction-relation-projection.js";
describe("有向类别按端点类型纠正方向", () => {
  it("宗门 → 门人 的「成员」是反的；人 → 宗门 不动；组织之间不猜", () => {
    expect(shouldSwap("MEMBER_OF", "Organization", "Character")).toBe(true);
    expect(shouldSwap("MEMBER_OF", "Character", "Organization")).toBe(false);
    expect(shouldSwap("MEMBER_OF", "Organization", "Organization")).toBe(false);
  });
  it("地点在前的「位于」、器物在前的「持有」是反的", () => {
    expect(shouldSwap("LOCATED_IN", "Location", "Character")).toBe(true);
    expect(shouldSwap("LOCATED_IN", "Location", "Location")).toBe(false);
    expect(shouldSwap("OWNS", "Artifact", "Character")).toBe(true);
    expect(shouldSwap("OWNS", "Character", "Artifact")).toBe(false);
    expect(shouldSwap("MENTORS", "Character", "Character")).toBe(false);
  });
});
