import { createHash } from "node:crypto";
import type { CreationFoundationRequest, WorldviewFoundationOutput, TitleSynopsisFoundationOutput } from "./foundation-adapter.js";

export function outlineGenerationKey(request: CreationFoundationRequest & { worldview: WorldviewFoundationOutput; titleSynopsis: TitleSynopsisFoundationOutput }): string {
  const semanticInput = Object.fromEntries(["bookId", "platform", "language", "inspiration", "genreId", "style", "templateIds", "targetChapters", "chapterWordCount", "strategy", "intentCard", "outlineGenerationRevision"].map(key => [key, request.input[key]]));
  const payload = { version: 3, input: semanticInput, worldview: request.worldview, titleSynopsis: request.titleSynopsis, feedback: request.reviewFeedback ?? "" };
  const stable = JSON.stringify(payload, (_key, value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
  return createHash("sha256").update(stable).digest("hex");
}

