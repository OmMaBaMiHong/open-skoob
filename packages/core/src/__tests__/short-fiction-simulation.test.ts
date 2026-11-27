import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ShortFictionOutlineAgent,
  ShortFictionOutlineReviewerAgent,
  ShortFictionOutlineReviserAgent,
  ShortFictionWriterAgent,
  ShortFictionDraftReviewerAgent,
  ShortFictionDraftReviserAgent,
  ShortFictionPackagingAgent,
  parseShortFictionBatchDraft,
} from "../agents/short-fiction.js";
import { runShortFictionProduction } from "../pipeline/short-fiction-runner.js";

const CH = 12;
const DRAFT_MD = `
=== SHORT_FICTION_TITLE ===
电梯多一层
${Array.from({ length: CH }, (_, i) => `=== CHAPTER ${i + 1} TITLE ===
第${i + 1}章
=== CHAPTER ${i + 1} CONTENT ===
${"深夜的电梯停在不存在的十三层，门开了。".repeat(20)}`).join("\n")}
`;
const OUTLINE_MD = "## 十二章方案\n主角被压住的链路、升级与反转。";

function ctx(projectRoot: string) {
  return { client: { provider: "openai" } as never, model: "fake", projectRoot };
}
function runtimes(projectRoot: string) {
  const c = ctx(projectRoot);
  return { planner: c, outlineReview: c, writer: c, draftReview: c, revise: c, package: c };
}

describe("short fiction world-simulation hook", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "skoob-shortsim-")); });
  afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

  function stubAllAgents(outline = OUTLINE_MD) {
    vi.spyOn(ShortFictionOutlineAgent.prototype, "createOutline").mockResolvedValue({
      storyTitle: "电梯多一层", rawContent: outline,
    });
    vi.spyOn(ShortFictionOutlineReviewerAgent.prototype, "reviewOutline").mockResolvedValue("outline ok");
    vi.spyOn(ShortFictionOutlineReviserAgent.prototype, "reviseOutline").mockResolvedValue({
      storyTitle: "电梯多一层", rawContent: outline,
    });
    const draft = parseShortFictionBatchDraft(DRAFT_MD, { expectedChapters: CH });
    vi.spyOn(ShortFictionWriterAgent.prototype, "writeDraft").mockResolvedValue(draft);
    vi.spyOn(ShortFictionDraftReviewerAgent.prototype, "reviewDraft").mockResolvedValue("looks fine");
    vi.spyOn(ShortFictionDraftReviserAgent.prototype, "reviseDraft").mockResolvedValue(draft);
    vi.spyOn(ShortFictionPackagingAgent.prototype, "generatePackage").mockResolvedValue({
      title: "电梯多一层", intro: "钩子", sellingPoints: ["反转"], coverPrompt: "", rawContent: "",
    });
    return draft;
  }

  it("runs the hook once after the outline, persists the material and injects it into the writer prompt", async () => {
    stubAllAgents();
    const writeDraft = vi.mocked(ShortFictionWriterAgent.prototype.writeDraft);
    const hook = vi.fn(async (input: { direction: string; outlineMarkdown: string }) =>
      `推演素材：基于《${input.outlineMarkdown.slice(0, 6)}》的 24 轮冲突走向`);

    const result = await runShortFictionProduction({
      projectRoot: root, direction: "恐怖短篇", storyId: "elevator",
      chapterCount: CH, charsPerChapter: 1000, cover: false, runtimes: runtimes(root),
      preWriteSimulation: hook,
    });

    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0]![0]).toMatchObject({ direction: "恐怖短篇" });
    // 注入写手的是定稿大纲（v002），不是原始方向
    expect(hook.mock.calls[0]![0].outlineMarkdown).toContain("十二章方案");
    expect(writeDraft.mock.calls[0]![0].simulationMaterial).toContain("推演素材");
    await expect(access(join(root, "shorts", "elevator", "sim", "material.md"))).resolves.toBeUndefined();
    expect(result.simulationMaterialPath).toContain("sim/material.md");
  });

  it("reuses the saved material on resume instead of re-running the simulation", async () => {
    stubAllAgents();
    await mkdir(join(root, "shorts", "elevator", "outline"), { recursive: true });
    await writeFile(join(root, "shorts", "elevator", "outline", "v002.md"), OUTLINE_MD, "utf-8");
    await mkdir(join(root, "shorts", "elevator", "sim"), { recursive: true });
    await writeFile(join(root, "shorts", "elevator", "sim", "material.md"), "既有推演素材", "utf-8");
    const hook = vi.fn(async () => "不应该再次推演");

    await runShortFictionProduction({
      projectRoot: root, direction: "恐怖短篇", storyId: "elevator",
      chapterCount: CH, charsPerChapter: 1000, cover: false, runtimes: runtimes(root),
      preWriteSimulation: hook,
    });

    expect(hook).not.toHaveBeenCalled();
    const final = await readFile(join(root, "shorts", "elevator", "final", "short-story.json"), "utf-8");
    expect(final).toContain("电梯多一层");
  });

  it("fails the run (no silent skip) when the simulation hook throws", async () => {
    stubAllAgents();
    await expect(runShortFictionProduction({
      projectRoot: root, direction: "恐怖短篇", storyId: "elevator",
      chapterCount: CH, charsPerChapter: 1000, cover: false, runtimes: runtimes(root),
      preWriteSimulation: async () => { throw new Error("推演引擎超时"); },
    })).rejects.toThrow(/推演引擎超时/);

    const status = JSON.parse(await readFile(join(root, "shorts", "elevator", "status.json"), "utf-8"));
    expect(status.status).toBe("failed");
  });
});
