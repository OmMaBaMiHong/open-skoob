import { describe, expect, it } from "vitest";
import { ACCEPT_SCORE, rankNames, type NameCandidate } from "./novel-source-names.js";

const c = (name: string, extra: Partial<NameCandidate> = {}): NameCandidate => ({ id: `entity:${name}`, name, kind: "角色", aliases: [], weight: 0, ...extra });
const book = [c("吕阳", { weight: 100 }), c("刘信", { weight: 90 }), c("清尘仙子"), c("赵旭河"), c("万乘御龙飞升宝卷", { kind: "功法" }), c("玉素真", { aliases: ["玉师姐"] })];

describe("母本里按名字找（语音输入容错）", () => {
  it("同音错字直接对上", () => {
    const [best] = rankNames("吕杨", book);
    expect(best).toMatchObject({ candidate: { name: "吕阳" }, by: "拼音相近" });
    expect(best!.score).toBeGreaterThanOrEqual(ACCEPT_SCORE);
  });

  it("只说半个名字也能对上", () => {
    const [best] = rankNames("清尘", book);
    expect(best).toMatchObject({ candidate: { name: "清尘仙子" }, by: "名字包含" });
    expect(best!.score).toBeGreaterThanOrEqual(ACCEPT_SCORE);
  });

  it("别名与原名", () => {
    expect(rankNames("玉师姐", book)[0]).toMatchObject({ candidate: { name: "玉素真" }, by: "别名" });
    expect(rankNames("刘信", book)[0]).toMatchObject({ candidate: { name: "刘信" }, by: "原名", score: 1 });
  });

  it("功法名打错一个字仍能对上", () => {
    const [best] = rankNames("万乘御龙飞升宝典", book);
    expect(best!.candidate.name).toBe("万乘御龙飞升宝卷");
    expect(best!.score).toBeGreaterThanOrEqual(ACCEPT_SCORE);
  });

  it("毫不相干的说法：不硬凑，交给候选/语义", () => {
    const ranked = rankNames("海中水", book);
    expect(ranked[0]?.score ?? 0).toBeLessThan(ACCEPT_SCORE);
  });
});
