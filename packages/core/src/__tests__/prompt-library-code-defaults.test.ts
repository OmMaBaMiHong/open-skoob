import { expect, it } from "vitest";
import { codeDefaultContent, withCodeDefaults, type PromptLibrary } from "../creation-loop/prompt-library.js";

const tpl = (id: string, step: string, content: string, extra: Record<string, unknown> = {}) =>
  ({ id, business: "writing", step, name: id, description: "", content, tags: [], enabled: true, isDefault: id === `writing-${step}`, ...extra }) as PromptLibrary["templates"][number];

it("un-edited default and strategy templates follow the latest code; edited ones stay; retired steps are dropped", () => {
  const code = codeDefaultContent("writing", "chapter_write")!;
  const lib: PromptLibrary = {
    templates: [
      tpl("writing-chapter_write", "chapter_write", "很久以前拷贝进库的旧版正文规范"),
      tpl("writing-outline-mystery", "outline", "旧大纲\n\n补充结构策略：悬疑追索"),
      tpl("writing-worldview", "worldview", "作者在后台改过的世界观规范", { customized: true }),
      tpl("writing-golden-first", "golden-first", "已下线的黄金一章"),
    ],
    routes: [],
    agents: [{ id: "agent-writing-golden-first", business: "writing", step: "golden-first", name: "x", description: "", systemPrompt: "x", enabled: true }],
  };
  const out = withCodeDefaults(lib);
  expect(out.templates.find(t => t.id === "writing-chapter_write")!.content).toBe(code);
  expect(out.templates.find(t => t.id === "writing-outline-mystery")!.content).toBe(`${codeDefaultContent("writing", "outline")}\n\n补充结构策略：悬疑追索`);
  expect(out.templates.find(t => t.id === "writing-worldview")!.content).toBe("作者在后台改过的世界观规范");
  expect(out.templates.some(t => t.step === "golden-first")).toBe(false);
  expect(out.agents).toHaveLength(0);
  expect(code).toContain("标题之后的第一句正文必须采用黄金一句");
});
