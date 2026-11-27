import type { Context } from "@earendil-works/pi-ai";
import { createGeneralContextTransform as createMemoryGeneralContextTransform } from "@skoob/memory/context";
import type {
  GeneralContextBudget,
  GeneralContextCompaction,
  GeneralContextEstimateRequest,
  GeneralContextErrorCode,
  GeneralContextSummaryRequest,
} from "@skoob/memory/context";
import { estimatePiContextTokens } from "../../llm/provider.js";
import { GeneralAgentError } from "../../db/general-agent-events.js";

export type { GeneralContextBudget, GeneralContextCompaction, GeneralContextSummaryRequest } from "@skoob/memory/context";

/** Core compatibility adapter: Memory owns selection and compaction policy. */
export function createGeneralContextTransform(options: {
  readonly initial?: GeneralContextCompaction;
  readonly summarySystemPrompt?: string;
  readonly summaryOutputTokens?: number;
  readonly summarize: (request: GeneralContextSummaryRequest, signal?: AbortSignal) => Promise<string>;
  readonly commit: (record: GeneralContextCompaction, signal?: AbortSignal) => Promise<void>;
}) {
  return createMemoryGeneralContextTransform({
    ...options,
    estimateTokens: (request: GeneralContextEstimateRequest) => estimatePiContextTokens({
      systemPrompt: request.systemPrompt,
      messages: request.messages as Context["messages"],
      tools: request.tools as Context["tools"],
    }),
    makeError: (code: GeneralContextErrorCode, message: string) => new GeneralAgentError(code, message),
  });
}
