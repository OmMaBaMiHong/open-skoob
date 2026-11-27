/**
 * 哪些技能要归档。
 *
 * 背景：天王模板（拆书产出）此前**只在本地磁盘**——图谱里那个 Skill 节点
 * 只有几百字节的描述（实测 462B），而模板本体 novel-skill.json 有 300KB；
 * asset 表里的 blob_key 指的是母本原文，也不是模板。换台机器就没了。
 *
 * 但也不能反过来把内置件全传一遍：genre-* / creation-* 的源在仓库里，
 * 重装就有，存一遍是白花钱。
 */
import { describe, expect, it } from "vitest";
import { isArchivableSkill } from "./skill-archive.js";
import { skillPrefix } from "@skoob/core/db";

describe("哪些技能要归档", () => {
  it("拆书产出的天王模板：要", () => {
    expect(isArchivableSkill("novel-source-honglou-chaojia-430476508a89")).toBe(true);
    expect(isArchivableSkill("novel-source-wuxian-kongbu-ff1f42b1d8ce")).toBe(true);
  });

  it("内置件：不要 —— 源在仓库里，重装就有", () => {
    for (const id of [
      "genre-apocalypse-survival", "creation-worldview", "creation-chapter-write",
      "deslop-zh", "chapter-quality-gate",
    ]) {
      expect(isArchivableSkill(id)).toBe(false);
    }
  });

  it("用户自建的：要 —— 它不在仓库里，丢了就没了", () => {
    expect(isArchivableSkill("my-custom-skill")).toBe(true);
    expect(isArchivableSkill("novel-template.legacy-v1")).toBe(false); // 内置模板前缀
  });
});

describe("归档路径", () => {
  it("内容寻址，不带时间戳 —— skill id 里已经有内容修订号", () => {
    // novel-source-<slug>-<rev12>：同 id 必定同内容，所以不做时间快照，
    // 已经在存储里的直接跳过（与发布器的不可变语义同一条规则）。
    expect(skillPrefix("novel-source-a-abc123")).toBe("skills/novel-source-a-abc123/");
  });

  it("路径不含斜杠拼接错误", () => {
    expect(skillPrefix("x").endsWith("/")).toBe(true);
    expect(skillPrefix("x").startsWith("skills/")).toBe(true);
  });
});
