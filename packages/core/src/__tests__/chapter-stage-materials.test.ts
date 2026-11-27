import { expect, it } from "vitest";
import { currentChapterStageMaterials, withChapterStageMaterials, type ChapterStageMaterials } from "../agents/chapter-stage-materials.js";
import { readBookLanguage, readGenreProfile } from "../agents/rules-reader.js";
import { loadWritingAgentSkill, renderWritingAgentPrompt } from "../agents/prompt-skills.js";
import { appendPromptPackGuidance, loadPromptPackPrompt } from "../skills/prompt-pack.js";

function snapshot(label: string, language?: "zh" | "en"): ChapterStageMaterials {
  return { projectRoot: "/chapter-materials-test", genreId: "other",
    genre: { profile: { name: label, language: "en" }, body: `${label} rules` } as never,
    book: { dir: "/chapter-materials-test/books/book", language },
    reviewer: { step: "reviewer-en", body: `## 职责\n${label}\n## 规范\n{{GENRE_NAME}}\n## 输出\n审稿` },
    prompt: { promptId: "longform.auditor", source: "project", content: `${label} pack` },
  };
}

it("real stage readers consume the exact captured inputs across async work and restore the outer scope", async () => {
  const outer = snapshot("outer", "zh");
  await withChapterStageMaterials(outer, async () => {
    expect(await readGenreProfile(outer.projectRoot, "other")).toBe(outer.genre);
    const values = await Promise.all(["first", "second"].map(label => withChapterStageMaterials(snapshot(label), async () => {
      await Promise.resolve();
      const genre = await readGenreProfile(outer.projectRoot, "other");
      // Captured undefined must not trigger a later metadata read.
      expect(await readBookLanguage(outer.book!.dir)).toBeUndefined();
      expect(loadWritingAgentSkill("reviewer-en")).toContain(label);
      expect(renderWritingAgentPrompt("reviewer-en", { inject: { GENRE_NAME: genre.profile.name } })).toContain(label);
      expect(await appendPromptPackGuidance("base", { projectRoot: outer.projectRoot, promptId: "longform.auditor" })).toContain(`${label} pack`);
      return genre.profile.name;
    })));
    expect(values).toEqual(["first", "second"]);
    expect(await readBookLanguage(outer.book!.dir)).toBe("zh");
    expect(currentChapterStageMaterials()).toBe(outer);
    expect((await loadPromptPackPrompt({ projectRoot: outer.projectRoot, promptId: "longform.reviser" })).source).toBe("builtin");
  });
  expect(currentChapterStageMaterials()).toBeUndefined();
  expect((await loadPromptPackPrompt({ projectRoot: outer.projectRoot, promptId: "longform.auditor" })).content).not.toContain("outer pack");
  expect(loadWritingAgentSkill("reviewer-en")).not.toContain("outer\n");
});

it("renders a loaded reviewer body without stripping its Markdown policy block again", () => {
  const raw = "---\ntitle: Reviewer\n---\n---\nImportant retained review policy\n---\n## 职责\n审稿\n## 规范\n{{GENRE_NAME}}\n## 输出\n审稿结果\n";
  const body = loadWritingAgentSkill("reviewer-en", { override: () => raw });
  const inject = { GENRE_NAME: "literal $& / $1" };
  const expected = renderWritingAgentPrompt("reviewer-en", { override: () => raw, inject });
  expect(expected).toContain("Important retained review policy");
  withChapterStageMaterials({ ...snapshot("frozen"), reviewer: { step: "reviewer-en", body } }, () => {
    const rendered = renderWritingAgentPrompt("reviewer-en", { inject });
    expect(rendered).toBe(expected);
    expect(rendered).toContain("literal $& / $1");
    expect(() => renderWritingAgentPrompt("reviewer-en")).toThrow("{{GENRE_NAME}} 没有注入值");
    const explicit = "## 职责\n明确覆盖\n## 规范\n{{GENRE_NAME}}\n## 输出\n结果";
    expect(renderWritingAgentPrompt("reviewer-en", { override: () => explicit, inject })).toBe(explicit.replace("{{GENRE_NAME}}", () => inject.GENRE_NAME));
  });
});
