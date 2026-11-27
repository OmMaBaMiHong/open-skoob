import { describe, expect, it } from "vitest";
import { validateSkillPackage } from "../skills/skill-package.js";
import { parseSkillManifest } from "../skills/external-loader.js";

const md = (body = "读取当前小说，分析反派目标并引用章节原文。", header = "name: antagonist-analysis\ndescription: 分析小说反派并引用原文") => `---\n${header}\n---\n${body}\n`;
const files = (body?: string) => [{ path: "SKILL.md", content: md(body) }];

describe("general skill packages", () => {
  it("rejects a metadata-only skill with no usable instructions", () => {
    for (const body of ["", " \n\t"]) {
      expect(validateSkillPackage({ files: files(body) }).issues).toContainEqual(expect.objectContaining({ code: "INVALID_MANIFEST", path: "SKILL.md" }));
    }
  });
  it("loads a standard instruction-only package without requiring private Skoob fields", () => {
    const result = validateSkillPackage({ files: files() });
    expect(result.valid).toBe(true); expect(result.manifest).toMatchObject({ id: "antagonist-analysis", whenToUse: "分析小说反派并引用原文" });
    expect(parseSkillManifest(md())).toMatchObject({ id: "antagonist-analysis", whenToUse: "分析小说反派并引用原文" });
    expect(result.scripts).toEqual([]); expect(result.packageHash).toMatch(/^[a-f0-9]{64}$/);
  });
  it("handles CRLF and international resource paths without changing saved bytes", () => {
    const input = { files: [{ path: "SKILL.md", content: md("按[反派表](<references/反派 表.md>)分析。运行 scripts/统计.py").replaceAll("\n", "\r\n") },
      { path: "references/反派 表.md", content: "目标、行动、代价。" }, { path: "scripts/统计.py", content: "print('角色')\n" }] };
    const result = validateSkillPackage(input, { availableTools: ["workspace_exec"] });
    expect(result.valid).toBe(true); expect(result.scripts).toEqual([{ path: "scripts/统计.py", runtime: "python" }]);
    expect(result.files.find(f => f.path === "SKILL.md")?.content).toContain("\r\n");
    expect(validateSkillPackage({ files: [...input.files].reverse() }).packageHash).toBe(result.packageHash);
  });
  it("rejects missing references, traversal, duplicate normalized paths and missing SKILL.md", () => {
    expect(validateSkillPackage({ files: files("运行 scripts/missing.py") }).issues).toContainEqual(expect.objectContaining({ code: "MISSING_RESOURCE" }));
    expect(validateSkillPackage({ files: files("读取[凭据](../secret.txt)") }).valid).toBe(false);
    expect(validateSkillPackage({ files: files("读取[凭据](file:///etc/passwd)") }).valid).toBe(false);
    expect(validateSkillPackage({ files: [...files(), { path: "../secret", content: "x" }] }).valid).toBe(false);
    expect(validateSkillPackage({ files: [...files(), { path: "references/e\u0301.md", content: "a" }, { path: "references/é.md", content: "b" }] }).valid).toBe(false);
    expect(validateSkillPackage({ files: [{ path: "readme.md", content: "无Skill" }] }).valid).toBe(false);
  });
  it("rejects malformed metadata and reports unavailable declared tools without granting permissions", () => {
    const spoofed = parseSkillManifest(md("说明", `name: analyze\ndescription: test\nassetId: '99'\nversion: 999\npackageHash: '${"a".repeat(64)}'`));
    expect(spoofed.assetId).toBeUndefined(); expect(spoofed.version).toBeUndefined(); expect(spoofed.packageHash).toBeUndefined();
    for (const header of ["name: bad--name\ndescription: test", "name: BadName\ndescription: test", "name: ok", "name: ok\nname: duplicate\ndescription: test"]) {
      expect(validateSkillPackage({ files: [{ path: "SKILL.md", content: md("说明", header) }] }).valid).toBe(false);
    }
    const input = { files: [{ path: "SKILL.md", content: md("分析", "name: analyze\ndescription: test\nallowed-tools: workspace_exec image_generate") }] };
    expect(validateSkillPackage(input, { availableTools: ["workspace_exec"] }).issues).toContainEqual(expect.objectContaining({ code: "TOOL_UNAVAILABLE", path: "SKILL.md" }));
    expect(validateSkillPackage(input, { availableTools: ["workspace_exec", "image_generate"] }).valid).toBe(true);
  });
  it("keeps the legacy display name while validating its stable id and hashes resource changes", () => {
    expect(parseSkillManifest(md("分析", "id: antagonist-analysis\nname: 反派分析\ndescription: 分析反派\nwhenToUse: 小说分析"))).toMatchObject({ id: "antagonist-analysis", name: "反派分析", whenToUse: "小说分析" });
    const a = { files: [...files("阅读 [规则](references/rules.md)。"), { path: "references/rules.md", content: "原文依据" }] };
    const b = { files: [...a.files.slice(0, 1), { path: "references/rules.md", content: "人物关系" }] };
    expect(validateSkillPackage(a).packageHash).not.toBe(validateSkillPackage(b).packageHash);
  });
});
