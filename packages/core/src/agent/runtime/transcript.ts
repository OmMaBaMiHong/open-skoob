import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";

/** Named patches replace the host prompt without appending obsolete rules each turn. */
export function runtimeSystemUpdate(messages: readonly AgentMessage[], prompt: string): AgentMessage[] {
  const current = getCurrentSystemMessage(messages.filter(message => message.role === "system"));
  if (current?.sections?.skoob_runtime === prompt || !prompt && !current?.sections?.skoob_runtime) return [];
  return [{ role: "system", content: "", sections: { skoob_runtime: prompt }, timestamp: Date.now() }];
}

/** A cut-off text answer is one delivery split across provider responses. */
export function continuedAssistantText(messages: readonly AgentMessage[]): string {
  let index = messages.length - 1;
  while (index >= 0 && messages[index]?.role !== "assistant") index--;
  const last = messages[index];
  if (last?.role !== "assistant") return "";
  const text = (message: typeof last) => message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
  let result = text(last);
  for (index--; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "system") continue;
    if (message.role !== "assistant" || message.stopReason !== "length" || message.content.some(part => part.type === "toolCall")) break;
    result = text(message) + result;
  }
  return result;
}
