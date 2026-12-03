import type { BookPersistence, CreationLoopStartInput } from "@skoob/core";

/** Read actual book assets. Never regenerate or materialize files during adoption. */
export async function readLegacyContinuation(
  bookId: string,
  loopId: string,
  persistence: BookPersistence,
  /**
   * 保留这本书原来的运行配置（策略 / 母本 / 图谱 / 仿真目录 / 审批策略）。
   * 老书接续不传（它们本来就没有这些）；支线拉出、支线并入重建流程时必须传，否则仿真书会降级成快速模式、丢母本参考。
   */
  options?: { readonly preserveRuntime?: boolean },
): Promise<CreationLoopStartInput> {
  const config = await persistence.loadBook(bookId);
  if (!config) throw new Error("作品不存在");
  const files = await persistence.listFiles(bookId);
  const read = async (path: string) => (await persistence.readFile(bookId, path)) ?? "";
  const intentPath = files.includes("story/author_intent.md") ? "story/author_intent.md" : "story/brief.md";
  const intent = await read(intentPath);
  if (!intent.trim()) throw new Error("缺少已有创作意图，请先在对话中补充作品设定。");
  const steps: NonNullable<CreationLoopStartInput["restoredSteps"]>[number][] = [
    { id: "intent", output: { intent: { title: config.title, instruction: intent, platform: config.platform, language: config.language, targetChapters: config.targetChapters, chapterWordCount: config.chapterWordCount, genreId: config.genre } }, sourceFiles: [intentPath] },
  ];
  const [storyFrame, bookRules, volumeMap, pendingHooks, synopsisFile, chapters] = await Promise.all([
    read("story/outline/story_frame.md"), read("story/book_rules.md"), read("story/outline/volume_map.md"),
    read("story/pending_hooks.md"), read("story/synopsis.md"), persistence.listChapters(bookId),
  ]);
  const synopsis = synopsisFile || intent.match(/【简介[^】]*】\s*([\s\S]*?)(?=\n【|$)/)?.[1]?.trim() || intent;
  if (storyFrame.trim()) {
    steps.push({ id: "worldview", output: { storyFrame, bookRules }, sourceFiles: ["story/outline/story_frame.md", ...(bookRules ? ["story/book_rules.md"] : [])] });
    steps.push({ id: "title_synopsis", output: { title: config.title, synopsis }, sourceFiles: [synopsisFile ? "story/synopsis.md" : intentPath] });
    if (volumeMap.trim()) {
      const rolePaths = files.filter(p => /^story\/roles\/.+\.md$/.test(p));
      const roles = await Promise.all(rolePaths.map(async path => ({ name: path.split("/").at(-1)!.replace(/\.md$/, ""), tier: path.includes("/主要角色/") ? "major" : "minor", content: await read(path) })));
      steps.push({ id: "outline", output: { volumeMap, pendingHooks, roles }, sourceFiles: ["story/outline/volume_map.md", ...rolePaths, ...(pendingHooks ? ["story/pending_hooks.md"] : [])] });
    }
  }
  const written = chapters.filter(ch => ch.objectPath && ch.meta.wordCount > 0).sort((a, b) => a.meta.number - b.meta.number);
  if (written.length && steps.length < 4) throw new Error("已有正文的基础档案不完整，请先补齐世界观与全书大纲再接续。");
  for (const [index, chapter] of written.entries()) {
    if (chapter.meta.number !== index + 1) throw new Error("章节索引不连续，请先修复缺失章节，避免覆盖已有正文。");
    const needsReview = index === written.length - 1 && chapter.meta.status === "ready-for-review";
    const content = needsReview ? await read(chapter.objectPath) : undefined;
    if (needsReview && !content?.trim()) throw new Error(`第 ${chapter.meta.number} 章正文暂时读取失败，请稍后重试。`);
    const outlinePath = `story/runtime/chapter-${String(chapter.meta.number).padStart(4, "0")}.plan.md`;
    const memo = await read(outlinePath);
    // 已确认的历史章节权威正文保存在 chapters/ 真相源中，不再向工作流计划重复塞入几百章全文。
    steps.push({
      id: `chapter_write-${chapter.meta.number}`,
      output: {
        ...(needsReview ? { content } : {}),
        title: chapter.meta.title,
        wordCount: chapter.meta.wordCount,
      },
      ...(memo ? { chapterOutline: { path: outlinePath, memo } } : {}),
      sourceFiles: [chapter.objectPath],
      requiresReview: needsReview,
    });
  }
  // No new generation in this request. For foundation-only books stop at the last imported review.
  if (!written.length) steps[steps.length - 1] = { ...steps[steps.length - 1]!, requiresReview: true };
  const statePaths = ["story/current_state.md", "story/chapter_summaries.md", "story/pending_hooks.md"];
  const continuationContext = written.length ? (await Promise.all(statePaths.map(async path => `${path}\n${await read(path)}`))).join("\n\n") : "";
  const runtime = options?.preserveRuntime ? config as unknown as {
    creationLoop?: { strategy?: string; approvalPolicy?: string };
    templateIds?: unknown; tianyanGraphId?: unknown; tianyanSimDir?: unknown;
  } : null;
  return { loopId, bookId, platform: config.platform, language: config.language ?? "zh",
    inspiration: intent, genreId: config.genre, style: "",
    templateIds: Array.isArray(runtime?.templateIds) ? runtime!.templateIds.filter((id): id is string => typeof id === "string") : [],
    targetChapters: config.targetChapters, chapterWordCount: config.chapterWordCount,
    strategy: runtime?.creationLoop?.strategy === "simulate" ? "simulate" : "fast",
    approvalPolicy: runtime?.creationLoop?.approvalPolicy === "auto" ? "auto" : "review",
    ...(typeof runtime?.tianyanGraphId === "string" ? { tianyanGraphId: runtime.tianyanGraphId } : {}),
    ...(typeof runtime?.tianyanSimDir === "string" ? { tianyanSimDir: runtime.tianyanSimDir } : {}),
    restoredSteps: steps, continuationContext };
}
