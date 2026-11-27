import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  REVIEW_EVIDENCE_SPECIALISTS, ReviewEvidencePayloadJsonSchema, createReviewEvidenceSnapshot, validateReviewEvidencePayload,
  type ReviewEvidenceExecution, type ReviewEvidencePort, type ReviewEvidenceReview, type ReviewEvidenceSnapshot,
  type ReviewEvidenceSpecialist, type SkoobNativeModel,
} from "@skoob/core";
import { buildDelegatedTaskSpec } from "./context.js";
import type { DelegationService } from "./service.js";
import { resolveNativeRequestOptions, type NativeParentDefaults } from "./request-options.js";

export interface ReviewEvidencePortOptions {
  ownerId: string;
  bookId: string;
  selected: { service: string; model: SkoobNativeModel; apiKey: string };
  parentDefaults?: NativeParentDefaults;
  service: DelegationService;
  assertActive(execution: ReviewEvidenceExecution): Promise<void>;
}

const readArgs = z.object({
  sourceId: z.string().min(1), offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(12000).default(4000),
  query: z.string().min(1).max(12000).optional(),
}).strict();
const providedSourceIds = ["systemPrompt", "userPrompt"] as const;
const specialties: Record<ReviewEvidenceSpecialist, string> = {
  "character-timeline": "只核对人物行为、人物知情边界和事件时间线与原文明示约束之间的可证矛盾；其他审稿维度由原主审负责。",
  "hooks-outline": "只核对伏笔的明确依赖或回收条件、本章已确认章纲和备忘中的明示约束是否与正文存在可证矛盾；其他审稿维度由原主审负责。",
};
const systemPrompt = `你是 Skoob 原审稿步骤的独立证据核对员。只读取本次冻结的证据源，原作品不能被修改。
context.providedSources 已完整提供原 systemPrompt（审查标准）和 userPrompt（待审素材），请直接使用，不需要再分页重读。原标准保留全部保护约束供参考，你只执行 task 指定的专长，不逐项重做原主审的全维度审稿；其他来源仅在本专长的具体疑点需要补证时查阅。
保护用户原意、已确认意图、明确禁改项、正文目标、人物与视角锁定。只报告明示约束与原文事实之间可证的矛盾；不能从意图扩写隐含硬动作。核对动作或达成目标不自动规定某种呈现或执行方式，只有原文明示的要求可当硬约束。合理回忆或没有描写某个动作，本身不构成人物信息越界。
解释歧义放入 disagreements；非本专长的缺档不作为问题，missing 只记录影响当前具体核对的必要证据缺项。允许 observations 为空数组；分工核对完成即可 yield，不为凑观察继续查找。
只交 observations、missing、disagreements；不交 passed、score、最终审稿结论或改稿指令。源内原审稿输出格式只是参考，你的交付遵守本任务 schema。
每条观察附带支持矛盾的精确短引文。用 skoob_read_evidence 的 query 定位同一 sourceId 中的原文字面片段，直接采用返回的 sourceId/sha256/start/end/quote；start/end 是 UTF-16 位置，end 不包含在引文中，不能猜测偏移量。通过 yield 提交满足 schema 的对象。`;

function frozenSnapshot(snapshot: ReviewEvidenceSnapshot, bookId: string): ReviewEvidenceSnapshot {
  if (snapshot.schemaVersion !== 1 || snapshot.bookId !== bookId || !Number.isSafeInteger(snapshot.chapterNumber) || snapshot.chapterNumber < 1) {
    throw new Error("REVIEW_EVIDENCE_SCOPE_MISMATCH");
  }
  const frozen = createReviewEvidenceSnapshot({ bookId, chapterNumber: snapshot.chapterNumber,
    sources: Object.fromEntries(snapshot.sources.map(source => [source.id, source.content])) });
  if (snapshot.sources.length !== frozen.sources.length || snapshot.id !== frozen.id
    || snapshot.sources.some((source, index) => source.sha256 !== frozen.sources[index]?.sha256 || source.id === "review-snapshot")) {
    throw new Error("REVIEW_EVIDENCE_SNAPSHOT_CHANGED");
  }
  if (providedSourceIds.some(id => !frozen.sources.some(source => source.id === id))) throw new Error("REVIEW_EVIDENCE_PROMPTS_MISSING");
  return frozen;
}

function createEvidenceReader(snapshot: ReviewEvidenceSnapshot) {
  const sources = new Map(snapshot.sources.map(source => [source.id, source]));
  return {
    read(raw: unknown) {
      const args = readArgs.parse(raw); const source = sources.get(args.sourceId);
      if (!source) throw new Error("REVIEW_EVIDENCE_SOURCE_FORBIDDEN");
      if (args.offset > source.content.length) throw new Error("REVIEW_EVIDENCE_OFFSET_INVALID");
      const start = args.query ? source.content.indexOf(args.query, args.offset) : args.offset;
      if (start < 0) return { sourceId: source.id, sha256: source.sha256, matched: false, totalLength: source.content.length, nextOffset: null };
      const end = Math.min(source.content.length, start + (args.query?.length ?? args.limit));
      return { sourceId: source.id, sha256: source.sha256, start, end, quote: source.content.slice(start, end),
        totalLength: source.content.length, nextOffset: end < source.content.length ? end : null };
    },
  };
}

