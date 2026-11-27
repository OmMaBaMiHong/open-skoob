import type {
  CreationLoopStepExecution,
  CreationLoopStepHandler,
} from "./service.js";

/** 按作者意见改写意图卡（studio 注入，走作者自己的创作模型）。 */
export type IntentReviser = (request: {
  readonly bookId: string;
  readonly previous: { readonly title: string; readonly instruction: string; readonly coreConflict?: string };
  readonly feedback: string;
  readonly genreId: string;
  readonly signal: AbortSignal;
}) => Promise<{ readonly title: string; readonly instruction: string; readonly coreConflict?: string }>;

let reviser: IntentReviser | null = null;

export function setIntentReviser(next: IntentReviser | null): void {
  reviser = next;
}

/**
 * 七步第①步:意图卡(intent)。
 *
 * 长篇统一架构:建书意图(propose_action 草稿)由书流程驱动——意图生成时
 * 建书落 pending 状态,确认动作(流水线→start→advance→意图确认→世界观)
 * 在 studio server 的 create_book 确认分支完成;intent 步的产出即意图内容。
 * 状态唯一在书(/books/:id creationLoop),会话只展示。
 *
 * 第一次不重复调用 LLM,直接把确认卡内容落盘为结构化意图输出。
 * 作者「重新生成」并给了意见时,按意见改写**上一版**（不是建书时冻结的那张）——
 * 以前这里无视意见、原样重写初版,重新生成三次产出逐字节相同。
 */
export function createIntentHandler(): CreationLoopStepHandler {
  return async (execution) => {
    const intentCard = typeof execution.input.intentCard === "object"
      ? execution.input.intentCard as { title?: unknown; instruction?: unknown; coreConflict?: unknown }
      : undefined;
    const title = typeof intentCard?.title === "string" && intentCard.title.trim()
      ? intentCard.title.trim()
      : "";
    const instruction = typeof intentCard?.instruction === "string" && intentCard.instruction.trim()
      ? intentCard.instruction.trim()
      : (typeof execution.input.inspiration === "string" ? execution.input.inspiration : "");
    const coreConflict = typeof intentCard?.coreConflict === "string" && intentCard.coreConflict.trim()
      ? intentCard.coreConflict.trim()
      : "";
    if (!title && !instruction) {
      throw new Error("Creation Loop intent step requires a confirmed intent card (title or instruction).");
    }
    const feedback = execution.reviewFeedback?.trim();
    if (feedback) {
      // 在上一版的基础上改：连续重新生成是逐次迭代，不是每次回到初版。
      const previousIntent = (execution.previousOutput?.intent ?? {}) as { title?: unknown; instruction?: unknown; coreConflict?: unknown };
      const previous = {
        title: typeof previousIntent.title === "string" && previousIntent.title.trim() ? previousIntent.title.trim() : title,
        instruction: typeof previousIntent.instruction === "string" && previousIntent.instruction.trim() ? previousIntent.instruction.trim() : instruction,
        ...(typeof previousIntent.coreConflict === "string" && previousIntent.coreConflict.trim()
          ? { coreConflict: previousIntent.coreConflict.trim() }
          : coreConflict ? { coreConflict } : {}),
      };
      if (!reviser) throw new Error("意图卡改写未装配（studio 未注入 IntentReviser），无法按意见重新生成。");
      const revised = await reviser({
        bookId: String(execution.input.bookId ?? ""),
        previous,
        feedback,
        genreId: typeof execution.input.genreId === "string" ? execution.input.genreId : "",
        signal: execution.context.signal,
      });
      const output = {
        intent: {
          title: revised.title.trim() || previous.title,
          instruction: revised.instruction.trim(),
          coreConflict: revised.coreConflict?.trim() || undefined,
          revisedFromFeedback: feedback,
          platform: execution.input.platform,
          language: execution.input.language,
          targetChapters: execution.input.targetChapters,
          chapterWordCount: execution.input.chapterWordCount,
          genreId: execution.input.genreId,
        },
      };
      const artifact = await execution.context.artifacts.write({
        workflowId: execution.context.workflowId,
        stepId: execution.context.stepId,
        artifactId: `${execution.context.stepId}-result`,
        kind: "creation-loop-intent",
        schemaVersion: 1,
        relativePath: `${execution.context.stepId}.json`,
        content: `${JSON.stringify(output, null, 2)}\n`,
        overwrite: true,
      });
      return { artifacts: [artifact], output };
    }
    // 意图卡三选一:调用 server 注入的 titleCandidates 回调(LLM)生成 3 个候选书名。
    // 用户确认时前端 A/B/C 三选一,review 端点把选中书名写回 output.title。
    let titleCandidates: string[] = [];
    const candidatesFn = typeof execution.input.titleCandidates === "function"
      ? execution.input.titleCandidates as (instruction: string, genre: string) => Promise<string[]>
      : undefined;
    if (candidatesFn && instruction) {
      try {
        const genre = typeof execution.input.genreId === "string" ? execution.input.genreId : "";
        const generated = await candidatesFn(instruction, genre);
        if (Array.isArray(generated)) {
          titleCandidates = [...new Set(generated.map((t) => String(t).trim()).filter(Boolean))].slice(0, 3);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[creation-loop] title candidates skipped: ${message}`);
      }
    }
    // 首候选作为默认选中书名(用户确认时可改选;worldview 参考确认书名)。
    const effectiveTitle = title && title !== "未命名" ? title : (titleCandidates[0] ?? (title || "未命名"));
    const output = {
      intent: {
        title: effectiveTitle,
        ...(titleCandidates.length > 0 ? { titleCandidates } : {}),
        instruction,
        coreConflict: coreConflict || undefined,
        platform: execution.input.platform,
        language: execution.input.language,
        targetChapters: execution.input.targetChapters,
        chapterWordCount: execution.input.chapterWordCount,
        genreId: execution.input.genreId,
      },
    };
    const artifact = await execution.context.artifacts.write({
      workflowId: execution.context.workflowId,
      stepId: execution.context.stepId,
      artifactId: `${execution.context.stepId}-result`,
      kind: "creation-loop-intent",
      schemaVersion: 1,
      relativePath: `${execution.context.stepId}.json`,
      content: `${JSON.stringify(output, null, 2)}\n`,
      overwrite: true,
    });
    return { artifacts: [artifact], output };
  };
}
