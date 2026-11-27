import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ArtifactRefSchema } from "../general/contracts.js";

/** Skoob host semantics, not an upstream OMP completion guarantee. */
export function generalToolOutcome(result: { details?: unknown }) {
  const details = result.details;
  const status = details && typeof details === "object" && "status" in details ? details.status : undefined;
  if (status === "partial" && details && typeof details === "object" && "paused" in details && details.paused === true) return "waiting_user";
  return status === "failed" || status === "cancelled" || status === "waiting_user" || status === "waiting_external"
    ? status : "succeeded";
}

/** Explicit domain receipts are durable context, not turns or effects of this model run. */
export function generalExecutionMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  return messages.filter(message => !("generalDomainEvidence" in message && message.generalDomainEvidence === true));
}

/** Find a pause in the current tool batch, including when later calls were skipped. */
export function generalWaitingStatus(source: readonly AgentMessage[]) {
  const messages = generalExecutionMessages(source);
  let assistantIndex = messages.length - 1;
  while (assistantIndex >= 0 && messages[assistantIndex]?.role !== "assistant") {
    // A checkpointed answer/continuation has already consumed this pause.
    if (messages[assistantIndex]?.role === "user") return undefined;
    assistantIndex--;
  }
  for (const message of messages.slice(assistantIndex + 1)) {
    if (message.role !== "toolResult" || message.isError) continue;
    const status = generalToolOutcome(message);
    if (status === "waiting_user" || status === "waiting_external") return status;
  }
  return undefined;
}

/** Only results after the latest user request can count toward its delivery. */
export function generalHasArtifactDelivery(source: readonly AgentMessage[]): boolean {
  const messages = generalExecutionMessages(source);
  let start = messages.length - 1;
  while (start >= 0 && messages[start]?.role !== "user") start--;
  return messages.slice(start + 1).some(message => {
    if (message.role !== "toolResult" || message.isError || generalToolOutcome(message) !== "succeeded") return false;
    const artifacts = (message.details as { artifacts?: unknown } | undefined)?.artifacts;
    return Array.isArray(artifacts) && artifacts.some(ref => ArtifactRefSchema.safeParse(ref).success);
  });
}


/** Keep an actionable failure visible even when subsequent batch calls were skipped. */
export function generalUserActionFailure(source: readonly AgentMessage[]) {
  const messages = generalExecutionMessages(source);
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    // A new model turn or user continuation has already consumed this batch.
    if (message.role === "assistant" || message.role === "user") return undefined;
    if (message.role !== "toolResult") continue;
    const details = message.details as { status?: string; requiresUserAction?: boolean; message?: string } | undefined;
    if (details?.status === "failed" && details.requiresUserAction) return details;
  }
  return undefined;
}