/** Evidence collection stays inside the original workflow step and never decides the audit verdict. */
export function createReviewEvidencePort(options: ReviewEvidencePortOptions): ReviewEvidencePort {
  return {
    async collect({ snapshot: rawSnapshot, parentExecution, signal, requestOptions: parentOptions }) {
      signal.throwIfAborted();
      let snapshot: ReviewEvidenceSnapshot;
      try {
        if (!parentExecution?.workflowId || !parentExecution.stepId || !Number.isSafeInteger(parentExecution.attempt) || parentExecution.attempt < 0) {
          throw new Error("REVIEW_EVIDENCE_EXECUTION_MISSING");
        }
        snapshot = frozenSnapshot(rawSnapshot, options.bookId);
      } catch {
        return { reviews: REVIEW_EVIDENCE_SPECIALISTS.map(specialist => ({ specialist, status: "failed" as const,
          missing: ["独立核对缺少有效的原工作流身份或冻结证据，原审稿继续。"] })) };
      }
      const execution = { ...parentExecution };
      const providedSources = providedSourceIds.map(id => {
        const source = snapshot.sources.find(source => source.id === id)!;
        return { sourceId: source.id, sha256: source.sha256, content: source.content,
          purpose: id === "systemPrompt" ? "已完整提供的原审查标准与保护约束" : "已完整提供的原待审素材与保护上下文" };
      });
      const reviews: ReviewEvidenceReview[] = [];
      // The original chapter step remains the concurrency owner; do not fan out a second worker pool.
      for (const specialist of REVIEW_EVIDENCE_SPECIALISTS) {
        signal.throwIfAborted();
        let validationMissing: string[] | undefined;
        try {
          const reader = createEvidenceReader(snapshot);
          const model = { ...options.selected.model, requestOptions: resolveNativeRequestOptions({ ...options.selected, defaults: options.parentDefaults, ...parentOptions }) };
          const check = async () => { signal.throwIfAborted(); await options.assertActive(execution); };
          const tools = [{ name: "skoob_read_evidence", description: "读取本次冻结源的 UTF-16 分片；按 nextOffset 续读。query 可定位精确短引文；不读取当前磁盘或其他书。",
            parameters: zodToJsonSchema(readArgs) as Record<string, unknown> }];
          const context = JSON.stringify({ sourceDigest: snapshot.id, bookId: snapshot.bookId, chapterNumber: snapshot.chapterNumber,
            providedSources, sources: snapshot.sources.map(source => ({ sourceId: source.id, sha256: source.sha256, totalLength: source.content.length })) });
          const { spec } = buildDelegatedTaskSpec({
            parent: { kind: "creation", ...execution },
            context: { ownerId: options.ownerId, bookId: options.bookId, sourceRevision: snapshot.id, audience: { kind: "author" },
              chapterRange: { start: snapshot.chapterNumber, end: snapshot.chapterNumber },
              constraints: ["保留原审稿全部保护上下文；仅交候选证据，不判定通过、不评分、不改稿。"],
              evidence: [{ ref: "review-snapshot", revision: snapshot.id, digest: snapshot.id, required: true },
                ...snapshot.sources.map(source => ({ ref: source.id, revision: source.sha256, digest: source.sha256, required: providedSourceIds.some(id => id === source.id) }))] },
            purpose: "review-evidence", instruction: specialties[specialist], systemPrompt,
            outputContract: "review-evidence-v1", budgetRef: `creation:${execution.workflowId}:${execution.stepId}:${execution.attempt}`,
            selectedModel: { ...options.selected, model }, tools, inputs: { specialist, sourceDigest: snapshot.id, context },
            promptVersion: "review-evidence-v2", toolContractVersion: "frozen-evidence-read-v1",
          });
          const port = options.service.bind({ ownerId: options.ownerId, ...options.selected, model, tools, context,
            outputSchema: ReviewEvidencePayloadJsonSchema as Record<string, unknown>, assertActive: check,
            invoke: async (_callId, name, raw, childSignal) => {
              childSignal.throwIfAborted(); await check();
              if (name !== "skoob_read_evidence") throw new Error("REVIEW_EVIDENCE_TOOL_FORBIDDEN");
              return reader.read(raw);
            },
            validateResult(value) {
              const checked = validateReviewEvidencePayload(value, snapshot);
              validationMissing = checked.missing;
              if (validationMissing.length) throw new Error("REVIEW_EVIDENCE_NOT_VERIFIED");
            },
          });
          const receipt = await port.run(spec, signal);
          signal.throwIfAborted(); await check();
          const task = await options.service.result(options.ownerId, receipt.taskId);
          if (task.status === "cancelled") throw new DOMException("独立核对已取消", "AbortError");
          const checked = validateReviewEvidencePayload(task.result?.value, snapshot);
          const status = task.status === "completed" ? "completed" : task.status === "partial" ? "partial" : "failed";
          reviews.push({ specialist, status: status === "completed" && checked.missing.length ? "partial" : status,
            value: checked.payload, receipt,
            missing: [...validationMissing ?? [], ...checked.missing,
              ...(status !== "completed" ? ["独立核对未完整完成，已保留可验证观察和用量；原审稿继续。"] : [])] });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof Error && error.name === "AbortError") throw error;
          reviews.push({ specialist, status: "failed", missing: ["独立证据核对暂不可用，未更改正文；原审稿继续。"] });
        }
      }
      return { reviews };
    },
  };
}
