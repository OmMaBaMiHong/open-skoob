/**
 * 境界天梯：流派默认天梯解析、模型产出宽松解析、渲染有界、突破识别（宁漏勿错）。
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyBreakthrough, detectBreakthroughs, mainLadder, parseGenreRealmLadders, parseRealmLadders, renderRealmLadders,
} from "../realm/ladder.js";

const genre = (id: string) => readFileSync(new URL(`../../genres/${id}.md`, import.meta.url), "utf8");

describe("流派默认天梯", () => {
  it("分级列表写法：都市异能 F → 超S", () => {
    const ladder = mainLadder(parseGenreRealmLadders(genre("urban-power")))!;
    expect(ladder.tiers[0]!.name).toBe("F级(觉醒者)");
    expect(ladder.tiers.length).toBeGreaterThanOrEqual(7);
    expect(ladder.tiers[0]!.canDo).toContain("刚觉醒");
  });

  it("箭头链写法：田园聚落规模 + 个人技艺副线", () => {
    const book = parseGenreRealmLadders(genre("farming-flow"))!;
    expect(mainLadder(book)!.tiers.map((t) => t.name)).toEqual(["流民聚落", "村寨", "集镇", "县城", "郡城", "王都", "帝国"]);
    expect(book.ladders.filter((l) => l.role === "main")).toHaveLength(1);
    expect(book.ladders.some((l) => l.role === "side" && l.tiers.some((t) => t.name === "宗师"))).toBe(true);
  });

  it("绝大多数流派都能解析出天梯", () => {
    const files = readdirSync(new URL("../../genres/", import.meta.url)).filter((f) => f.endsWith(".md"));
    const parsed = files.filter((f) => parseGenreRealmLadders(readFileSync(new URL(`../../genres/${f}`, import.meta.url), "utf8")));
    expect(parsed.length / files.length).toBeGreaterThan(0.6);
  });
});

describe("模型产出", () => {
  it("接受字符串级、单个天梯；坏的丢弃；只留一条主线", () => {
    const book = parseRealmLadders({ ladders: [
      { name: "修为", form: "cultivation", tiers: ["炼气", "筑基", { name: "金丹", canDo: "御剑千里" }], path: [{ volume: 1, from: "炼气", to: "筑基", breakthroughChapters: [12] }] },
      { name: "法宝品阶", role: "main", tiers: ["法器", "灵器", "宝器"] },
      { name: "坏的", tiers: ["只有一级"] },
    ] }, "written")!;
    expect(book.ladders).toHaveLength(2);
    expect(book.ladders[0]!.role).toBe("main");
    expect(book.ladders[1]!.role).toBe("side");
    expect(book.ladders[0]!.tiers[2]!.canDo).toBe("御剑千里");
    expect(parseRealmLadders({ realmLadder: { name: "x", tiers: ["a", "b"] } }, "deconstructed")!.ladders).toHaveLength(1);
    expect(parseRealmLadders({ nothing: true }, "written")).toBeNull();
  });

  it("渲染有上限，主线全列、副线只列级名、带主角路线", () => {
    const book = parseRealmLadders({ ladders: [
      { name: "修为", tiers: [{ name: "炼气", breakthrough: "灵根 + 功法" }, "筑基", "金丹"], path: [{ volume: 1, from: "炼气", to: "筑基", breakthroughChapters: [12] }] },
      { name: "法宝品阶", role: "side", tiers: ["法器", "灵器"] },
    ] }, "written")!;
    const block = renderRealmLadders(book, 500);
    expect(block).toContain("1. 炼气 — 突破：灵根 + 功法");
    expect(block).toContain("第1卷：炼气 → 筑基（突破章：12）");
    expect(block).toContain("副线 · 法宝品阶：法器 → 灵器");
    expect(block.length).toBeLessThanOrEqual(500);
  });
});

describe("突破识别", () => {
  const ladder = mainLadder(parseRealmLadders({ ladders: [{ name: "修为", tiers: ["炼气", "筑基", "金丹", "元婴"] }] }, "written"))!;

  it("同一句里有角色名 + 突破动词 + 更高一级才算；取最高", () => {
    const text = "林凡盘膝而坐，灵力奔涌。终于，林凡一举突破筑基！三日后，林凡竟又凝结金丹。苏瑶感叹筑基之难。";
    expect(detectBreakthroughs(text, ladder, [{ name: "林凡", current: "炼气" }, { name: "苏瑶", current: "炼气" }]))
      .toEqual([{ name: "林凡", tier: "金丹", evidence: expect.stringContaining("金丹") }]);
  });

  it("不倒退、不误判：提到低于当前的境界或只是谈论境界都不算", () => {
    expect(detectBreakthroughs("林凡回忆当年突破筑基的情形。", ladder, [{ name: "林凡", current: "金丹" }])).toEqual([]);
    expect(detectBreakthroughs("林凡说元婴老怪不好惹。", ladder, [{ name: "林凡", current: "金丹" }])).toEqual([]);
  });

  it("突破记录同章同级幂等", () => {
    const once = applyBreakthrough(null, "修为", "筑基", 12, "林凡突破筑基");
    expect(applyBreakthrough(once, "修为", "筑基", 12, "林凡突破筑基")).toBe(once);
    expect(applyBreakthrough(once, "修为", "金丹", 30, "凝结金丹").history).toHaveLength(2);
  });
});

describe("审校：战力崩坏按天梯对照", () => {
  it("有天梯时维度 4 一定在，并写明按天梯对照；没有天梯不变", async () => {
    const { withRealmDimension } = await import("../agents/continuity.js");
    const without = [{ id: 1, name: "OOC检查", note: "" }];
    expect(withRealmDimension(without, false, "zh")).toBe(without);
    const added = withRealmDimension(without, true, "zh");
    expect(added.map((d) => d.id)).toEqual([1, 4]);
    expect(added[1]!.note).toContain("境界天梯");
    const merged = withRealmDimension([{ id: 4, name: "战力崩坏", note: "原说明" }], true, "zh");
    expect(merged[0]!.note).toBe("原说明；按「境界天梯」对照：不许无故跳级，突破要写出条件与代价，低阶胜高阶要有交代");
  });
});
