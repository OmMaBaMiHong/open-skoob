/**
 * 书级导演手册：推演出来的行动线由正文来验证——写进去的记采纳（糖），久未使用的记未采纳（罚），
 * FAIL 累计成死路；下一场仿真开局渲染进世界指导。零 LLM。
 */
import { describe, expect, it } from "vitest";
import { absorbRun, coverage, emptyHandbook, renderDirectorHandbook, scoreChapter, DIRECTOR_LIMITS } from "../agent-memory/director.js";
import { distillSimulationRun } from "../agent-memory/digest.js";

const run = (id: string, claims: string[], fails: string[] = []) => distillSimulationRun({
  agent_configs: [{ name: "宁王" }],
  board_log: [
    ...claims.map(text => ({ agent_name: "宁王", kind: "CLAIM", text })),
    ...fails.map(text => ({ agent_name: "宁王", kind: "FAIL", text })),
  ],
}, { runId: id, stage: "chapter" });

describe("导演手册", () => {
  it("FAIL 累计成死路，相似的算同一条", () => {
    let handbook = absorbRun(emptyHandbook(), run("r1", [], ["公开逼问兵部毫无水花"]));
    handbook = absorbRun(handbook, run("r2", [], ["公开逼问兵部依旧毫无水花"]));
    expect(handbook.deadEnds).toHaveLength(1);
    expect(handbook.deadEnds[0]!.count).toBe(2);
  });

  it("行动线写进正文记采纳；久未使用记未采纳；同一章只判一次", () => {
    let handbook = absorbRun(emptyHandbook(), run("r1", ["以观星为名试探京西大营调防", "联络漕帮夺取粮道"]));
    const chapter = "宁王以观星为名夜登高台，借机试探京西大营的调防虚实。";
    expect(coverage("以观星为名试探京西大营调防", chapter)).toBeGreaterThanOrEqual(DIRECTOR_LIMITS.adoptionCoverage);
    handbook = scoreChapter(handbook, 1, chapter);
    expect(handbook.adopted.map(e => e.text)).toEqual(["以观星为名试探京西大营调防"]);
    expect(handbook.pending.map(e => e.text)).toEqual(["联络漕帮夺取粮道"]);
    expect(scoreChapter(handbook, 1, chapter)).toBe(handbook);
    for (let n = 2; n <= 1 + DIRECTOR_LIMITS.ignoreAfterChecks; n += 1) handbook = scoreChapter(handbook, n, "别的情节");
    expect(handbook.ignored.map(e => e.text)).toEqual(["联络漕帮夺取粮道"]);
    expect(handbook.pending).toEqual([]);
  });

  it("渲染：采纳的方向、死路、未采纳的方向，有上限", () => {
    let handbook = absorbRun(emptyHandbook(), run("r1", ["以观星为名试探京西大营调防"], ["公开逼问兵部毫无水花"]));
    handbook = scoreChapter(handbook, 1, "以观星为名试探京西大营调防");
    const block = renderDirectorHandbook(handbook, 300);
    expect(block).toContain("作者采纳过的方向");
    expect(block).toContain("已证伪的死路");
    expect(block.length).toBeLessThanOrEqual(300);
    expect(renderDirectorHandbook(emptyHandbook())).toBe("");
  });
});
