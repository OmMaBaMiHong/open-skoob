/**
 * 不再单设「黄金三章」（2026-10-01）：每一章的开头都按《小说正文》里同一个开篇标准写，
 * 不分第几章；2026-10-07 老板定稿：首选爆梗/热梗/歇后语/打油诗，原六式降为保底。
 * 英文保留前 5 章付费墙节奏（另在 writer/planner 的英文分支）。
 */
import { describe, it, expect } from "vitest";
import { CREATION_TEMPLATE_LABELS, defaultCreationTemplate } from "../creation-loop/platform-templates.js";
import { getChapterRecapSpec } from "../creation-loop/skill-assembly.js";

it("extracts only the recap section of the selected skill package's outline resource", async () => {
  const outline = "# 章纲\r\n## 章纲标准\r\n仅在章纲里使用。\r\n## 复盘要素\r\n- 原版复盘要求。\r\n## 章摘要口径\r\n仅在章摘要里使用。";
  expect(await getChapterRecapSpec(undefined, outline)).toBe("- 原版复盘要求。");
});

describe("开篇规范：每章同一个特性开场标准", () => {
  it("没有单独的黄金三章 / 黄金一章模板", () => {
    expect(Object.keys(CREATION_TEMPLATE_LABELS)).not.toContain("golden-three");
    expect(Object.keys(CREATION_TEMPLATE_LABELS)).not.toContain("golden-first");
  });
  it("《小说正文》对每一章都要求特性开场：首选七类（含古诗词词曲/口头禅/墓志铭/对联），六式保底", () => {
    const body = defaultCreationTemplate("chapter_write");
    expect(body).toContain("**① 特性开场（黄金一句）**");
    expect(body).toContain("每一章同一标准，不分第几章");
    expect(body).toContain("**网络爆梗/热梗**");
    expect(body).toContain("前 300 字");
    expect(body).toContain("接住上一章章尾的钩子");
    // 黄金一句硬约束：首选七类 + 保底六式 + 带入环境/人物/冲突
    expect(body).toContain("第一句优先从首选七类里挑，直接套在主角处境上");
    expect(body).toContain("保底六式（首选套不出才退）");
    expect(body).toContain("环境、人物、背景、剧情冲突至少占两项");
    // 2026-10-07 扩类：古诗词/词/曲、口头禅、墓志铭/祭文体、对联/对子
    expect(body).toContain("**古诗词/词/曲**");
    expect(body).toContain("**口头禅**");
    expect(body).toContain("**墓志铭/祭文体**");
    expect(body).toContain("**对联/对子**");
  });
});
